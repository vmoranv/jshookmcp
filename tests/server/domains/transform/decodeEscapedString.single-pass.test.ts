import { describe, expect, it } from 'vitest';
import { decodeEscapedString } from '@server/domains/transform/handlers/shared';

describe('decodeEscapedString single-pass escape decoding', () => {
  it('preserves literal backslash-letter sequences such as \\\\n instead of emitting backslash + newline', () => {
    const decoded = decodeEscapedString('\\\\n');
    expect(decoded).toBe('\\n');
    expect(decoded).toHaveLength(2);
    expect(decoded.includes('\n')).toBe(false);
  });

  it('does not double-unescape hex or unicode backslashes followed by escape letters', () => {
    expect(decodeEscapedString('\\\\x41')).toBe('\\x41');
    expect(decodeEscapedString('\\\\u0041')).toBe('\\u0041');
    expect(decodeEscapedString('\\x5cn')).toBe('\\n');
    expect(decodeEscapedString('\\u005cn')).toBe('\\n');
    expect(decodeEscapedString('\\u{5c}t')).toBe('\\t');
  });

  it('decodes standard escapes, hex bytes, BMP unicode, astral code points, and guards >0x10FFFF', () => {
    expect(decodeEscapedString('line1\\nline2\\r\\t\\v\\f\\b\\0\\"\\\'\\\\end')).toBe(
      'line1\nline2\r\t\v\f\b\0"\'\\end',
    );
    expect(decodeEscapedString('\\x48\\x69\\u0021\\u{1D306}')).toBe('Hi!\u{1D306}');
    expect(decodeEscapedString('\\u{FFFFFF}')).toBe('\\u{FFFFFF}');
  });
});
