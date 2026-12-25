import type { SmbiosStructure, SmbiosTable } from '../types';

const TYPE_NAMES: Readonly<Record<number, string>> = {
  0: 'BIOS',
  1: 'System',
  2: 'Baseboard',
  3: 'Chassis',
  4: 'Processor',
  7: 'Cache',
  16: 'PhysicalMemoryArray',
  17: 'MemoryDevice',
  19: 'MemoryArrayMappedAddress',
  20: 'MemoryDeviceMappedAddress',
  32: 'SystemBoot',
  127: 'EndOfTable',
};

const MAX_STRUCTURES = 512;

function readString(strings: readonly string[], index: number): string | undefined {
  if (index <= 0 || index > strings.length) return undefined;
  return strings[index - 1]?.trim();
}

function readU16(buf: Buffer, offset: number): number | undefined {
  return offset + 2 <= buf.length ? buf.readUInt16LE(offset) : undefined;
}

function readU32(buf: Buffer, offset: number): number | undefined {
  return offset + 4 <= buf.length ? buf.readUInt32LE(offset) : undefined;
}

function readU64(buf: Buffer, offset: number): bigint | undefined {
  return offset + 8 <= buf.length ? buf.readBigUInt64LE(offset) : undefined;
}

function parseFormatted(type: number, formatted: Buffer, strings: readonly string[]) {
  const text = (indexOffset: number): string | undefined => {
    if (indexOffset >= formatted.length) return undefined;
    return readString(strings, formatted[indexOffset] ?? 0);
  };
  const u16 = (offset: number) => readU16(formatted, offset);
  const u32 = (offset: number) => readU32(formatted, offset);
  const u64 = (offset: number) => {
    const value = readU64(formatted, offset);
    return value === undefined ? undefined : value.toString();
  };

  switch (type) {
    case 0:
      return {
        vendor: text(0x04),
        version: text(0x05),
        releaseDate: text(0x08),
        romSize: formatted[0x09] === undefined ? undefined : (formatted[0x09] + 1) * 64 * 1024,
        characteristics: u64(0x10),
      };
    case 1:
      return {
        manufacturer: text(0x04),
        productName: text(0x05),
        version: text(0x06),
        serialNumber: text(0x07),
        uuid: formatted.subarray(0x08, 0x18).toString('hex'),
        wakeUpType: formatted[0x18],
        skuNumber: text(0x19),
        family: text(0x1a),
      };
    case 2:
      return {
        manufacturer: text(0x04),
        productName: text(0x05),
        version: text(0x06),
        serialNumber: text(0x07),
        assetTag: text(0x08),
        boardType: formatted[0x0d],
      };
    case 3:
      return {
        manufacturer: text(0x04),
        version: text(0x05),
        serialNumber: text(0x06),
        assetTag: text(0x07),
        chassisType: formatted[0x0d],
      };
    case 4:
      return {
        socket: text(0x04),
        manufacturer: text(0x07),
        version: text(0x10),
        voltage: formatted[0x11],
        externalClock: u16(0x12),
        maxSpeed: u16(0x14),
        currentSpeed: u16(0x16),
        status: formatted[0x18],
        upgrade: formatted[0x19],
        processorId: formatted.subarray(0x1a, 0x22).toString('hex'),
        coreCount: formatted[0x23],
        threadCount: formatted[0x25],
      };
    case 17:
      return {
        physicalArrayHandle: u16(0x04),
        errorInformationHandle: u16(0x06),
        totalWidth: u16(0x08),
        dataWidth: u16(0x0a),
        sizeMb: u16(0x0c),
        formFactor: formatted[0x0e],
        deviceLocator: text(0x10),
        bankLocator: text(0x11),
        memoryType: formatted[0x12],
        typeDetail: u16(0x13),
        speedMtps: u16(0x15),
        manufacturer: text(0x17),
        serialNumber: text(0x18),
        assetTag: text(0x19),
        partNumber: text(0x1a),
        extendedSizeMb: u32(0x1c),
        configuredSpeedMtps: u16(0x20),
      };
    default:
      return {};
  }
}

