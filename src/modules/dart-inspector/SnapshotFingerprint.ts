/**
 * SnapshotFingerprint — parse the Dart isolate snapshot header from a
 * Flutter AOT shared library and identify the Dart/Flutter release.
 *
 * Read-only static analysis:
 *  - opens the file via `node:fs`, reads only the bytes it needs
 *  - never mutates, never executes, never spawns a subprocess, never
 *    hits the network
 *  - falls back gracefully to a structured "unknown" payload when the
 *    binary is not a Dart snapshot
 *
 * Header layout (Phrack #71, Aug 2024; cross-checked against the
 * open-source `darter` and `reFlutter` projects):
 *
 * ```
 *  +0x00  uint32   magic        = 0xf5f5dcdc  (little-endian)
 *  +0x04  uint32   kind         (0 full, 2 full-aot, 3 full-jit, 4 full-core)
 *  +0x08  char[32] snapshot_hash
 *  +0x28  char[*]  features     (NUL-terminated, space-separated)
 * ```
 *
 * The parser locates the header either by reading the ELF `.dynsym`
 * (preferred — O(1) lookup) or, when the library is stripped, by
 * scanning the first {@link DART_SNAPSHOT_HEADER_SCAN_MAX_BYTES} of the
 * file for the 4-byte magic.
 */

import { open, stat } from 'node:fs/promises';
import { Buffer } from 'node:buffer';

import { DART_SNAPSHOT_HEADER_SCAN_MAX_BYTES, DART_SNAPSHOT_MAX_FILE_BYTES } from '@src/constants';
import { ToolError } from '@errors/ToolError';

import {
  DART_ISOLATE_SNAPSHOT_SYMBOLS,
  DART_SNAPSHOT_MAGIC,
  type FingerprintOptions,
  type ParseOptions,
  type SnapshotArch,
  type SnapshotHeader,
  type SnapshotKind,
  type SnapshotSource,
  type VersionFingerprint,
} from './snapshot-types';
import { loadVersionTable } from './snapshot-version-table';

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]); // 0x7f 'E' 'L' 'F'

// Layout A (Phrack #71, the existing/default layout).
const HEADER_KIND_OFFSET = 0x04;
const HEADER_HASH_OFFSET = 0x08;
const HEADER_HASH_LENGTH = 32;
const HEADER_FEATURES_OFFSET = 0x28;

// Layout B (dart-sdk variant): kind is an int64 (low u32 carries the enum),
// hash starts at +0x14, features at +0x34. See design §2.4 — dual-layout
// compatibility probing is an offline-proven enhancement, not a claim that
// any particular real libapp.so uses this exact geometry.
const HEADER_B_KIND_OFFSET = 0x0c;
const HEADER_B_HASH_OFFSET = 0x14;
const HEADER_B_FEATURES_OFFSET = 0x34;

const HEADER_PROBE_BYTES = 4096; // enough for magic + hash + features (both layouts)

const [SNAPSHOT_SYMBOL, ALT_SNAPSHOT_SYMBOL] = DART_ISOLATE_SNAPSHOT_SYMBOLS;

const ARCH_TOKENS: Record<string, SnapshotArch> = {
  arm64: 'arm64',
  arm: 'arm32',
  arm32: 'arm32',
  x64: 'x64',
  ia32: 'ia32',
  riscv64: 'riscv64',
};

const KIND_BY_VALUE: Record<number, SnapshotKind> = {
  0: 'full',
  2: 'full-aot',
  3: 'full-jit',
  4: 'full-core',
};

interface ElfShdr {
  type: number;
  offset: number;
  size: number;
  link: number;
  entsize: number;
  name: number;
}

interface ResolvedSymbol {
  fileOffset: number;
}

/**
 * Magic-as-little-endian bytes. Stored as a Buffer for fast `indexOf`
 * searches during the byte-scan fallback path.
 */
// Real Flutter AOT images store the magic as the byte sequence f5 f5 dc dc
// (big-endian), while synthetic fixtures historically used the little-endian
// encoding. Accept both so a genuine libapp.so is not reported as unknown.
const MAGIC_BYTES_VARIANTS = [
  Buffer.from([0xf5, 0xf5, 0xdc, 0xdc]),
  Buffer.from([0xdc, 0xdc, 0xf5, 0xf5]),
];
const BYTE_SWAPPED_MAGIC = 0xdcdcf5f5;

