/**
 * GdbRspProtocol — unit tests for RSP encoding/decoding helpers.
 */
import { describe, expect, it } from 'vitest';
import {
  GDB_REG_NAMES,
  GDB_REG_COUNT,
  GDB_REG_HEX_BYTES,
  computeRspChecksum,
  decodeRspPacket,
  encodeRspPacket,
  rleEncode,
  rleDecode,
  parseRspFields,
  bytesToHex,
  hexToBytes,
  toHex,
  fromHex,
  generateTargetXml,
  generateThreadsXml,
} from '@native/GdbRspProtocol';

// ── constants ─────────────────────────────────────────────────────

describe('GDB_REG_NAMES', () => {
  it('contains 33 registers: x0-x30, sp, pc', () => {
    expect(GDB_REG_COUNT).toBe(33);
    expect(GDB_REG_NAMES[0]).toBe('x0');
    expect(GDB_REG_NAMES[30]).toBe('x30');
    expect(GDB_REG_NAMES[31]).toBe('sp');
    expect(GDB_REG_NAMES[32]).toBe('pc');
  });

  it('is frozen (immutable)', () => {
    expect(() => {
      (GDB_REG_NAMES as string[])[0] = 'bad';
    }).toThrow();
  });
});

describe('GDB_REG_HEX_BYTES', () => {
  it('is 16 (8 bytes in hex)', () => {
    expect(GDB_REG_HEX_BYTES).toBe(16);
  });
});

// ── checksum ───────────────────────────────────────────────────────

describe('computeRspChecksum', () => {
  it('computes modulo-256 sum of all bytes', () => {
    // 'S' = 0x53 = 83, '0' = 0x30 = 48, '5' = 0x35 = 53. Sum = 184 = 0xb8
    expect(computeRspChecksum('S05')).toBe('b8');
  });

  it('handles empty string', () => {
    expect(computeRspChecksum('')).toBe('00');
  });

  it('wraps at 256', () => {
    // 'xxxx' = 120*4 = 480, 480 mod 256 = 224 = 0xe0
    expect(computeRspChecksum('xxxx')).toBe('e0');
  });

  it('is always 2 lowercase chars', () => {
    expect(computeRspChecksum('g')).toHaveLength(2);
    expect(computeRspChecksum('a')).toBe(computeRspChecksum('a').toLowerCase());
  });
});

// ── packet encode/decode ───────────────────────────────────────────

describe('decodeRspPacket', () => {
  it('parses a valid packet with checksum', () => {
    const result = decodeRspPacket('$S05#b8');
    expect(result.valid).toBe(true);
    expect(result.data).toBe('S05');
  });

  it('rejects packet without $ prefix', () => {
    const result = decodeRspPacket('S05#b8');
    expect(result.valid).toBe(false);
  });

  it('rejects packet without #checksum', () => {
    const result = decodeRspPacket('$S05');
    expect(result.valid).toBe(false);
  });

  it.each(['$S05#00', '$S05#zz', '$S05#b', '$S05#b80', '$S05#b8extra'])(
    'rejects an invalid checksum or trailing data in %s',
    (packet) => {
      expect(decodeRspPacket(packet).valid).toBe(false);
    },
  );

  it('accepts uppercase checksum digits', () => {
    expect(decodeRspPacket('$S05#B8')).toEqual({ data: 'S05', valid: true });
  });

  it('handles empty data', () => {
    const result = decodeRspPacket('$#00');
    expect(result.valid).toBe(true);
    expect(result.data).toBe('');
  });

  it('trims whitespace', () => {
    const result = decodeRspPacket('  $g#67  ');
    expect(result.valid).toBe(true);
    expect(result.data).toBe('g');
  });

  it('handles $qSupported packet', () => {
    const pkt = encodeRspPacket('qSupported:multiprocess+;swbreak+');
    const result = decodeRspPacket(pkt);
    expect(result.valid).toBe(true);
    expect(result.data).toContain('qSupported');
    expect(result.data).toContain('multiprocess+');
  });
});

describe('encodeRspPacket', () => {
  it('wraps data in $...#checksum format', () => {
    const pkt = encodeRspPacket('OK');
    expect(pkt.startsWith('$')).toBe(true);
    expect(pkt).toContain('#');
    // OK = 0x4F + 0x4B = 0x9A
    expect(pkt).toBe('$OK#9a');
  });

  it('produces a packet that decodeRspPacket can parse', () => {
    const data = '0000000100000002';
    const pkt = encodeRspPacket(data);
    const result = decodeRspPacket(pkt);
    expect(result.valid).toBe(true);
    expect(result.data).toBe(data);
  });

  it('handles empty string', () => {
    const pkt = encodeRspPacket('');
    expect(pkt).toBe('$#00');
  });
});

// ── run-length encoding ────────────────────────────────────────────

