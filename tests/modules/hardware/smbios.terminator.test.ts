import { describe, expect, it } from 'vitest';
import { parseSmbios } from '@modules/hardware/parsers/smbios';

describe('SMBIOS double-NUL string terminator alignment', () => {
  it('preserves a Type 0 (BIOS) structure immediately following a populated string table', () => {
    // Structure 1: Type 1 (System), length 4, strings: "Acme\0\0"
    const s1Header = Buffer.from([1, 4, 0x01, 0x00]);
    const s1Strings = Buffer.from('Acme\0\0', 'ascii');

    // Structure 2: Type 0 (BIOS), length 8, vendor string index 1 ("BIOSCorp\0\0")
    const s2Header = Buffer.from([0, 8, 0x02, 0x00, 1, 0, 0, 0]);
    const s2Strings = Buffer.from('BIOSCorp\0\0', 'ascii');

    const body = Buffer.concat([s1Header, s1Strings, s2Header, s2Strings]);
    const header = Buffer.alloc(8);
    header.writeUInt8(0, 0);
    header.writeUInt8(3, 1);
    header.writeUInt8(4, 2);
    header.writeUInt8(0, 3);
    header.writeUInt32LE(body.length, 4);

    const table = parseSmbios(Buffer.concat([header, body]));
    expect(table.structures).toHaveLength(2);
    expect(table.structures.at(0)?.type).toBe(1);
    expect(table.structures.at(1)?.type).toBe(0);
    expect(table.structures.at(1)?.strings).toEqual(['BIOSCorp']);
  });
});
