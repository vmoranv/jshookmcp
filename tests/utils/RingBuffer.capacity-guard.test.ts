import { describe, expect, it } from 'vitest';
import { RingBuffer } from '@utils/RingBuffer';

describe('RingBuffer capacity validation & lazy initial backing allocation', () => {
  it('throws RangeError for zero, negative, fractional, or NaN capacities', () => {
    expect(() => new RingBuffer<number>(0)).toThrow(RangeError);
    expect(() => new RingBuffer<number>(-5)).toThrow(RangeError);
    expect(() => new RingBuffer<number>(2.5)).toThrow(RangeError);
    expect(() => new RingBuffer<number>(Number.NaN)).toThrow(RangeError);
  });

  it('grows lazily from initial chunk up to large capacity while preserving FIFO eviction', () => {
    const rb = new RingBuffer<number>(1_000_000);
    const initialBuf = Reflect.get(rb, 'buf') as unknown[];
    expect(initialBuf.length).toBe(64);

    for (let i = 0; i < 200; i += 1) {
      rb.push(i);
    }
    expect(rb.length).toBe(200);
    expect(rb.shift()).toBe(0);
    expect(rb.peek()).toBe(1);
  });
});