export class SnapshotFingerprint {
  /**
   * Parse the snapshot header from a file. See {@link SnapshotHeader}
   * for the result shape and {@link ParseOptions} for tunables.
   *
   * Validation order: VALIDATION → NOT_FOUND → PERMISSION → parse.
   */
  async parseHeader(filePath: string, opts: ParseOptions = {}): Promise<SnapshotHeader> {
    if (!filePath || filePath.length === 0) {
      throw new ToolError('VALIDATION', 'filePath must be a non-empty string');
    }
    if (opts.maxScanBytes !== undefined && opts.maxScanBytes < 0) {
      throw new ToolError('VALIDATION', `maxScanBytes must be >= 0 (got ${opts.maxScanBytes})`);
    }

    let fileSize: number;
    try {
      const st = await stat(filePath);
      fileSize = st.size;
    } catch (cause) {
      throw new ToolError('NOT_FOUND', `File not found: ${filePath}`, {
        details: { filePath },
        cause: cause as Error,
      });
    }

    if (fileSize > DART_SNAPSHOT_MAX_FILE_BYTES) {
      throw new ToolError(
        'PERMISSION',
        `File ${filePath} exceeds DART_SNAPSHOT_MAX_FILE_BYTES (${fileSize} > ${DART_SNAPSHOT_MAX_FILE_BYTES})`,
        { details: { filePath, fileSize, limit: DART_SNAPSHOT_MAX_FILE_BYTES } },
      );
    }

    const scanCap = Math.min(opts.maxScanBytes ?? DART_SNAPSHOT_HEADER_SCAN_MAX_BYTES, fileSize);

    const fh = await open(filePath, 'r');
    try {
      // 1. ELF? If not, skip straight to byte scan.
      const isElf = await checkElf(fh, fileSize);

      // 2. Try symbol resolution when ELF.
      if (isElf) {
        const symbol = await resolveSnapshotSymbol(fh, fileSize);
        if (symbol) {
          const decoded = await readHeader(fh, symbol.fileOffset, fileSize);
          if (decoded) return finalizeHeader(decoded, symbol.fileOffset, 'symbol');
        }
      }

      // 3. Byte scan fallback.
      const scanned = await byteScan(fh, scanCap);
      if (scanned !== null) {
        const decoded = await readHeader(fh, scanned, fileSize);
        if (decoded) return finalizeHeader(decoded, scanned, 'byte-scan');
      }

      // 4. Nothing found — return structured `unknown`.
      return makeUnknownHeader();
    } finally {
      await fh.close();
    }
  }

  /**
   * Parse the header then look up the snapshot hash in the version
   * table (built-in + optional user JSON). Never throws when the
   * binary is not a Dart snapshot — returns `unknown: true` instead.
   */
  async fingerprint(filePath: string, opts: FingerprintOptions = {}): Promise<VersionFingerprint> {
    const header = await this.parseHeader(filePath, opts);
    const table = await loadVersionTable(opts.customTablePath);
    const entry = table.get(header.hash);

    const includeFeatures = opts.includeFeatures ?? true;
    const features = includeFeatures ? header.features : [];

    const fp: VersionFingerprint = {
      ...header,
      features,
      unknown: !entry,
    };
    if (entry) {
      fp.flutterVersion = entry.flutterVersion;
      if (entry.engineCommit !== undefined) fp.engineCommit = entry.engineCommit;
      if (entry.dartSdkRev !== undefined) fp.dartSdkRev = entry.dartSdkRev;
      if (entry.releaseDate !== undefined) fp.releaseDate = entry.releaseDate;
    }
    return fp;
  }
}

/* ── ELF helpers ─────────────────────────────────────────────────── */

/** Hard per-section allocation ceiling (64 MiB) when reading ELF symbol/string tables. */
export const MAX_ELF_SECTION_BUFFER_BYTES = 64 * 1024 * 1024;

async function checkElf(
  fh: import('node:fs/promises').FileHandle,
  fileSize: number,
): Promise<boolean> {
  if (fileSize < 4) return false;
  const buf = Buffer.alloc(4);
  await fh.read(buf, 0, 4, 0);
  return buf.equals(ELF_MAGIC);
}

/** Parsed subset of the ELF header the symbol lookup needs. */
interface ElfHeaderInfo {
  /** 1 = ELF32, 2 = ELF64. */
  elfClass: number;
  /** Section header table file offset. */
  shoff: number;
  /** Size of one section header entry. */
  shentsize: number;
  /** Number of section headers. */
  shnum: number;
}

