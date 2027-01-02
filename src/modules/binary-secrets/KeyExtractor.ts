/**
 * KeyExtractor — scan a binary file for hardcoded key candidates.
 *
 * The extractor produces three flavours of candidate:
 *
 *  - `raw`     — sliding window of `keyLengths` bytes whose Shannon
 *                entropy meets the configured floor.
 *  - `base64`  — runs of `[A-Za-z0-9+/]` (with optional `=` padding)
 *                whose decoded byte length matches a `keyLengths` entry.
 *  - `hex`     — runs of `[0-9A-Fa-f]` of even length whose decoded
 *                byte length matches a `keyLengths` entry.
 *
 * No payload is ever executed. No bytes are written. The extractor
 * never attempts to verify whether a candidate is a real key — that is
 * the human reviewer's job. The output schema deliberately names every
 * field "candidate" rather than "key" to reinforce this.
 *
 * Streaming: the file is read in fixed-size chunks (`maxChunkBytes`)
 * with a tail-overlap (`BINARY_SECRETS_CHUNK_OVERLAP_BYTES`) so that
 * candidates straddling a chunk boundary are still detected.
 *
 * ReDoS dual-line: the Base64 and Hex scanners are NOT regex-driven —
 * they use byte-by-byte state machines so a malicious input cannot
 * trigger catastrophic backtracking. Length caps (`MAX_BASE64_LENGTH`,
 * `MAX_HEX_LENGTH`) put an additional hard ceiling on per-run cost.
 */

import { createReadStream } from 'node:fs';
import { open, stat, type FileHandle } from 'node:fs/promises';
import { Buffer } from 'node:buffer';

import { ToolError } from '@errors/ToolError';

import {
  BINARY_SECRETS_CHUNK_OVERLAP_BYTES,
  BINARY_SECRETS_CONTEXT_BYTES,
  BINARY_SECRETS_DEFAULT_KEY_LENGTHS,
  BINARY_SECRETS_MAX_BASE64_LENGTH,
  BINARY_SECRETS_MAX_CHUNK_BYTES,
  BINARY_SECRETS_MAX_EXTRACT_DURATION_MS,
  BINARY_SECRETS_MAX_HEX_LENGTH,
  BINARY_SECRETS_MAX_RESULTS,
  BINARY_SECRETS_MIN_BASE64_LENGTH,
  BINARY_SECRETS_MIN_ENTROPY_X10,
  BINARY_SECRETS_MIN_HEX_LENGTH,
  BINARY_SECRETS_VALUE_PREVIEW_BYTES,
} from './constants';
import { scanSlidingEntropy, shannonEntropy } from './entropy';
import {
  compileCustomPattern,
  scanCustomPatterns,
  type CompiledCustomPattern,
} from './custom-pattern';
import type {
  ExtractKeysOptions,
  ExtractKeysResult,
  KeyCandidate,
  KeyCandidateContext,
  KeyFormat,
} from './types';

interface RawHit {
  /** Absolute byte offset in the source file. */
  readonly absOffset: number;
  /** Decoded byte length. */
  readonly length: number;
  readonly format: KeyFormat;
  /** Cached Shannon entropy of `bytes`, computed once at hit creation. */
  readonly entropy: number;
  /** Category label when `format === 'custom'`. */
  readonly customCategory?: string;
  /** Decoded bytes (referenced view; do not retain across chunk reads). */
  readonly bytes: Uint8Array;
}

/** Module-level 256-byte lookup tables for branchless base64/hex classification. */
const BASE64_CHAR_LUT = new Uint8Array(256);
BASE64_CHAR_LUT.fill(1, 0x41, 0x5b); // A-Z
BASE64_CHAR_LUT.fill(1, 0x61, 0x7b); // a-z
BASE64_CHAR_LUT.fill(1, 0x30, 0x3a); // 0-9
BASE64_CHAR_LUT[0x2b] = 1; // '+'
BASE64_CHAR_LUT[0x2f] = 1; // '/'

const HEX_CHAR_LUT = new Uint8Array(256);
HEX_CHAR_LUT.fill(1, 0x30, 0x3a); // 0-9
HEX_CHAR_LUT.fill(1, 0x41, 0x47); // A-F
HEX_CHAR_LUT.fill(1, 0x61, 0x67); // a-f

