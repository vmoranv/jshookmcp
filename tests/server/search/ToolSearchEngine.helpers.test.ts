import { describe, expect, it, vi } from 'vitest';

vi.mock('@src/constants', () => ({
  SEARCH_RESULT_SCORE_RATIO: 0.35,
  SEARCH_RESULT_MIN_COUNT: 3,
  SEARCH_RESULT_CLIFF_GAP: 0,
  SEARCH_RESULT_CLIFF_TAIL_RATIO: 1,
  SEARCH_AFFINITY_BASE_WEIGHT: 0.3,
  SEARCH_AFFINITY_BOOST_FACTOR: 0.5,
  SEARCH_AFFINITY_TOP_N: 2,
  SEARCH_DOMAIN_HUB_THRESHOLD: 2,
  SEARCH_DOMAIN_HUB_BOOST_MULTIPLIER: 1.08,
  SEARCH_RRF_BM25_BLEND: 0.39,
  SEARCH_RRF_RESCALE_FACTOR: 2100,
}));

import {
  applyGraphExpansionToScores,
  blendRrfIntoScores,
  buildAffinityGraph,
  findDelimitedIndex,
  rankByScores,
  enforceNonIncreasingScores,
  trimRankedResults,
} from '@server/search/ToolSearchEngine.helpers';