/**
 * Read the 64-byte ELF header and extract the section-table geometry.
 *
 * Returns null for anything this lookups does not handle: too-short files,
 * big-endian images, unexpected class bytes, or a table that would read past
 * EOF.
 */
async function readElfHeaderInfo(
  fh: import('node:fs/promises').FileHandle,
  fileSize: number,
): Promise<ElfHeaderInfo | null> {
  // We only need enough for class (32/64), endianness, section header offset
  // (e_shoff), section entry size (e_shentsize), and section count (e_shnum).
  if (fileSize < 64) return null;
  const ehdr = Buffer.alloc(64);
  await fh.read(ehdr, 0, 64, 0);

  const elfClass = ehdr.readUInt8(4); // 1 = ELF32, 2 = ELF64
  const eiData = ehdr.readUInt8(5); // 1 = little-endian, 2 = big-endian
  if (eiData !== 1) return null; // We only support little-endian.
  if (elfClass !== 1 && elfClass !== 2) return null;

  let shoff: number;
  let shentsize: number;
  let shnum: number;
  if (elfClass === 2) {
    // ELF64: e_shoff @ 0x28 (8 bytes), e_shentsize @ 0x3a (2), e_shnum @ 0x3c (2)
    const shoffBig = ehdr.readBigUInt64LE(0x28);
    if (shoffBig > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    shoff = Number(shoffBig);
    shentsize = ehdr.readUInt16LE(0x3a);
    shnum = ehdr.readUInt16LE(0x3c);
  } else {
    // ELF32: e_shoff @ 0x20 (4), e_shentsize @ 0x2e (2), e_shnum @ 0x30 (2)
    shoff = ehdr.readUInt32LE(0x20);
    shentsize = ehdr.readUInt16LE(0x2e);
    shnum = ehdr.readUInt16LE(0x30);
  }

  if (shoff === 0 || shnum === 0 || shentsize === 0) return null;
  const shTableSize = shentsize * shnum;
  if (shTableSize > MAX_ELF_SECTION_BUFFER_BYTES || shoff + shTableSize > fileSize) return null;

  return { elfClass, shoff, shentsize, shnum };
}

/** The section headers of `.dynsym` and its linked string table. */
interface DynamicSymbolTables {
  dynsym: ElfShdr;
  /** `.dynstr` — `.dynsym.sh_link` points at its section index. */
  dynstr: ElfShdr;
  /** Size of one symbol entry (defaults by ELF class when unset). */
  symEntSize: number;
}

/**
 * Locate `.dynsym` (sh_type 11) and resolve its linked string table
 * (sh_type 3).
 */
function findDynamicSymbolTables(
  shTable: Buffer,
  header: ElfHeaderInfo,
  fileSize: number,
): DynamicSymbolTables | null {
  const is64 = header.elfClass === 2;
  let dynsym: ElfShdr | undefined;
  for (let i = 0; i < header.shnum; i++) {
    const shdr = readShdr(shTable, i, header.shentsize, is64);
    if (!shdr) continue;
    if (shdr.type === 11) {
      dynsym = shdr;
      break;
    }
  }
  if (!dynsym) return null;

  // `.dynsym.sh_link` points at the section index of the string table. Look it
  // up directly in the section header table (not in a filtered candidate list,
  // whose indices do not match section indices).
  const dynstr = readShdr(shTable, dynsym.link, header.shentsize, is64);
  if (!dynstr || dynstr.type !== 3) return null;
  if (dynstr.size > MAX_ELF_SECTION_BUFFER_BYTES || dynstr.offset + dynstr.size > fileSize) {
    return null;
  }

  // Reject an attacker-controlled sh_entsize smaller than the ELF symbol
  // structure: a tiny stride would read past the end of symBuf.
  const minSymEntSize = is64 ? 24 : 16;
  if (dynsym.entsize !== 0 && dynsym.entsize < minSymEntSize) return null;
  const symEntSize = dynsym.entsize > 0 ? dynsym.entsize : minSymEntSize;
  return { dynsym, dynstr, symEntSize };
}

/**
 * Walk `.dynsym` looking for the isolate-snapshot symbol and translate its
 * VMA into a file offset.
 */
function findSnapshotSymbolOffset(
  symBuf: Buffer,
  strs: Buffer,
  tables: DynamicSymbolTables,
  shTable: Buffer,
  header: ElfHeaderInfo,
  fileSize: number,
): number | null {
  const is64 = header.elfClass === 2;
  const { dynsym, symEntSize } = tables;
  const symCount = Math.floor(dynsym.size / symEntSize);

  for (let i = 0; i < symCount; i++) {
    const base = i * symEntSize;
    const stName = symBuf.readUInt32LE(base);
    if (stName === 0 || stName >= strs.length) continue;
    const name = readCString(strs, stName);
    if (name !== SNAPSHOT_SYMBOL && name !== ALT_SNAPSHOT_SYMBOL) continue;

    // st_value layout:
    //   ELF64: st_name(4) st_info(1) st_other(1) st_shndx(2) st_value(8) st_size(8)
    //   ELF32: st_name(4) st_value(4) st_size(4) st_info(1) st_other(1) st_shndx(2)
    let stValue: number;
    if (is64) {
      const v = symBuf.readBigUInt64LE(base + 8);
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) continue;
      stValue = Number(v);
    } else {
      stValue = symBuf.readUInt32LE(base + 4);
    }

    // st_value is a VMA; translate it via the section the symbol belongs to
    // (st_shndx).
    const stShndx = is64 ? symBuf.readUInt16LE(base + 6) : symBuf.readUInt16LE(base + 14);
    const targetSection = readShdr(shTable, stShndx, header.shentsize, is64);
    if (!targetSection) continue;
    // sh_addr was skipped in readShdr — recompute it here.
    const shAddr = readShAddr(shTable, stShndx, header.shentsize, is64);
    if (shAddr === undefined) continue;

    const fileOffset = stValue - shAddr + targetSection.offset;
    if (fileOffset < 0 || fileOffset >= fileSize) continue;
    return fileOffset;
  }
  return null;
}