/** Reusable epoch-stamped table for O(runLen) distinct-byte counting with zero allocation. */
const DISTINCT_SEEN = new Uint32Array(256);
let distinctEpoch = 0;

/** Default chunk size (used when caller omits `maxChunkBytes`). */
const DEFAULT_CHUNK = BINARY_SECRETS_MAX_CHUNK_BYTES;

const MIN_PRINTABLE = 0x20;
const MAX_PRINTABLE = 0x7e;

export class KeyExtractor {
  /**
   * Scan `filePath` for hardcoded key candidates.
   *
   * Throws {@link ToolError}(`VALIDATION`) for malformed options and
   * {@link ToolError}(`NOT_FOUND`) when the file cannot be opened.
   */
  async extractFromFile(
    filePath: string,
    opts: ExtractKeysOptions = {},
  ): Promise<ExtractKeysResult> {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new ToolError('VALIDATION', 'filePath must be a non-empty string');
    }
    let totalSize = 0;
    try {
      const s = await stat(filePath);
      totalSize = s.size;
    } catch (cause) {
      throw new ToolError('NOT_FOUND', `File not found: ${filePath}`, {
        details: { filePath },
        cause: cause as Error,
      });
    }

    const cfg = normalizeOptions(opts);
    const tStart = performance.now();

    const windowStart = Math.max(0, Math.min(cfg.scanWindowStart, totalSize));
    const windowEnd = Math.max(windowStart, Math.min(cfg.scanWindowEnd, totalSize));
    const expectedScannedBytes = windowEnd - windowStart;

    const hits: RawHit[] = [];
    const seen = new Set<string>();

    // Bounded accumulation: a low-entropy/adversarial file can produce tens of
    // millions of window hits per chunk. Keep an entropy-ranked working set
    // instead of growing without limit (final top-K is unaffected: anything
    // dropped is outside the best `maxResults` seen so far).
    const HIT_BUFFER_LIMIT = Math.min(Math.max(cfg.maxResults * 4, 1000), 200_000);
    let pruned = false;
    const hitKey = (hit: RawHit): string =>
      `${hit.format}@${hit.absOffset}:${hit.length}:${hit.customCategory ?? ''}`;
    const pruneHits = (): void => {
      hits.sort((a, b) => b.entropy - a.entropy || a.absOffset - b.absOffset);
      hits.length = Math.min(
        Math.max(cfg.maxResults, Math.ceil(HIT_BUFFER_LIMIT / 2)),
        HIT_BUFFER_LIMIT,
      );
      // Bound the dedupe set too; a cleared set only risks re-recording a
      // duplicate, which the final dedupe below removes.
      if (seen.size > HIT_BUFFER_LIMIT * 4) seen.clear();
      pruned = true;
    };

    if (expectedScannedBytes === 0) {
      return {
        candidates: [],
        scannedBytes: 0,
        durationMs: performance.now() - tStart,
      };
    }

    let pending: Buffer = Buffer.alloc(0);
    let pendingStart = windowStart;
    let nextAbs = windowStart;

    const stream = createReadStream(filePath, {
      highWaterMark: cfg.maxChunkBytes,
      start: windowStart,
      end: windowEnd - 1, // createReadStream end is inclusive
    });

    for await (const raw of stream) {
      if (performance.now() - tStart > BINARY_SECRETS_MAX_EXTRACT_DURATION_MS) {
        throw new ToolError(
          'TIMEOUT',
          `binary_key_extract exceeded BINARY_SECRETS_MAX_EXTRACT_DURATION_MS (${BINARY_SECRETS_MAX_EXTRACT_DURATION_MS} ms)`,
        );
      }
      const chunk = raw as Buffer;
      const combined = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);

      scanChunk(combined, pendingStart, cfg, (hit) => {
        if (hits.length >= HIT_BUFFER_LIMIT) pruneHits();
        const key = hitKey(hit);
        if (seen.has(key)) return;
        seen.add(key);
        hits.push(hit);
      });