describe('search/ToolSearchEngine.helpers', () => {
  describe('buildAffinityGraph', () => {
    it('builds mutual edges only for prefix groups between 2 and 15 members', () => {
      const graph = buildAffinityGraph([
        { name: 'breakpoint_code', domain: 'debugger' },
        { name: 'breakpoint_event', domain: 'debugger' },
        { name: 'lonely', domain: 'browser' },
        ...Array.from({ length: 16 }, (_, index) => ({
          name: `huge_${index}`,
          domain: 'huge',
        })),
      ]);

      expect(graph.get(0)).toEqual([{ docIndex: 1, weight: 0.3 / Math.sqrt(2) }]);
      expect(graph.get(1)).toEqual([{ docIndex: 0, weight: 0.3 / Math.sqrt(2) }]);
      // Singleton group gets no edges
      expect(graph.has(2)).toBe(false);
      // Groups over 15 members are skipped entirely
      expect(graph.has(3)).toBe(false);
    });
  });

  describe('applyGraphExpansionToScores', () => {
    it('expands only already-relevant affinity neighbors', () => {
      const docs = [
        { name: 'breakpoint_code', domain: 'debugger' },
        { name: 'breakpoint_event', domain: 'debugger' },
        { name: 'page_navigate', domain: 'browser' },
      ];
      const graph = buildAffinityGraph(docs);
      const scores = new Float64Array([10, 1, 0]);

      applyGraphExpansionToScores({ scores, docs, affinityGraph: graph });

      expect(scores[1]).toBeGreaterThan(1);
      expect(scores[2]).toBe(0);
    });

    it('applies rank decay to affinity boosts of top results', () => {
      // Four distinct domains keep the domain-hub branch inert, isolating the
      // affinity-expansion arithmetic.
      const docs = [
        { name: 'breakpoint_code', domain: 'a' },
        { name: 'breakpoint_event', domain: 'b' },
        { name: 'page_navigate', domain: 'c' },
        { name: 'page_click', domain: 'd' },
      ];
      const graph = buildAffinityGraph(docs);
      const scores = new Float64Array([10, 1, 9, 1]);

      applyGraphExpansionToScores({ scores, docs, affinityGraph: graph });

      // Rank-0 neighbor boost: score * weight * (1/(1+0)) * boostFactor
      const boostRank0 = 10 * (0.3 / Math.sqrt(2)) * 1 * 0.5;
      // Rank-1 neighbor boost: score * weight * (1/(1+1)) * boostFactor
      const boostRank1 = 9 * (0.3 / Math.sqrt(2)) * 0.5 * 0.5;
      expect(scores[1]).toBeCloseTo(1 + boostRank0);
      expect(scores[3]).toBeCloseTo(1 + boostRank1);
    });

    it('applies domain hub expansion only when a domain reaches the threshold', () => {
      // Distinct name prefixes keep the affinity graph empty, isolating the
      // domain-hub branch.
      const docs = [
        { name: 'alpha_one', domain: 'debugger' },
        { name: 'beta_two', domain: 'debugger' },
        { name: 'gamma_three', domain: 'browser' },
        { name: 'delta_four', domain: 'browser' },
      ];
      const graph = buildAffinityGraph(docs);
      const scores = new Float64Array([3, 2, 1, 4]);

      applyGraphExpansionToScores({ scores, docs, affinityGraph: graph });

      expect(scores[0]).toBeCloseTo(3 * 1.08);
      expect(scores[1]).toBeCloseTo(2 * 1.08);
      expect(scores[2]).toBeCloseTo(1 * 1.08);
      expect(scores[3]).toBeCloseTo(4 * 1.08);
    });
  });

  describe('findDelimitedIndex', () => {
    const wordChar = /[a-z0-9_]/i;

    it('finds a needle only at word boundaries', () => {
      // Space-delimited occurrence at the start of the string matches
      expect(findDelimitedIndex('fetch events and fetcher', 'fetch', wordChar)).toBe(0);
      // Underscore is a word char for the identifier variant — not delimited
      expect(findDelimitedIndex('fetch_events and fetcher', 'fetch', wordChar)).toBe(-1);
      // "fetcher" contains "fetch" but the following char is a word char
      expect(findDelimitedIndex('a fetcher', 'fetch', wordChar)).toBe(-1);
    });

    it('finds later occurrences when the first is not delimited', () => {
      const haystack = 'fetcher fetch';
      expect(findDelimitedIndex(haystack, 'fetch', wordChar)).toBe(8);
    });

    it('returns -1 when no delimited occurrence exists', () => {
      expect(findDelimitedIndex('fetcher', 'fetch', wordChar)).toBe(-1);
      expect(findDelimitedIndex('', 'fetch', wordChar)).toBe(-1);
      expect(findDelimitedIndex('anything', '', wordChar)).toBe(-1);
    });
  });

  describe('rankByScores', () => {
    it('ranks only positive scores from highest to lowest', () => {
      const ranked = rankByScores(new Float64Array([0, 5, 3, 0, 7]));
      expect([...ranked.entries()]).toEqual([
        [4, 0],
        [1, 1],
        [2, 2],
      ]);
    });
  });

  describe('blendRrfIntoScores', () => {
    it('adds rescaled RRF scores into BM25 scores only for positive RRF entries', () => {
      const scores = new Float64Array([10, 5, 3]);
      const rrfScores = new Float64Array([0.02, 0, 0.01]);

      blendRrfIntoScores(scores, rrfScores);

      expect(scores[0]).toBeCloseTo(10 + 0.02 * 2100 * 0.39);
      expect(scores[1]).toBe(5);
      expect(scores[2]).toBeCloseTo(3 + 0.01 * 2100 * 0.39);
    });
  });

  describe('trimRankedResults', () => {
    const candidates = ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name }));
    const scores = new Map([
      ['a', 1],
      ['b', 0.8],
      ['c', 0.7],
      ['d', 0.2],
      ['e', 0.05],
    ]);
    const scoreOf = (candidate: { name: string }): number => scores.get(candidate.name) ?? 0;

    it('keeps the relevance head, then the minimum count', () => {
      expect(
        trimRankedResults(candidates, scoreOf, { ratio: 0.35, keepAtLeast: 3 }).map((c) => c.name),
      ).toEqual(['a', 'b', 'c']);

      expect(
        trimRankedResults(candidates, scoreOf, { ratio: 0.35, keepAtLeast: 4 }).map((c) => c.name),
      ).toEqual(['a', 'b', 'c', 'd']);
    });

    it('keeps a protected tool below the floor without reordering', () => {
      const result = trimRankedResults(candidates, scoreOf, {
        ratio: 0.35,
        keepAtLeast: 3,
        protectedNames: new Set(['e']),
      });
      expect(result.map((c) => c.name)).toEqual(['a', 'b', 'c', 'e']);
    });

    it('returns every result when trimming is disabled', () => {
      expect(
        trimRankedResults(candidates, scoreOf, { ratio: 0, keepAtLeast: 3 }).map((c) => c.name),
      ).toEqual(['a', 'b', 'c', 'd', 'e']);
    });

    it('cuts at a steep weak-tail gap and keeps protected hits', () => {
      const cliffScores = new Map([
        ['a', 1],
        ['b', 0.9],
        ['c', 0.8],
        ['d', 0.2],
        ['e', 0.1],
      ]);
      const cliffScoreOf = (candidate: { name: string }): number =>
        cliffScores.get(candidate.name) ?? 0;

      expect(
        trimRankedResults(candidates, cliffScoreOf, {
          ratio: 0.2,
          keepAtLeast: 3,
          cliffGap: 0.3,
          cliffTailRatio: 0.4,
        }).map((c) => c.name),
      ).toEqual(['a', 'b', 'c']);

      expect(
        trimRankedResults(candidates, cliffScoreOf, {
          ratio: 0.2,
          keepAtLeast: 3,
          cliffGap: 0.3,
          cliffTailRatio: 0.4,
          protectedNames: new Set(['e']),
        }).map((c) => c.name),
      ).toEqual(['a', 'b', 'c', 'e']);
    });

    it('does not cut a strong cluster or below the minimum count', () => {
      const strongScores = new Map([
        ['a', 1],
        ['b', 0.9],
        ['c', 0.8],
        ['d', 0.5],
        ['e', 0.4],
      ]);
      const strongScoreOf = (candidate: { name: string }): number =>
        strongScores.get(candidate.name) ?? 0;
      expect(
        trimRankedResults(candidates, strongScoreOf, {
          ratio: 0.2,
          keepAtLeast: 3,
          cliffGap: 0.3,
          cliffTailRatio: 0.4,
        }).map((c) => c.name),
      ).toEqual(['a', 'b', 'c', 'd', 'e']);

      const headDrop = ['a', 'b', 'c', 'd'].map((name) => ({ name }));
      const headScores = new Map([
        ['a', 1],
        ['b', 0.1],
        ['c', 0.09],
        ['d', 0.08],
      ]);
      expect(
        trimRankedResults(headDrop, (c) => headScores.get(c.name) ?? 0, {
          ratio: 0.2,
          keepAtLeast: 3,
          cliffGap: 0.3,
          cliffTailRatio: 0.4,
        }).map((c) => c.name),
      ).toEqual(['a', 'b', 'c']);
    });

    it('clamps the minimum to the available results', () => {
      expect(
        trimRankedResults(candidates.slice(0, 1), scoreOf, { ratio: 0.35, keepAtLeast: 3 }),
      ).toEqual([{ name: 'a' }]);
      expect(trimRankedResults([], scoreOf, { ratio: 0.35, keepAtLeast: 3 })).toEqual([]);
    });
  });

  describe('enforceNonIncreasingScores', () => {
    it('caps a later higher score without mutating the input', () => {
      const ordered = [
        { name: 'a', score: 1 },
        { name: 'b', score: 0.5 },
        { name: 'c', score: 0.7 },
        { name: 'd', score: 0.2 },
      ];

      expect(enforceNonIncreasingScores(ordered).map((item) => item.score)).toEqual([
        1, 0.5, 0.5, 0.2,
      ]);
      expect(ordered[2]!.score).toBe(0.7);
    });
  });
});
