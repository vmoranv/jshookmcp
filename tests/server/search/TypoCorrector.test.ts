import { describe, expect, it } from 'vitest';

import {
  boundedEditDistance,
  chooseCorrection,
  correctionBudget,
} from '../../../src/server/search/TypoCorrector';

describe('search/TypoCorrector', () => {
  it('charges one edit for an adjacent transposition', () => {
    // The dominant typo shape: two neighbouring keys swapped. Plain Levenshtein
    // would charge 2 and force a wider budget that admits real words.
    expect(boundedEditDistance('naviagte', 'navigate', 2)).toBe(1);
    // Two substitutions stay within the length-8 budget, which is why the
    // catalog lookup still finds `navigate` for `nagivate`.
    expect(boundedEditDistance('nagivate', 'navigate', 2)).toBe(2);
    expect(boundedEditDistance('nagivate', 'navigate', 1)).toBe(2);
  });

  it('returns max + 1 once the distance exceeds the cap', () => {
    expect(boundedEditDistance('screenshot', 'navigate', 2)).toBe(3);
    expect(boundedEditDistance('ab', 'abcdef', 2)).toBe(3);
  });

  it('keeps the budget tight enough to avoid short-word collisions', () => {
    expect(correctionBudget(3)).toBe(0);
    expect(correctionBudget(4)).toBe(1);
    expect(correctionBudget(5)).toBe(1);
    expect(correctionBudget(8)).toBe(2);
  });

  it('prefers the closest candidate', () => {
    const candidates = [
      { token: 'navigate', df: 3 },
      { token: 'navigated', df: 40 },
      { token: 'negative', df: 90 },
    ];
    // `navigate` is one edit away; two-edit candidates cannot win on frequency.
    expect(chooseCorrection('nagivate', candidates, 2)).toBe('navigate');
  });

  it('breaks a distance tie toward the more common word, then alphabetically', () => {
    // Both one edit from `catt`; the frequency prior decides.
    expect(
      chooseCorrection(
        'catt',
        [
          { token: 'cutt', df: 2 },
          { token: 'cat', df: 9 },
        ],
        2,
      ),
    ).toBe('cat');
    // Equal distance and equal frequency: enumeration order must not leak.
    expect(
      chooseCorrection(
        'catt',
        [
          { token: 'cast', df: 5 },
          { token: 'cart', df: 5 },
        ],
        2,
      ),
    ).toBe('cart');
    expect(
      chooseCorrection(
        'catt',
        [
          { token: 'cart', df: 5 },
          { token: 'cast', df: 5 },
        ],
        2,
      ),
    ).toBe('cart');
  });

  it('refuses a correction outside the budget or onto itself', () => {
    expect(chooseCorrection('nagivate', [{ token: 'screenshot', df: 2 }], 2)).toBeNull();
    expect(chooseCorrection('navigate', [{ token: 'navigate', df: 9 }], 2)).toBeNull();
    expect(chooseCorrection('nagivate', [], 2)).toBeNull();
  });
});
