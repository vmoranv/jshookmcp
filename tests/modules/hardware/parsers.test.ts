import { describe, expect, it } from 'vitest';
import { parseSmbios } from '@modules/hardware/parsers/smbios';
import { decodeHidDescriptorItems } from '@modules/hardware/parsers/hid-descriptor';
import {
  acpiChecksumValid,
  ecamAddress,
  findMcfgSegment,
  parseAcpiTable,
  parseMcfgSegments,
} from '@modules/hardware/parsers/acpi';
import { parsePciBars, parsePciConfig, parsePciHardwareId } from '@modules/hardware/parsers/pci';
import { parsePredictFailure, parseStorageDescriptor } from '@modules/hardware/parsers/storage';
import { walkPageTable } from '@modules/hardware/parsers/page-table';

function smbiosStructure(type: number, handle: number, body: Buffer, strings: string[]): Buffer {
  const header = Buffer.alloc(4);
  header[0] = type;
  header[1] = 4 + body.length;
  header.writeUInt16LE(handle, 2);
  const stringBytes = strings.length
    ? Buffer.concat(strings.flatMap((value) => [Buffer.from(value, 'latin1'), Buffer.from([0])]))
    : Buffer.alloc(0);
  return Buffer.concat([header, body, stringBytes, Buffer.alloc(strings.length ? 1 : 2)]);
}