      nextAbs += chunk.length;
      const keep = Math.min(combined.length, cfg.overlapBytes);
      // Copy the tail into a stand-alone buffer so the streaming chunk
      // can be released (Buffer.concat keeps the underlying ArrayBuffer
      // live which would defeat the streaming aspect).
      pending = Buffer.from(combined.subarray(combined.length - keep));
      pendingStart = nextAbs - keep;
    }

    // Sort by cached entropy desc, then offset asc. Dedupe first: pruning clears
    // the incremental `seen` set when it grows too large.
    const uniqueHits = new Map<string, RawHit>();
    for (const hit of hits) {
      const key = hitKey(hit);
      if (!uniqueHits.has(key)) uniqueHits.set(key, hit);
    }
    const scored = Array.from(uniqueHits.values());
    scored.sort((a, b) => {
      if (a.entropy !== b.entropy) return b.entropy - a.entropy;
      return a.absOffset - b.absOffset;
    });

    const truncated = pruned || scored.length > cfg.maxResults;
    const top = truncated ? scored.slice(0, cfg.maxResults) : scored;

    // Materialize ASCII/hex previews & context via a single reused FileHandle.
    const candidates = await materializeCandidates(filePath, top, cfg, totalSize);

    const result: ExtractKeysResult = {
      candidates,
      scannedBytes: expectedScannedBytes,
      durationMs: performance.now() - tStart,
      ...(truncated ? { truncated: true } : {}),
    };
    return result;
  }
}

/* ── Option normalization ─────────────────────────────────────────── */

interface NormalizedConfig {
  readonly keyLengths: readonly number[];
  readonly maxRawWindow: number;
  readonly minRawWindow: number;
  readonly minEntropy: number;
  readonly formats: ReadonlySet<KeyFormat>;
  /** Compiled custom patterns (empty unless `formats` includes 'custom'). */
  readonly customPatterns: readonly CompiledCustomPattern[];
  readonly includeContext: boolean;
  readonly contextBytes: number;
  readonly maxResults: number;
  readonly maxChunkBytes: number;
  readonly overlapBytes: number;
  readonly scanWindowStart: number;
  readonly scanWindowEnd: number;
}

