import { describe, expect, it } from 'vitest';

import { splitEvolveHoldoutByHash } from '../../../scripts/search-tune/holdout';
import type {
  SearchCaseTag,
  SearchEvalCase,
} from '../../server/search/fixtures/search-quality.fixture';

function makeCase(id: string, tags: readonly SearchCaseTag[] = []): SearchEvalCase {
  return {
    id,
    title: id,
    query: id,
    topK: 10,
    expectations: [{ tool: `tool_${id}`, gain: 3 }],
    tags,
  };
}

function ids(count: number): SearchEvalCase[] {
  return Array.from({ length: count }, (_, index) =>
    makeCase(`rt-${String(index).padStart(4, '0')}`),
  );
}

describe('splitEvolveHoldoutByHash', () => {
  it('partitions every case exactly once and sorts both slices', () => {
    const cases = ids(120);
    const split = splitEvolveHoldoutByHash(cases);

    expect(split.evolve.length + split.holdout.length).toBe(cases.length);
    const all = [...split.evolve, ...split.holdout].map((testCase) => testCase.id).toSorted();
    expect(all).toEqual(cases.map((testCase) => testCase.id).toSorted());
    expect(split.evolve.map((testCase) => testCase.id)).toEqual(
      split.evolve.map((testCase) => testCase.id).toSorted(),
    );
  });

  it('keeps the boundary fixed when replay traffic grows', () => {
    // Realtime cases are appended continuously. A positional split would move
    // them between runs; a hashed id must not.
    const base = ids(40);
    const extended = [...base, ...ids(120).slice(40)];

    const holdoutBefore = new Set(splitEvolveHoldoutByHash(base).holdout.map((c) => c.id));
    const holdoutAfter = new Set(splitEvolveHoldoutByHash(extended).holdout.map((c) => c.id));
    for (const id of holdoutBefore) expect(holdoutAfter.has(id)).toBe(true);
    expect(holdoutAfter.size).toBeGreaterThan(holdoutBefore.size);
  });

  it('ignores tags: untagged realtime cases still split', () => {
    const cases = ids(60);
    const split = splitEvolveHoldoutByHash(cases);
    expect(split.holdout.length).toBeGreaterThan(0);
    expect(split.evolve.length).toBeGreaterThan(0);

    const tagged = cases.map((testCase) => makeCase(testCase.id, ['realtime']));
    expect(splitEvolveHoldoutByHash(tagged).holdout.map((c) => c.id)).toEqual(
      split.holdout.map((c) => c.id),
    );
  });

  it('never empties a slice for two or more cases', () => {
    for (let size = 2; size <= 10; size += 1) {
      const split = splitEvolveHoldoutByHash(ids(size), { holdoutRatio: 0.1 });
      expect(split.evolve.length).toBeGreaterThan(0);
      expect(split.holdout.length).toBeGreaterThan(0);
    }
    // A single recorded query cannot be split; it stays in evolve so the run
    // fails on the caller's explicit check rather than silently scoring nothing.
    const single = splitEvolveHoldoutByHash([makeCase('rt-0000')]);
    expect(single.holdout).toEqual([]);
    expect(single.evolve).toHaveLength(1);
  });

  it('honours a custom ratio and salt', () => {
    const cases = ids(80);
    expect(splitEvolveHoldoutByHash(cases, { holdoutRatio: 0.4 }).holdoutRatio).toBe(0.4);
    expect(splitEvolveHoldoutByHash(cases, { holdoutRatio: 5 }).holdoutRatio).toBe(0.9);

    const a = new Set(splitEvolveHoldoutByHash(cases, { salt: 'v1' }).holdout.map((c) => c.id));
    const b = new Set(splitEvolveHoldoutByHash(cases, { salt: 'v2' }).holdout.map((c) => c.id));
    expect([...a].filter((id) => b.has(id)).length).toBeLessThan(a.size);
  });
});