async function resolveSnapshotSymbol(
  fh: import('node:fs/promises').FileHandle,
  fileSize: number,
): Promise<ResolvedSymbol | null> {
  const header = await readElfHeaderInfo(fh, fileSize);
  if (!header) return null;

  const shTableSize = header.shentsize * header.shnum;
  const shTable = Buffer.alloc(shTableSize);
  await fh.read(shTable, 0, shTableSize, header.shoff);

  const tables = findDynamicSymbolTables(shTable, header, fileSize);
  if (!tables) return null;

  const { dynsym, dynstr } = tables;

  // Read order is observable: the string table is loaded BEFORE the symbol
  // count is checked, so an ELF with an empty .dynsym still performs the
  // .dynstr read. Keep that order — a malformed image that fails later must
  // fail at the same point it used to.
  const strs = Buffer.alloc(dynstr.size);
  await fh.read(strs, 0, dynstr.size, dynstr.offset);

  const symCount = Math.floor(dynsym.size / tables.symEntSize);
  if (symCount === 0) return null;
  // Reject malformed/hostile ELFs where dynsym.size would push the read past
  // EOF or trigger an oversized allocation.
  if (dynsym.size > MAX_ELF_SECTION_BUFFER_BYTES || dynsym.offset + dynsym.size > fileSize) {
    return null;
  }

  const symBuf = Buffer.alloc(dynsym.size);
  await fh.read(symBuf, 0, dynsym.size, dynsym.offset);

  const fileOffset = findSnapshotSymbolOffset(symBuf, strs, tables, shTable, header, fileSize);
  return fileOffset === null ? null : { fileOffset };
}