function normalizeOptions(opts: ExtractKeysOptions): NormalizedConfig {
  const keyLengths = (() => {
    if (!opts.keyLengths) return BINARY_SECRETS_DEFAULT_KEY_LENGTHS;
    if (!Array.isArray(opts.keyLengths)) {
      throw new ToolError('VALIDATION', 'keyLengths must be an array of positive integers');
    }
    const cleaned = opts.keyLengths
      .map((n) => {
        if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
          throw new ToolError(
            'VALIDATION',
            `keyLengths entries must be positive integers (got ${String(n)})`,
          );
        }
        return n;
      })
      .filter((n, i, arr) => arr.indexOf(n) === i);
    if (cleaned.length === 0) {
      throw new ToolError('VALIDATION', 'keyLengths must contain at least one positive integer');
    }
    return cleaned;
  })();

  const minEntropy = (() => {
    if (opts.minEntropy === undefined) return BINARY_SECRETS_MIN_ENTROPY_X10 / 10;
    if (typeof opts.minEntropy !== 'number' || !Number.isFinite(opts.minEntropy)) {
      throw new ToolError('VALIDATION', 'minEntropy must be a finite number in [0, 8]');
    }
    if (opts.minEntropy < 0 || opts.minEntropy > 8) {
      throw new ToolError('VALIDATION', `minEntropy must be in [0, 8] (got ${opts.minEntropy})`);
    }
    return opts.minEntropy;
  })();

  const formats = new Set<KeyFormat>(opts.formats ?? ['raw', 'base64', 'hex']);
  for (const f of formats) {
    if (f !== 'raw' && f !== 'base64' && f !== 'hex' && f !== 'custom') {
      throw new ToolError(
        'VALIDATION',
        `Invalid formats entry: "${f}". Expected one of: raw, base64, hex, custom`,
      );
    }
  }

  const customPatterns = formats.has('custom')
    ? (opts.customPatterns ?? []).map((spec) => compileCustomPattern(spec))
    : [];

  const includeContext = opts.includeContext ?? true;
  const contextBytes = (() => {
    if (opts.contextBytes === undefined) return BINARY_SECRETS_CONTEXT_BYTES;
    if (
      typeof opts.contextBytes !== 'number' ||
      !Number.isInteger(opts.contextBytes) ||
      opts.contextBytes < 0 ||
      opts.contextBytes > 1024
    ) {
      throw new ToolError(
        'VALIDATION',
        `contextBytes must be an integer in [0, 1024] (got ${String(opts.contextBytes)})`,
      );
    }
    return opts.contextBytes;
  })();

  const maxResults = (() => {
    if (opts.maxResults === undefined) return BINARY_SECRETS_MAX_RESULTS;
    if (
      typeof opts.maxResults !== 'number' ||
      !Number.isInteger(opts.maxResults) ||
      opts.maxResults <= 0
    ) {
      throw new ToolError(
        'VALIDATION',
        `maxResults must be a positive integer (got ${String(opts.maxResults)})`,
      );
    }
    return opts.maxResults;
  })();

  const maxChunkBytes = Math.max(opts.maxChunkBytes ?? DEFAULT_CHUNK, 8192);
  const overlapBytes = Math.min(BINARY_SECRETS_CHUNK_OVERLAP_BYTES, maxChunkBytes - 1);

  const scanWindowStart = opts.scanWindow?.start ?? 0;
  const scanWindowEnd = opts.scanWindow?.end ?? Number.MAX_SAFE_INTEGER;
  if (
    !Number.isFinite(scanWindowStart) ||
    !Number.isFinite(scanWindowEnd) ||
    scanWindowStart < 0 ||
    scanWindowEnd <= scanWindowStart
  ) {
    throw new ToolError(
      'VALIDATION',
      `scanWindow must satisfy 0 <= start < end (got start=${scanWindowStart}, end=${scanWindowEnd})`,
    );
  }

  return {
    keyLengths,
    maxRawWindow: Math.max(...keyLengths),
    minRawWindow: Math.min(...keyLengths),
    minEntropy,
    formats,
    customPatterns,
    includeContext,
    contextBytes,
    maxResults,
    maxChunkBytes,
    overlapBytes,
    scanWindowStart,
    scanWindowEnd,
  };
}

/* ── Scanning ─────────────────────────────────────────────────────── */

function scanChunk(
  combined: Buffer,
  baseOffset: number,
  cfg: NormalizedConfig,
  emit: (hit: RawHit) => void,
): void {
  if (cfg.formats.has('raw')) {
    for (const w of cfg.keyLengths) {
      if (w > combined.length) continue;
      scanSlidingEntropy(combined, w, cfg.minEntropy, (offset, entropy) => {
        const slice = combined.subarray(offset, offset + w);
        emit({
          absOffset: baseOffset + offset,
          length: w,
          format: 'raw',
          entropy,
          bytes: Uint8Array.from(slice),
        });
      });
    }
  }

  if (cfg.formats.has('base64')) {
    for (const hit of scanBase64Runs(combined, baseOffset, cfg)) emit(hit);
  }
  if (cfg.formats.has('hex')) {
    for (const hit of scanHexRuns(combined, baseOffset, cfg)) emit(hit);
  }
  if (cfg.formats.has('custom') && cfg.customPatterns.length > 0) {
    for (const hit of scanCustomPatterns(combined, baseOffset, cfg.customPatterns)) {
      emit({
        ...hit,
        entropy: shannonEntropy(hit.bytes, 0, hit.length),
      });
    }
  }
}

function isBase64Char(b: number): boolean {
  // The index is a byte value from the bounded scanner buffer.
  // eslint-disable-next-line security/detect-object-injection -- fixed 256-entry typed-array lookup
  return BASE64_CHAR_LUT[b] === 1;
}

function isHexChar(b: number): boolean {
  // The index is a byte value from the bounded scanner buffer.
  // eslint-disable-next-line security/detect-object-injection -- fixed 256-entry typed-array lookup
  return HEX_CHAR_LUT[b] === 1;
}

