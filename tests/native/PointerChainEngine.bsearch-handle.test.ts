import { describe, expect, it, vi } from 'vitest';
import { PointerChainEngine, binarySearchLevelMatch } from '@native/PointerChainEngine';
import type { PointerChain } from '@native/PointerChainEngine.types';

describe('PointerChainEngine binary-search range lookup and batch handle reuse', () => {
  it('finds the closest level match within [pointsTo - maxOff, pointsTo + maxOff]', () => {
    const sorted = [
      { pointerAddress: 0x1000n, pointsTo: 0x2000n, offset: 0 },
      { pointerAddress: 0x1040n, pointsTo: 0x2000n, offset: 0 },
      { pointerAddress: 0x1048n, pointsTo: 0x2000n, offset: 0 },
      { pointerAddress: 0x2000n, pointsTo: 0x3000n, offset: 0 },
    ];

    const closest = binarySearchLevelMatch(sorted, 0x1046n, 0x20n);
    expect(closest?.pointerAddress).toBe(0x1048n);

    const none = binarySearchLevelMatch(sorted, 0x1500n, 0x10n);
    expect(none).toBeUndefined();
  });

  it('reuses a single openProcess handle across all chains in validateChains()', async () => {
    const openProcess = vi.fn(() => 0x99n);
    const closeProcess = vi.fn();
    const readMemory = vi.fn(async () => {
      const buf = Buffer.alloc(8);
      buf.writeBigUInt64LE(0x5000n, 0);
      return { data: buf };
    });
    const provider = {
      openProcess,
      closeProcess,
      readMemory,
    };

    const engine = new PointerChainEngine();
    Reflect.set(engine, 'providerCache', provider);
    const makeChain = (id: string): PointerChain => ({
      id,
      baseAddress: '0x1000',
      targetAddress: '0x5000',
      depth: 1,
      isStatic: true,
      lastValidated: 0,
      isValid: false,
      links: [{ address: '0x1000', offset: 0 }],
    });

    const results = await engine.validateChains(1234, [
      makeChain('c1'),
      makeChain('c2'),
      makeChain('c3'),
    ]);
    expect(results).toHaveLength(3);
    expect(results.every((r) => r.isValid)).toBe(true);
    expect(openProcess).toHaveBeenCalledTimes(1);
    expect(closeProcess).toHaveBeenCalledTimes(1);
  });

  it('bounds comparisons in dense ranges and prefers the lower neighbor on a tie', () => {
    let reads = 0;
    const level = Array.from({ length: 4096 }, (_, i) => ({
      get pointerAddress() {
        reads++;
        return BigInt(2 * i);
      },
      pointsTo: 0n,
      offset: 0,
    }));
    expect(binarySearchLevelMatch(level, 4095n, 8192n)).toBe(level.at(2047));
    expect(reads).toBeLessThan(32);
    expect(binarySearchLevelMatch(level, 0n, 0n)).toBe(level.at(0));
    expect(binarySearchLevelMatch(level, 8191n, 1n)).toBe(level.at(-1));
    expect(binarySearchLevelMatch(level, 8191n, 0n)).toBeUndefined();
  });
});