function readShdr(
  table: Buffer,
  index: number,
  entSize: number,
  is64: boolean,
): ElfShdr | undefined {
  // e_shentsize is untrusted; reading refuses entries smaller than the
  // class-appropriate section header (0x40 for ELF64, 0x28 for ELF32).
  const minEntSize = is64 ? 64 : 40;
  if (entSize < minEntSize) return undefined;
  const base = index * entSize;
  if (base < 0 || base + entSize > table.length) return undefined;
  if (is64) {
    // sh_name(4) sh_type(4) sh_flags(8) sh_addr(8) sh_offset(8) sh_size(8) sh_link(4) sh_info(4) sh_addralign(8) sh_entsize(8)
    const offsetBig = table.readBigUInt64LE(base + 0x18);
    const sizeBig = table.readBigUInt64LE(base + 0x20);
    const entSizeBig = table.readBigUInt64LE(base + 0x38);
    if (
      offsetBig > BigInt(Number.MAX_SAFE_INTEGER) ||
      sizeBig > BigInt(Number.MAX_SAFE_INTEGER) ||
      entSizeBig > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      return undefined;
    }
    return {
      name: table.readUInt32LE(base + 0x00),
      type: table.readUInt32LE(base + 0x04),
      offset: Number(offsetBig),
      size: Number(sizeBig),
      link: table.readUInt32LE(base + 0x28),
      entsize: Number(entSizeBig),
    };
  }
  // ELF32: sh_name(4) sh_type(4) sh_flags(4) sh_addr(4) sh_offset(4) sh_size(4) sh_link(4) sh_info(4) sh_addralign(4) sh_entsize(4)
  return {
    name: table.readUInt32LE(base + 0x00),
    type: table.readUInt32LE(base + 0x04),
    offset: table.readUInt32LE(base + 0x10),
    size: table.readUInt32LE(base + 0x14),
    link: table.readUInt32LE(base + 0x18),
    entsize: table.readUInt32LE(base + 0x24),
  };
}