function smbiosTable(structures: Buffer[]): Buffer {
  const payload = Buffer.concat(structures);
  const header = Buffer.alloc(8);
  header[1] = 3;
  header[2] = 5;
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

describe('parseSmbios', () => {
  it('decodes type 1 system information and string tables', () => {
    const body = Buffer.alloc(0x1b);
    body[0] = 1;
    body[1] = 2;
    body[2] = 3;
    body[3] = 4;
    body[0x14] = 6;
    body[0x15] = 5;
    body[0x16] = 6;
    const table = parseSmbios(
      smbiosTable([
        smbiosStructure(1, 1, body, ['Acme', 'Workstation', '1.0', 'SN-1', 'SKU-9', 'Family-X']),
      ]),
    );
    expect(table.version).toBe('3.5');
    expect(table.structures).toHaveLength(1);
    expect(table.structures[0]?.fields).toMatchObject({
      manufacturer: 'Acme',
      productName: 'Workstation',
      version: '1.0',
      serialNumber: 'SN-1',
      skuNumber: 'SKU-9',
      family: 'Family-X',
      wakeUpType: 6,
    });
    expect(table.structures[0]?.typeName).toBe('System');
  });

  it('rejects a table shorter than the 8-byte header', () => {
    expect(() => parseSmbios(Buffer.alloc(4))).toThrow(/too short/u);
  });

  it('stops at an end-of-table structure and reports trailing bytes', () => {
    const end = smbiosStructure(100, 1, Buffer.alloc(0), []);
    const payload = Buffer.concat([end, Buffer.from([0])]);
    const header = Buffer.alloc(8);
    header[1] = 3;
    header[2] = 5;
    header.writeUInt32LE(payload.length, 4);
    const table = parseSmbios(Buffer.concat([header, payload]));
    expect(table.structures.map((structure) => structure.type)).toEqual([100]);
    expect(table.limitations.join(' ')).toMatch(/trailing/u);
  });
});

describe('decodeHidDescriptorItems', () => {
  it('decodes short items using their type and tag', () => {
    expect(decodeHidDescriptorItems('05010902a101')).toMatchObject([
      { kind: 'global', label: 'usage-page', valueHex: '0x1', rawHex: '0501' },
      { kind: 'local', label: 'usage', valueHex: '0x2', rawHex: '0902' },
      { kind: 'main', label: 'collection', valueHex: '0x1', rawHex: 'a101' },
    ]);
  });

  it('decodes report id and report count global items', () => {
    expect(decodeHidDescriptorItems('85019503')).toMatchObject([
      { kind: 'global', label: 'report-id', valueHex: '0x1' },
      { kind: 'global', label: 'report-count', valueHex: '0x3' },
    ]);
  });

  it('decodes long-item payloads and preserves reserved item values', () => {
    expect(decodeHidDescriptorItems('fe02aabbccfd34')).toMatchObject([
      { kind: 'long', tag: 0xaa, valueHex: 'bbcc', rawHex: 'fe02aabbcc' },
      { kind: 'reserved', tag: 15, valueHex: '0x34', rawHex: 'fd34' },
    ]);
  });

  it('rejects malformed hexadecimal and truncated items', () => {
    for (const hex of ['0', 'gg', '8101fe01aa', 'fe01', 'fe02aabb']) {
      expect(() => decodeHidDescriptorItems(hex)).toThrow();
    }
  });
});

function acpiTable(signature: string, body: Buffer): Buffer {
  const length = 36 + body.length;
  const buffer = Buffer.alloc(length);
  buffer.write(signature, 0, 'ascii');
  buffer.writeUInt32LE(length, 4);
  buffer[8] = 1;
  buffer.write('OEMID ', 10, 'ascii');
  buffer.write('OEMTABLE', 16, 'ascii');
  buffer.writeUInt32LE(1, 24);
  buffer.write('MSFT', 28, 'ascii');
  buffer.writeUInt32LE(1, 32);
  body.copy(buffer, 36);
  buffer[9] = 0;
  const sum = buffer.reduce((total, byte) => (total + byte) & 0xff, 0);
  buffer[9] = (0x100 - sum) & 0xff;
  return buffer;
}

function mcfgTable(
  segments: Array<{ base: bigint; group: number; start: number; end: number }>,
): Buffer {
  const body = Buffer.alloc(8 + segments.length * 16);
  segments.forEach((segment, index) => {
    const offset = 8 + index * 16;
    body.writeBigUInt64LE(segment.base, offset);
    body.writeUInt16LE(segment.group, offset + 8);
    body[offset + 10] = segment.start;
    body[offset + 11] = segment.end;
  });
  return acpiTable('MCFG', body);
}

describe('ACPI parsing', () => {
  it('validates the checksum and parses MCFG ECAM segments', () => {
    const raw = mcfgTable([{ base: 0xe000_0000n, group: 0, start: 0, end: 0xff }]);
    expect(acpiChecksumValid(raw)).toBe(true);
    const table = parseAcpiTable(raw);
    expect(table.signature).toBe('MCFG');
    expect(table.checksumValid).toBe(true);
    expect(table.mcfgSegments).toEqual([
      { baseAddress: '0xe0000000', segmentGroup: 0, startBus: 0, endBus: 255 },
    ]);
    const segment = findMcfgSegment(parseMcfgSegments(raw), 7);
    expect(segment).toBeDefined();
    expect(ecamAddress(segment!, 7, 1, 2, 0x10)).toBe(
      0xe000_0000n + (7n << 20n) + (1n << 15n) + (2n << 12n) + 0x10n,
    );
  });

  it('rejects an invalid table length', () => {
    const raw = acpiTable('TEST', Buffer.alloc(0));
    raw.writeUInt32LE(1, 4);
    expect(() => parseAcpiTable(raw)).toThrow(/invalid length/u);
  });
});

describe('PCI parsing', () => {
  it('decodes vendor/device ids from a hardware id', () => {
    expect(parsePciHardwareId('PCI\\VEN_10DE&DEV_2684&SUBSYS_12345678&REV_A1')).toEqual({
      vendorId: '10DE',
      deviceId: '2684',
      subsystemId: '12345678',
      revision: 'A1',
    });
  });

  it('decodes I/O, 32-bit and 64-bit BARs', () => {
    const raw = Buffer.alloc(0x40);
    raw.writeUInt32LE(0xc001, 0x10);
    raw.writeUInt32LE(0xfe000000, 0x14);
    raw.writeUInt32LE(0x00000004, 0x18);
    raw.writeUInt32LE(0x00000001, 0x1c);
    const bars = parsePciBars(raw);
    expect(bars[0]).toMatchObject({ kind: 'io', address: '0xc000' });
    expect(bars[1]).toMatchObject({ kind: 'memory32', address: '0xfe000000' });
    expect(bars[2]).toMatchObject({ kind: 'memory64', address: '0x100000000' });
  });

  it('parses the standard config header', () => {
    const raw = Buffer.alloc(0x40);
    raw.writeUInt16LE(0x8086, 0);
    raw.writeUInt16LE(0x1234, 2);
    raw[0x0b] = 0x03;
    raw[0x0e] = 0x80;
    const config = parsePciConfig(raw, 0, 1, 0, 0);
    expect(config).toMatchObject({
      vendorId: 0x8086,
      deviceId: 0x1234,
      classCode: 0x03,
      headerType: 0x80,
    });
  });
});

describe('storage descriptor parsing', () => {
  it('reads string offsets and bus type', () => {
    const raw = Buffer.alloc(96);
    raw.writeUInt32LE(4, 0);
    raw.writeUInt32LE(96, 4);
    raw[11] = 1;
    raw.writeUInt32LE(36, 12);
    raw.writeUInt32LE(48, 16);
    raw.writeUInt32LE(64, 20);
    raw.writeUInt32LE(72, 24);
    raw.writeUInt32LE(17, 28);
    raw.write('ACME\0', 36, 'ascii');
    raw.write('FastDisk\0', 48, 'ascii');
    raw.write('1.0\0', 64, 'ascii');
    raw.write('SER\0', 72, 'ascii');
    expect(parseStorageDescriptor(raw)).toMatchObject({
      vendor: 'ACME',
      product: 'FastDisk',
      revision: '1.0',
      serial: 'SER',
      busType: 17,
      commandQueueing: true,
    });
  });

  it('parses predict-failure output', () => {
    const raw = Buffer.alloc(8);
    raw.writeUInt32LE(1, 0);
    expect(parsePredictFailure(raw)).toMatchObject({ predictFailure: true });
  });
});

describe('walkPageTable', () => {
  it('walks four levels to a 4 KiB page', async () => {
    const pages = new Map<bigint, bigint>();
    const pml4 = 0x1000n;
    const pdpt = 0x2000n;
    const pd = 0x3000n;
    const pt = 0x4000n;
    const va = (1n << 39n) | (1n << 30n) | (1n << 21n) | (1n << 12n) | 0x78n;
    pages.set(pml4 + 8n, pdpt | 0x3n);
    pages.set(pdpt + 8n, pd | 0x3n);
    pages.set(pd + 8n, pt | 0x3n);
    pages.set(pt + 8n, 0xabc000n | 0x3n);
    const read = async (address: bigint, size: number) => {
      expect(size).toBe(8);
      const value = pages.get(address);
      if (value === undefined) return null;
      const buffer = Buffer.alloc(8);
      buffer.writeBigUInt64LE(value);
      return buffer;
    };
    const walk = await walkPageTable(va, pml4, read);
    expect(walk.error).toBeUndefined();
    expect(walk.pageSize).toBe(4096);
    expect(walk.physicalAddress).toBe(`0x${(0xabc000n + (va & 0xfffn)).toString(16)}`);
    expect(walk.levels.map((level) => level.name)).toEqual(['PML4', 'PDPT', 'PD', 'PT']);
  });

  it('returns a level trace and error when a page is not present', async () => {
    const walk = await walkPageTable(0x1000n, 0x1000n, async () => null);
    expect(walk.physicalAddress).toBeNull();
    expect(walk.error).toMatch(/PML4/u);
  });
});