/**
 * Read the unformatted SMBIOS string-set starting at `start` within a bounded table buffer.
 *
 * Per the DMTF SMBIOS specification:
 * - An unpopulated string section is terminated immediately by two NUL bytes (`0x00 0x00`).
 * - A populated string section contains one or more NUL-terminated strings (`"foo\0"`),
 *   followed by a single trailing NUL (`0x00`), which together with the last string's
 *   NUL forms the double-NUL structure terminator. Consuming an extra `0x00` after a
 *   non-empty string list would swallow the `Type = 0` (`BIOS`) header byte of a
 *   following structure.
 */
function readStrings(buf: Buffer, start: number): { strings: string[]; next: number } {
  const strings: string[] = [];
  let cursor = start;
  if (cursor >= buf.length) {
    return { strings, next: cursor };
  }
  if (buf.at(cursor) === 0) {
    cursor += 1;
    if (cursor < buf.length && buf.at(cursor) === 0) {
      cursor += 1;
    }
    return { strings, next: cursor };
  }
  while (cursor < buf.length) {
    if (buf.at(cursor) === 0) {
      return { strings, next: cursor + 1 };
    }
    const end = buf.indexOf(0, cursor);
    if (end < 0) {
      strings.push(buf.toString('latin1', cursor));
      return { strings, next: buf.length };
    }
    strings.push(buf.toString('latin1', cursor, end));
    cursor = end + 1;
  }
  return { strings, next: cursor };
}

/**
 * Parse the raw SMBIOS table returned by GetSystemFirmwareTable('RSMB').
 *
 * Layout: RawSMBIOSData header (8 bytes) followed by a sequence of
 * `type/length/handle` structures, each terminated by a double NUL when it
 * carries strings. Malformed trailing bytes are ignored and surfaced through
 * `limitations` rather than throwing.
 */
export function parseSmbios(raw: Buffer): SmbiosTable {
  if (raw.length < 8) {
    throw new Error(`SMBIOS table too short: ${raw.length} bytes`);
  }
  const major = raw[1] ?? 0;
  const minor = raw[2] ?? 0;
  const dmiRevision = raw[3] ?? 0;
  const length = raw.readUInt32LE(4);
  const end = Math.min(raw.length, 8 + length);
  const boundedTable = raw.subarray(0, end);
  const structures: SmbiosStructure[] = [];
  const limitations: string[] = [];
  let offset = 8;
  let truncated = false;

  while (offset + 4 <= end && structures.length < MAX_STRUCTURES) {
    const type = boundedTable.at(offset) ?? 0;
    const structLength = boundedTable.at(offset + 1) ?? 0;
    const handle = boundedTable.readUInt16LE(offset + 2);
    if (structLength < 4 || offset + structLength > end) {
      limitations.push(`Truncated SMBIOS structure at offset ${offset} (type ${type})`);
      truncated = true;
      break;
    }
    const formatted = boundedTable.subarray(offset, offset + structLength);
    const parsedStrings = readStrings(boundedTable, offset + structLength);
    const fields = parseFormatted(type, formatted, parsedStrings.strings);
    structures.push({
      type,
      typeName: TYPE_NAMES[type] ?? `Type${type}`,
      handle,
      strings: parsedStrings.strings,
      fields,
    });
    offset = parsedStrings.next;
    if (type === 127) break;
  }

  if (structures.length >= MAX_STRUCTURES) {
    limitations.push(`Stopped after ${MAX_STRUCTURES} SMBIOS structures`);
  }
  if (!truncated && offset < end) {
    limitations.push(`${end - offset} trailing SMBIOS bytes were not parsed`);
  }

  return {
    version: `${major}.${minor}`,
    dmiRevision,
    length,
    structures,
    limitations,
  };
}