function readShAddr(
  table: Buffer,
  index: number,
  entSize: number,
  is64: boolean,
): number | undefined {
  const minEntSize = is64 ? 64 : 40;
  if (entSize < minEntSize) return undefined;
  const base = index * entSize;
  if (base < 0 || base + entSize > table.length) return undefined;
  if (is64) {
    const addr = table.readBigUInt64LE(base + 0x10);
    if (addr > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    return Number(addr);
  }
  return table.readUInt32LE(base + 0x0c);
}

function readCString(buf: Buffer, offset: number): string {
  const end = buf.indexOf(0, offset);
  if (end < 0) return buf.toString('utf8', offset);
  return buf.toString('utf8', offset, end);
}

/* ── Byte scan ───────────────────────────────────────────────────── */

async function byteScan(
  fh: import('node:fs/promises').FileHandle,
  budget: number,
): Promise<number | null> {
  if (budget < 4) return null;
  const chunkSize = 1024 * 1024; // 1 MiB chunks
  const overlap = 3; // magic is 4 bytes
  let position = 0;
  let pending = Buffer.alloc(0);
  while (position < budget) {
    const remaining = budget - position;
    const want = Math.min(chunkSize, remaining);
    const buf = Buffer.alloc(want);
    const { bytesRead } = await fh.read(buf, 0, want, position);
    if (bytesRead === 0) break;
    const combined =
      pending.length === 0
        ? buf.subarray(0, bytesRead)
        : Buffer.concat([pending, buf.subarray(0, bytesRead)]);
    const indexes = MAGIC_BYTES_VARIANTS.map((magic) => combined.indexOf(magic)).filter(
      (idx) => idx >= 0,
    );
    if (indexes.length > 0) {
      const idx = Math.min(...indexes);
      return position - pending.length + idx;
    }
    position += bytesRead;
    if (bytesRead < want) break;
    pending = combined.subarray(combined.length - overlap);
  }
  return null;
}

/* ── Header decode ───────────────────────────────────────────────── */

interface DecodedHeader {
  magic: number;
  kind: SnapshotKind;
  hash: string;
  features: string[];
  targetArch: SnapshotArch;
  isProduction: boolean;
}

async function readHeader(
  fh: import('node:fs/promises').FileHandle,
  fileOffset: number,
  fileSize: number,
): Promise<DecodedHeader | null> {
  if (fileOffset + 8 > fileSize) return null;
  const probeLen = Math.min(HEADER_PROBE_BYTES, fileSize - fileOffset);
  const buf = Buffer.alloc(probeLen);
  await fh.read(buf, 0, probeLen, fileOffset);

  const magic = buf.readUInt32LE(0);
  if (magic !== DART_SNAPSHOT_MAGIC && magic !== BYTE_SWAPPED_MAGIC) return null;

  // A too-short probe cannot hold either layout's features region. Keep the
  // legacy structured-unknown result using layout A's kind (default/fallback).
  if (probeLen < HEADER_FEATURES_OFFSET) {
    const kindNum = buf.readUInt32LE(HEADER_KIND_OFFSET);
    return {
      magic: DART_SNAPSHOT_MAGIC,
      kind: KIND_BY_VALUE[kindNum] ?? 'unknown',
      hash: '',
      features: [],
      targetArch: 'unknown',
      isProduction: false,
    };
  }

  // Layout A is the default/fallback. In layout B the A-offset features
  // region (+0x28) falls inside B's 32-byte hash, so A-decoding a genuine B
  // header yields non-printable garbage. Switch to B only when A's features
  // are NOT sensible and B decodes to a known kind with sensible features.
  // This also keeps a genuine A header with an *unknown* kind on layout A
  // (its features are still sensible), preserving existing behavior.
  const decodedA = decodeAtLayout(
    buf,
    HEADER_KIND_OFFSET,
    HEADER_HASH_OFFSET,
    HEADER_FEATURES_OFFSET,
    false,
  );
  const decodedB = decodeAtLayout(
    buf,
    HEADER_B_KIND_OFFSET,
    HEADER_B_HASH_OFFSET,
    HEADER_B_FEATURES_OFFSET,
    true,
  );

  const aSensible = sensibleFeatures(decodedA.features);
  const bHashIsAscii = /^[0-9a-fA-F]{32}$/.test(
    buf
      .subarray(HEADER_B_HASH_OFFSET, HEADER_B_HASH_OFFSET + HEADER_HASH_LENGTH)
      .toString('latin1'),
  );
  const bValid = decodedB.kind !== 'unknown' && sensibleFeatures(decodedB.features);
  const useB = bValid && (!aSensible || (decodedA.kind === 'unknown' && bHashIsAscii));
  const chosen = useB ? decodedB : decodedA;

  return { magic: DART_SNAPSHOT_MAGIC, ...chosen };
}

/** Decode one header layout into kind/hash/arch/product at the given offsets. */
function decodeAtLayout(
  buf: Buffer,
  kindOff: number,
  hashOff: number,
  featOff: number,
  kindIsU64: boolean,
): Omit<DecodedHeader, 'magic'> {
  const kindNum = kindIsU64
    ? Number(buf.readBigUInt64LE(kindOff) & 0xffffffffn)
    : buf.readUInt32LE(kindOff);
  const kind = KIND_BY_VALUE[kindNum] ?? 'unknown';
  const hashBytes = buf.subarray(hashOff, hashOff + HEADER_HASH_LENGTH);
  const hashAscii = hashBytes.toString('latin1');
  // Flutter's AOT snapshot stores the identity hash as 32 ASCII hex chars;
  // older synthetic fixtures use the raw 32-byte digest. Preserve both.
  const hash = /^[0-9a-fA-F]{32}$/.test(hashAscii)
    ? hashAscii.toLowerCase()
    : hashBytes.toString('hex');
  const features = decodeFeatures(buf, featOff);
  const targetArch = pickArch(features);
  const isProduction = features.includes('product');
  return { kind, hash, features, targetArch, isProduction };
}

/**
 * Heuristic: a features region is "sensible" when it yields at least one token
 * and every token is short printable ASCII (no binary garbage). Used only to
 * disambiguate layout B so random bytes can't win over the default layout A.
 */
function sensibleFeatures(features: readonly string[]): boolean {
  if (features.length === 0) return false;
  return features.every((t) => t.length > 0 && t.length <= 64 && /^[\x20-\x7e]+$/.test(t));
}

function decodeFeatures(buf: Buffer, start: number): string[] {
  const end = buf.indexOf(0, start);
  const stop = end < 0 ? buf.length : end;
  const raw = buf.toString('utf8', start, stop);
  return raw
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

function pickArch(features: readonly string[]): SnapshotArch {
  for (const token of features) {
    const norm = token.toLowerCase();
    // Own-property check: untrusted feature tokens like `__proto__` or
    // `constructor` must not resolve to Object.prototype members.
    if (Object.prototype.hasOwnProperty.call(ARCH_TOKENS, norm)) {
      return ARCH_TOKENS[norm] as SnapshotArch;
    }
  }
  return 'unknown';
}

function finalizeHeader(
  decoded: DecodedHeader,
  fileOffset: number,
  source: SnapshotSource,
): SnapshotHeader {
  return {
    magic: decoded.magic,
    kind: decoded.kind,
    hash: decoded.hash,
    features: decoded.features,
    targetArch: decoded.targetArch,
    isProduction: decoded.isProduction,
    fileOffset,
    source,
  };
}

function makeUnknownHeader(): SnapshotHeader {
  return {
    magic: 0,
    kind: 'unknown',
    hash: '',
    features: [],
    targetArch: 'unknown',
    isProduction: false,
    fileOffset: -1,
    source: 'byte-scan',
  };
}