function* scanBase64Runs(
  buf: Buffer,
  baseOffset: number,
  cfg: NormalizedConfig,
): Generator<RawHit> {
  const minLen = BINARY_SECRETS_MIN_BASE64_LENGTH;
  const maxLen = BINARY_SECRETS_MAX_BASE64_LENGTH;
  const allowedLengths = new Set(cfg.keyLengths);
  let start = -1;
  for (let i = 0; i <= buf.length; i++) {
    const b = i < buf.length ? (buf[i] as number) : -1;
    const inRun = b !== -1 && isBase64Char(b);
    if (inRun) {
      if (start === -1) start = i;
      continue;
    }
    if (start === -1) continue;
    const runStart = start;
    start = -1;
    // Run terminated at i. Consume optional '=' padding (at most 2).
    let end = i;
    let padding = 0;
    while (padding < 2 && end < buf.length && (buf[end] as number) === 0x3d) {
      end++;
      padding++;
    }
    const runLen = end - runStart;
    if (runLen < minLen || runLen > maxLen) continue;
    // Diversity gate: reject all-same-character or trivial runs (less than 5
    // distinct chars across an ≥24-char run is almost always noise).
    const distinctChars = countDistinct(buf, runStart, runLen);
    if (distinctChars < 5) continue;
    const slice = buf.subarray(runStart, end);
    let decoded: Buffer;
    try {
      decoded = Buffer.from(slice.toString('ascii'), 'base64');
    } catch {
      continue;
    }
    if (decoded.length === 0) continue;
    if (!allowedLengths.has(decoded.length)) continue;
    const bytes = Uint8Array.from(decoded);
    yield {
      absOffset: baseOffset + runStart,
      length: decoded.length,
      format: 'base64',
      entropy: shannonEntropy(bytes, 0, bytes.length),
      bytes,
    };
  }
}

function* scanHexRuns(buf: Buffer, baseOffset: number, cfg: NormalizedConfig): Generator<RawHit> {
  const minLen = BINARY_SECRETS_MIN_HEX_LENGTH;
  const maxLen = BINARY_SECRETS_MAX_HEX_LENGTH;
  const allowedLengths = new Set(cfg.keyLengths);
  let start = -1;
  for (let i = 0; i <= buf.length; i++) {
    const b = i < buf.length ? (buf[i] as number) : -1;
    const inRun = b !== -1 && isHexChar(b);
    if (inRun) {
      if (start === -1) start = i;
      continue;
    }
    if (start === -1) continue;
    let runLen = i - start;
    // Trim to even length so the decoded byte count is well-defined.
    if (runLen % 2 === 1) runLen -= 1;
    const runStart = start;
    start = -1;
    if (runLen < minLen || runLen > maxLen) continue;
    const decodedLen = runLen / 2;
    if (!allowedLengths.has(decodedLen)) continue;
    const slice = buf.subarray(runStart, runStart + runLen);
    const decoded = Buffer.from(slice.toString('ascii'), 'hex');
    if (decoded.length !== decodedLen) continue;
    const bytes = Uint8Array.from(decoded);
    yield {
      absOffset: baseOffset + runStart,
      length: decodedLen,
      format: 'hex',
      entropy: shannonEntropy(bytes, 0, bytes.length),
      bytes,
    };
  }
}

function countDistinct(buf: Buffer, start: number, length: number): number {
  distinctEpoch = (distinctEpoch + 1) >>> 0;
  if (distinctEpoch === 0) {
    DISTINCT_SEEN.fill(0);
    distinctEpoch = 1;
  }
  const epoch = distinctEpoch;
  let count = 0;
  for (let i = start; i < start + length; i++) {
    const b = buf[i] as number;
    // b is always a byte from buf, so it is bounded to the typed-array domain.
    // eslint-disable-next-line security/detect-object-injection -- fixed 256-entry epoch table
    if (DISTINCT_SEEN[b] !== epoch) {
      // eslint-disable-next-line security/detect-object-injection -- fixed 256-entry epoch table
      DISTINCT_SEEN[b] = epoch;
      count++;
    }
  }
  return count;
}

/* ── Context materialization ──────────────────────────────────────── */

