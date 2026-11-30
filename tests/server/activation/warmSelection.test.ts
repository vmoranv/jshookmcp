import { describe, expect, it } from 'vitest';
import { selectRankedWarmTargets } from '@server/activation/warmSelection';

const candidates = [
  { name: 'a', score: 10, isActive: false },
  { name: 'b', score: 3.5, isActive: false },
  { name: 'c', score: 3, isActive: false },
];

describe('selectRankedWarmTargets', () => {
  it('keeps candidates at or above the relative score floor', () => {
    expect(selectRankedWarmTargets(candidates, { scoreRatio: 0.35, limit: 12 })).toEqual([
      'a',
      'b',
    ]);
  });

  it('keeps every positive candidate when the ratio is zero', () => {
    expect(selectRankedWarmTargets(candidates, { scoreRatio: 0, limit: 12 })).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('skips already-active candidates without spending the cap', () => {
    const withActive = [
      { name: 'a', score: 10, isActive: true },
      { name: 'b', score: 9, isActive: false },
      { name: 'c', score: 8, isActive: false },
    ];
    expect(selectRankedWarmTargets(withActive, { scoreRatio: 0, limit: 1 })).toEqual(['b']);
  });

  it('stops at the limit in rank order', () => {
    expect(selectRankedWarmTargets(candidates, { scoreRatio: 0, limit: 2 })).toEqual(['a', 'b']);
  });

  it('returns nothing for an empty list, a zero top score, or a zero limit', () => {
    expect(selectRankedWarmTargets([], { scoreRatio: 0, limit: 12 })).toEqual([]);
    expect(
      selectRankedWarmTargets([{ name: 'a', score: 0, isActive: false }], {
        scoreRatio: 0,
        limit: 12,
      }),
    ).toEqual([]);
    expect(selectRankedWarmTargets(candidates, { scoreRatio: 0, limit: 0 })).toEqual([]);
  });
});
