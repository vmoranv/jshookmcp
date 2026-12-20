import { describe, expect, it } from 'vitest';
import { appendVarint } from '@modules/trace/PerfettoEncoder';

describe('PerfettoEncoder.appendVarint non-finite guard', () => {
  it('throws RangeError immediately on NaN, Infinity, and -Infinity instead of looping forever', () => {
    expect(() => appendVarint([], Number.NaN)).toThrow(RangeError);
    expect(() => appendVarint([], Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => appendVarint([], Number.NEGATIVE_INFINITY)).toThrow(RangeError);
  });

  it('encodes finite integers and clamps negative finite inputs to zero', () => {
    const zeroBuf: number[] = [];
    appendVarint(zeroBuf, -5);
    expect(zeroBuf).toEqual([0]);

    const multiBuf: number[] = [];
    appendVarint(multiBuf, 300);
    expect(multiBuf).toEqual([0xac, 0x02]);
  });
});
