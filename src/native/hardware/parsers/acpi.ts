import type { AcpiMcfgSegment, AcpiTable, AcpiTableHeader } from '../types';

const TABLE_HEADER_SIZE = 36;
const MCFG_RESERVED_SIZE = 8;
const MCFG_SEGMENT_SIZE = 16;

function trimAscii(buf: Buffer, start: number, length: number): string {
  if (start >= buf.length) return '';
  return buf
    .toString('ascii', start, Math.min(buf.length, start + length))
    .replace(/\0+$/u, '')
    .trim();
}

export function acpiChecksumValid(table: Buffer): boolean {
  if (table.length < TABLE_HEADER_SIZE) return false;
  let sum = 0;
  for (const byte of table) sum = (sum + byte) & 0xff;
  return sum === 0;
}

// fallow-ignore-next-line unused-export -- public parse surface reused by callers/tests
export function parseAcpiHeader(raw: Buffer): AcpiTableHeader {
  if (raw.length < TABLE_HEADER_SIZE) {
    throw new Error(`ACPI table too short: ${raw.length} bytes`);
  }
  const signature = trimAscii(raw, 0, 4);
  const length = raw.readUInt32LE(4);
  if (length < TABLE_HEADER_SIZE || length > raw.length) {
    throw new Error(`ACPI table ${signature || '<unknown>'} has invalid length ${length}`);
  }
  return {
    signature,
    length,
    revision: raw[8] ?? 0,
    checksum: raw[9] ?? 0,
    oemId: trimAscii(raw, 10, 6),
    oemTableId: trimAscii(raw, 16, 8),
    oemRevision: raw.readUInt32LE(24),
    creatorId: trimAscii(raw, 28, 4),
    creatorRevision: raw.readUInt32LE(32),
    checksumValid: acpiChecksumValid(raw.subarray(0, length)),
  };
}

/** Parse MCFG PCIe enhanced-configuration-space segments. */
export function parseMcfgSegments(raw: Buffer): AcpiMcfgSegment[] {
  const header = parseAcpiHeader(raw);
  if (header.signature !== 'MCFG') {
    throw new Error(`Expected MCFG table, got ${header.signature}`);
  }
  const segments: AcpiMcfgSegment[] = [];
  for (
    let offset = TABLE_HEADER_SIZE + MCFG_RESERVED_SIZE;
    offset + MCFG_SEGMENT_SIZE <= header.length;
    offset += MCFG_SEGMENT_SIZE
  ) {
    const base = raw.readBigUInt64LE(offset);
    const segmentGroup = raw.readUInt16LE(offset + 8);
    segments.push({
      baseAddress: `0x${base.toString(16)}`,
      segmentGroup,
      startBus: raw[offset + 10] ?? 0,
      endBus: raw[offset + 11] ?? 0,
    });
  }
  return segments;
}

export function parseAcpiTable(raw: Buffer, includeRaw = false): AcpiTable {
  const header = parseAcpiHeader(raw);
  const table: AcpiTable = { ...header };
  if (header.signature === 'MCFG') {
    table.mcfgSegments = parseMcfgSegments(raw);
  }
  if (includeRaw) {
    table.rawHex = raw.subarray(0, header.length).toString('hex');
  }
  return table;
}

/** Find the MCFG segment covering a PCI bus number. */
export function findMcfgSegment(
  segments: readonly AcpiMcfgSegment[],
  bus: number,
): AcpiMcfgSegment | undefined {
  return segments.find((segment) => bus >= segment.startBus && bus <= segment.endBus);
}

/** ECAM physical address for a PCI config-space access. */
export function ecamAddress(
  segment: AcpiMcfgSegment,
  bus: number,
  device: number,
  func: number,
  offset: number,
): bigint {
  const base = BigInt(segment.baseAddress);
  const busOffset = BigInt(bus - segment.startBus) << 20n;
  const deviceOffset = BigInt(device) << 15n;
  const functionOffset = BigInt(func) << 12n;
  return base + busOffset + deviceOffset + functionOffset + BigInt(offset);
}
