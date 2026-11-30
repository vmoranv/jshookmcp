import { describe, expect, it } from 'vitest';

import {
  FROZEN_RATIO_DEFAULT,
  FROZEN_SPLIT_SALT,
  caseHashBucket,
  describeFrozenSplit,
  isFrozenCase,
  splitTuneFrozen,
} from '../../../scripts/search-tune/frozen-split';
import type { SearchEvalCase } from '../../server/search/fixtures/search-quality.fixture';

function makeCase(id: string): SearchEvalCase {
  return {
    id,
    title: id,
    query: id,
    topK: 10,
    expectations: [{ tool: `tool_${id}`, gain: 3 }],
    tags: [],
  };
}

function ids(count: number): SearchEvalCase[] {
  return Array.from({ length: count }, (_, index) =>
    makeCase(`case-${String(index).padStart(3, '0')}`),
  );
}

describe('splitTuneFrozen', () => {
  it('partitions every case exactly once', () => {
    const cases = ids(120);
    const split = splitTuneFrozen(cases);

    expect(split.tune.length + split.frozen.length).toBe(cases.length);
    const seen = new Set([...split.tune, ...split.frozen].map((testCase) => testCase.id));
    expect(seen.size).toBe(cases.length);
    expect(split.frozenIds).toEqual(split.frozen.map((testCase) => testCase.id));
  });

  it('is deterministic for the same input and independent of input order', () => {
    const cases = ids(60);
    const first = splitTuneFrozen(cases);
    const second = splitTuneFrozen([...cases].toReversed());

    expect(second.frozenIds.toSorted()).toEqual(first.frozenIds.toSorted());
    expect(splitTuneFrozen(cases).frozenIds).toEqual(first.frozenIds);
  });

  it('keeps the existing split when cases are appended', () => {
    // The governance property: a frozen case must stay frozen forever, so an
    // added case may never displace one that already sits in the gate.
    const base = ids(40);
    const extended = [...base, ...ids(80).slice(40)];

    const before = new Set(splitTuneFrozen(base).frozenIds);
    const after = splitTuneFrozen(extended);
    const afterFrozen = new Set(after.frozenIds);

    for (const id of before) expect(afterFrozen.has(id)).toBe(true);
    expect(after.frozen.length).toBeGreaterThan(before.size);
  });

  it('tracks the requested ratio within hash noise', () => {
    const cases = ids(300);
    const split = splitTuneFrozen(cases, { frozenRatio: 0.25 });

    expect(split.frozenRatio).toBe(0.25);
    // Hashing is sampling: the count follows Binomial(n, ratio). A 4σ band
    // (≈0.006% tail) is tight enough to catch a broken threshold and loose
    // enough that the test cannot flake on a different case set.
    const sigma = Math.sqrt(cases.length * 0.25 * 0.75);
    expect(Math.abs(split.frozen.length - 0.25 * cases.length)).toBeLessThanOrEqual(4 * sigma);
  });

  it('never leaves a slice empty when there are at least two cases', () => {
    for (let size = 2; size <= 12; size += 1) {
      const split = splitTuneFrozen(ids(size), { frozenRatio: 0.1 });
      expect(split.frozen.length).toBeGreaterThan(0);
      expect(split.tune.length).toBeGreaterThan(0);
    }
    // Degenerate inputs cannot be split; everything stays tunable.
    const single = splitTuneFrozen([makeCase('only')]);
    expect(single.frozen).toEqual([]);
    expect(single.tune).toHaveLength(1);
  });

  it('honours the documented defaults and clamps absurd ratios', () => {
    const split = splitTuneFrozen(ids(20));
    expect(split.salt).toBe(FROZEN_SPLIT_SALT);
    expect(split.frozenRatio).toBe(FROZEN_RATIO_DEFAULT);

    expect(splitTuneFrozen(ids(20), { frozenRatio: 5 }).frozenRatio).toBe(0.9);
    expect(splitTuneFrozen(ids(20), { frozenRatio: -1 }).frozenRatio).toBe(0.1);
    expect(splitTuneFrozen(ids(20), { frozenRatio: Number.NaN }).frozenRatio).toBe(
      FROZEN_RATIO_DEFAULT,
    );
  });

  it('changing the salt moves cases, so a rehash is explicit', () => {
    const cases = ids(80);
    const a = new Set(splitTuneFrozen(cases, { salt: 'v1' }).frozenIds);
    const b = new Set(splitTuneFrozen(cases, { salt: 'v2' }).frozenIds);
    const shared = [...a].filter((id) => b.has(id));
    expect(shared.length).toBeLessThan(a.size);
  });
});

describe('isFrozenCase / caseHashBucket', () => {
  it('agrees with the split for every case', () => {
    const cases = ids(50);
    const frozen = new Set(splitTuneFrozen(cases).frozenIds);
    for (const testCase of cases) {
      expect(isFrozenCase(testCase.id)).toBe(frozen.has(testCase.id));
    }
  });

  it('produces a bucket in [0, 1)', () => {
    for (const testCase of ids(100)) {
      const bucket = caseHashBucket(testCase.id);
      expect(bucket).toBeGreaterThanOrEqual(0);
      expect(bucket).toBeLessThan(1);
    }
  });

  it('is roughly uniform across the fixture-scale input', () => {
    const buckets = ids(400).map((testCase) => caseHashBucket(testCase.id));
    const mean = buckets.reduce((sum, value) => sum + value, 0) / buckets.length;
    expect(Math.abs(mean - 0.5)).toBeLessThan(0.06);
  });
});

describe('describeFrozenSplit', () => {
  it('reports shapes and ids, never case content', () => {
    const split = splitTuneFrozen(ids(30));
    const provenance = describeFrozenSplit(split);

    expect(provenance.tune).toBe(split.tune.length);
    expect(provenance.frozen).toBe(split.frozen.length);
    expect(provenance.salt).toBe(FROZEN_SPLIT_SALT);
    expect(provenance.frozenIds).toEqual(split.frozenIds);
    expect(Object.keys(provenance).toSorted()).toEqual([
      'frozen',
      'frozenIds',
      'frozenRatio',
      'salt',
      'tune',
    ]);
  });
});