describe('rleEncode', () => {
  it('passes through short strings without compression', () => {
    expect(rleEncode('abc')).toBe('abc');
  });

  it('matches the standard wire examples with additional-repeat counts', () => {
    expect(rleEncode('0000')).toBe('0* ');
    expect(rleEncode('00000')).toBe('0*!');
    expect(rleEncode('00000000')).toBe('0*"00');
  });

  it.each([7, 8, 15, 17])('avoids reserved count characters for a run of %i', (length) => {
    const encoded = rleEncode('a'.repeat(length));
    const count = encoded[encoded.indexOf('*') + 1]!;
    expect('#$+-').not.toContain(count);
    expect(rleDecode(encoded)).toBe('a'.repeat(length));
  });

  it('does not compress runs of 3', () => {
    expect(rleEncode('000')).toBe('000');
  });

  it('round-trips through rleDecode', () => {
    const orig = '0'.repeat(10) + '1'.repeat(20) + '2'.repeat(3);
    const encoded = rleEncode(orig);
    const decoded = rleDecode(encoded);
    expect(decoded).toBe(orig);
  });

  it('caps each run at 98 characters (97 additional repeats)', () => {
    expect(rleEncode('a'.repeat(98))).toBe('a*~');
    expect(rleEncode('a'.repeat(99))).toBe('a*~a');
    expect(rleDecode(rleEncode('a'.repeat(200)))).toBe('a'.repeat(200));
  });
});

describe('rleDecode', () => {
  it('handles string without any * markers', () => {
    expect(rleDecode('abcdef')).toBe('abcdef');
  });

  it('decodes known wire sequences as additional repetitions', () => {
    expect(rleDecode('0* ')).toBe('0000');
    expect(rleDecode('0*"00')).toBe('00000000');
    expect(rleDecode('a*~')).toBe('a'.repeat(98));
    expect(rleDecode('a* * ')).toBe('a'.repeat(7));
  });

  it.each(['* ', 'a*', 'a*#', 'a*$', 'a*\x1f', 'a*\x7f'])(
    'rejects malformed run-length data %j',
    (data) => expect(() => rleDecode(data)).toThrow('Invalid RSP run-length sequence'),
  );
});

// ── parseRspFields ─────────────────────────────────────────────────

describe('parseRspFields', () => {
  it('splits m command: maddr,len', () => {
    // Split on comma only: m1000,10 → ['m1000', '10']
    const fields = parseRspFields('m1000,10');
    expect(fields).toEqual(['m1000', '10']);
  });

  it('splits M command: Maddr,len:data', () => {
    // Split on comma + colon: M1000,10:ff → ['M1000', '10', 'ff']
    const fields = parseRspFields('M1000,10:ff');
    expect(fields).toEqual(['M1000', '10', 'ff']);
  });

  it('splits Z command: Z0,addr,kind', () => {
    const fields = parseRspFields('Z0,1000,4');
    expect(fields).toEqual(['Z0', '1000', '4']);
  });

  it('splits vCont: vCont;s:1', () => {
    const fields = parseRspFields('vCont;s:1');
    expect(fields).toEqual(['vCont', 's:1']);
  });
});

// ── hex conversion ─────────────────────────────────────────────────

describe('bytesToHex', () => {
  it('converts Uint8Array to hex', () => {
    const bytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    expect(bytesToHex(bytes)).toBe('deadbeef');
  });

  it('converts number array to hex', () => {
    expect(bytesToHex([0x00, 0xff, 0x0a])).toBe('00ff0a');
  });

  it('handles empty array', () => {
    expect(bytesToHex([])).toBe('');
    expect(bytesToHex(new Uint8Array(0))).toBe('');
  });
});

describe('hexToBytes', () => {
  it('converts hex to Uint8Array', () => {
    const bytes = hexToBytes('deadbeef');
    expect(bytes).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });

  it('handles odd-length hex (pads with leading zero)', () => {
    const bytes = hexToBytes('fff');
    expect(bytes).toEqual(new Uint8Array([0x0f, 0xff]));
  });
});

describe('toHex', () => {
  it('converts number to unpadded hex', () => {
    expect(toHex(255)).toBe('ff');
  });

  it('pads to specified width', () => {
    expect(toHex(1, 8)).toBe('00000001');
  });
});

describe('fromHex', () => {
  it('parses hex string with 0x prefix', () => {
    expect(fromHex('0x1000')).toBe(4096);
  });

  it('parses hex string without 0x prefix', () => {
    expect(fromHex('ff')).toBe(255);
  });
});

// ── target XML ─────────────────────────────────────────────────────

describe('generateTargetXml', () => {
  it('includes architecture aarch64', () => {
    const xml = generateTargetXml();
    expect(xml).toContain('<architecture>aarch64</architecture>');
  });

  it('includes x0-x30 registers', () => {
    const xml = generateTargetXml();
    for (let i = 0; i <= 30; i++) {
      expect(xml).toContain(`<reg name="x${i}"`);
    }
  });

  it('includes sp and pc registers', () => {
    const xml = generateTargetXml();
    expect(xml).toContain('<reg name="sp"');
    expect(xml).toContain('<reg name="pc"');
  });
});

describe('generateThreadsXml', () => {
  it('includes thread id 1', () => {
    const xml = generateThreadsXml();
    expect(xml).toContain('<thread id="1"');
    expect(xml).toContain('nemu-main');
  });
});