async function materializeCandidates(
  filePath: string,
  scored: readonly RawHit[],
  cfg: NormalizedConfig,
  totalSize: number,
): Promise<readonly KeyCandidate[]> {
  const out: KeyCandidate[] = [];
  const needFileReads = cfg.includeContext && cfg.contextBytes > 0 && scored.length > 0;
  // filePath was validated with stat before this read-only context pass.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated input is read only
  const fh = needFileReads ? await open(filePath, 'r') : null;
  const scratch = needFileReads ? Buffer.allocUnsafe(cfg.contextBytes) : null;

  try {
    for (const hit of scored) {
      const previewLen = Math.min(hit.length, BINARY_SECRETS_VALUE_PREVIEW_BYTES);
      const preview = Buffer.from(hit.bytes.subarray(0, previewLen)).toString('hex');
      const candidate: KeyCandidate = {
        offset: hit.absOffset,
        length: hit.length,
        format: hit.format,
        entropy: hit.entropy,
        value: preview,
        ...(hit.length > previewLen ? { valueTruncated: true } : {}),
        ...(hit.customCategory !== undefined ? { customCategory: hit.customCategory } : {}),
        ...(cfg.includeContext
          ? {
              context: await readContextWindow(fh, scratch, hit, cfg.contextBytes, totalSize),
            }
          : {}),
      };
      out.push(candidate);
    }
  } finally {
    if (fh) {
      await fh.close();
    }
  }
  return out;
}

async function readContextWindow(
  fh: FileHandle | null,
  scratch: Buffer | null,
  hit: RawHit,
  contextBytes: number,
  totalSize: number,
): Promise<KeyCandidateContext> {
  if (contextBytes === 0 || !fh || !scratch) {
    return { before: '', after: '', beforeAscii: '', afterAscii: '' };
  }
  // `hit.length` is the **decoded** byte count. For base64/hex the
  // encoded run on disk is wider than the decoded payload — using
  // `length` directly would place `afterStart` inside the encoded run
  // and surface the candidate's own characters as trailing context.
  // Recompute the encoded width per format.
  const encodedLength =
    hit.format === 'hex'
      ? hit.length * 2
      : hit.format === 'base64'
        ? Math.ceil(hit.length / 3) * 4
        : hit.length;
  const beforeStart = Math.max(0, hit.absOffset - contextBytes);
  const beforeEnd = hit.absOffset;
  const afterStart = Math.min(totalSize, hit.absOffset + encodedLength);
  const afterEnd = Math.min(totalSize, afterStart + contextBytes);

  const before = await readRangeWithHandle(fh, scratch, beforeStart, beforeEnd);
  const beforeHex = before.toString('hex');
  const beforeAscii = toAsciiPrintable(before);

  const after = await readRangeWithHandle(fh, scratch, afterStart, afterEnd);
  return {
    before: beforeHex,
    after: after.toString('hex'),
    beforeAscii,
    afterAscii: toAsciiPrintable(after),
  };
}

/**
 * Read `[start, end)` from an already-open `FileHandle` into a reusable scratch buffer.
 *
 * @param fh - Open read-only file handle shared across candidate context reads.
 * @param scratch - Reusable buffer of at least `end - start` bytes.
 * @param start - Inclusive byte offset to begin reading.
 * @param end - Exclusive byte offset to stop reading.
 * @returns Subarray view of `scratch` containing the bytes actually read.
 */
async function readRangeWithHandle(
  fh: FileHandle,
  scratch: Buffer,
  start: number,
  end: number,
): Promise<Buffer> {
  const targetLen = end - start;
  if (targetLen <= 0) return Buffer.alloc(0);
  let totalRead = 0;
  while (totalRead < targetLen) {
    const { bytesRead } = await fh.read(
      scratch,
      totalRead,
      targetLen - totalRead,
      start + totalRead,
    );
    if (bytesRead <= 0) break;
    totalRead += bytesRead;
  }
  return scratch.subarray(0, totalRead);
}

function toAsciiPrintable(buf: Buffer): string {
  let s = '';
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i] as number;
    s += b >= MIN_PRINTABLE && b <= MAX_PRINTABLE ? String.fromCharCode(b) : '.';
  }
  return s;
}
