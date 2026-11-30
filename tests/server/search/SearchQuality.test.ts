import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tool } from '@modelcontextprotocol/server';
import {
  buildSearchQualityFixture,
  resolveSearchQualityToolDomain,
} from './fixtures/search-quality.fixture';

const state = vi.hoisted(() => ({
  allTools: [] as Tool[],
  getToolDomain: vi.fn((name: string) => {
    return resolveSearchQualityToolDomain(name);
  }),
}));

vi.mock('@server/ToolCatalog', () => ({
  get allTools() {
    return state.allTools;
  },
  getToolDomain: state.getToolDomain,
}));

vi.mock('@src/constants', () => ({
  SEARCH_RESULT_SCORE_RATIO: 0.35,
  SEARCH_RESULT_MIN_COUNT: 3,
  SEARCH_RESULT_CLIFF_GAP: 0,
  SEARCH_RESULT_CLIFF_TAIL_RATIO: 1,
  SEARCH_AFFINITY_BOOST_FACTOR: 0.15,
  SEARCH_AFFINITY_TOP_N: 5,
  SEARCH_DOMAIN_HUB_THRESHOLD: 3,
  SEARCH_QUERY_CACHE_CAPACITY: 500,
  SEARCH_RRF_K: 60,
  SEARCH_RRF_RESCALE_FACTOR: 1000,
  SEARCH_RRF_BM25_BLEND: 0.5,
  SEARCH_SYNONYM_EXPANSION_LIMIT: 3,
  SEARCH_NAME_TOKEN_WEIGHT: 3,
  SEARCH_DOMAIN_TOKEN_WEIGHT: 2,
  SEARCH_DESC_TOKEN_WEIGHT: 1,
  SEARCH_SCENE_KEYWORD_WEIGHT: 0.8,
  SEARCH_PARAM_TOKEN_WEIGHT: 1.5,
  SEARCH_BM25_K1: 1.5,
  SEARCH_BM25_B: 0.75,
  SEARCH_CACHE_VECTOR_WEIGHT_TOLERANCE: 0.05,
  SEARCH_TIER_PENALTY: 0.7,
  SEARCH_RECENCY_WINDOW_MS: 0,
  SEARCH_RECENCY_MAX_BOOST: 0,
  SEARCH_EXACT_NAME_MATCH_MULTIPLIER: 2.5,
  SEARCH_DOMAIN_HUB_BOOST_MULTIPLIER: 1.08,
  SEARCH_AFFINITY_BASE_WEIGHT: 0.3,
  SEARCH_COVERAGE_PRECISION_FACTOR: 0.5,
  SEARCH_DOMAIN_MENTION_MULTIPLIER: 1.35,
  SEARCH_PREFIX_MATCH_MULTIPLIER: 0.5,
  SEARCH_TYPO_CORRECTION_WEIGHT: 0.7,
  SEARCH_RECENCY_TRACKER_MAX: 200,
  SEARCH_MIN_CONTENT_TOKENS: 0,
  SEARCH_SELF_RAG_ENABLED: false,
}));

function topNames(results: { name: string }[], k: number): string[] {
  return results.slice(0, k).map((r) => r.name);
}

describe('search/SearchQuality', () => {
  beforeEach(() => {
    vi.resetModules();
    state.getToolDomain.mockClear();
    const fixture = buildSearchQualityFixture();
    state.allTools = [...fixture.tools];
  });

  // Auto-generate tests from fixture cases
  const fixture = buildSearchQualityFixture();
  // Empty on purpose: every case is expected to pass. Cases that leave this set
  // when they start passing must be deleted from it (evidence-fuzzy left on a
  // judgment correction, tls-probe-endpoint on its intent rule, browser-viewport
  // when the fixture regained the tool's documented mobile-emulation facet).
  const KNOWN_SEMANTIC_GAPS = new Set<string>();

  for (const testCase of fixture.cases) {
    if (KNOWN_SEMANTIC_GAPS.has(testCase.id)) {
      it.skip(testCase.title + ' (known semantic gap)', () => {});
      continue;
    }
    it(testCase.title, async () => {
      const { ToolSearchEngine } = await import('@server/search/ToolSearchEngineImpl');
      const engine = new ToolSearchEngine();
      const results = await engine.search(testCase.query, testCase.topK);
      const relevantTools = testCase.expectations.filter((e) => e.gain >= 2).map((e) => e.tool);

      if (testCase.tags.includes('exact')) {
        // Exact match: must be top-1
        expect(results[0]!.name).toBe(testCase.idealTool);
      } else if (testCase.tags.includes('fuzzy')) {
        // Fuzzy: allow top-5
        expect(topNames(results, 5)).toContain(testCase.idealTool ?? relevantTools[0]);
      } else if (relevantTools.length > 1) {
        // Multi-answer case: at least one acceptable tool must rank. When the
        // fixture also names a gold answer, that answer itself must rank too —
        // a second gain>=2 expectation must never be able to turn the ideal
        // check off (it did: four cases silently stopped asserting `idealTool`).
        const topK = testCase.topK;
        const topN = topK <= 5 ? 5 : 10;
        const top = topNames(results, topN);
        if (testCase.idealTool) expect(top).toContain(testCase.idealTool);
        const hasRelevant = relevantTools.some((t) => top.includes(t));
        expect(hasRelevant).toBe(true);
      } else {
        // Single-relevant: must be in top-3
        expect(topNames(results, 3)).toContain(testCase.idealTool ?? relevantTools[0]);
      }
    });
  }

  it('matches the accepted Phase 2 failAt3 set', async () => {
    const { ToolSearchEngine } = await import('@server/search/ToolSearchEngineImpl');
    const engine = new ToolSearchEngine();
    const failures: string[] = [];
    for (const testCase of fixture.cases) {
      const results = await engine.search(testCase.query, testCase.topK);
      const relevant = new Set(
        testCase.expectations
          .filter((expectation) => expectation.gain >= 2)
          .map((expectation) => expectation.tool),
      );
      const hit = results.slice(0, 3).some((result) => relevant.has(result.name));
      if (!hit) failures.push(testCase.id);
    }
    expect(failures.toSorted()).toEqual([...KNOWN_SEMANTIC_GAPS].toSorted());
  });

  it('returns fewer than top_k when the tail falls below the relevance floor', async () => {
    const { ToolSearchEngine } = await import('@server/search/ToolSearchEngineImpl');
    const engine = new ToolSearchEngine();
    const results = await engine.search('navigate to URL', 10);
    expect(results.length).toBeGreaterThanOrEqual(3);
    expect(results.length).toBeLessThan(10);
  });

  it('returns blended scores in [0,1] while retaining the retrieval score internally', async () => {
    const { ToolSearchEngine } = await import('@server/search/ToolSearchEngineImpl');
    const engine = new ToolSearchEngine();
    const expectNonIncreasing = (items: ReadonlyArray<{ score: number }>): void => {
      for (let i = 1; i < items.length; i++) {
        expect(items[i]!.score).toBeLessThanOrEqual(items[i - 1]!.score);
      }
    };

    const results = await engine.search('navigate to URL', 10);

    expect(results.length).toBeGreaterThan(0);
    for (const result of results) {
      expect(result.score).toBeGreaterThanOrEqual(0);
      expect(result.score).toBeLessThanOrEqual(1);
      expect(result.retrievalScore).toBeGreaterThan(0);
    }
    expectNonIncreasing(results);

    const broad = await engine.search('run command', 10);
    expectNonIncreasing(broad);

    const quick = await engine.search('page_navigate', 10);
    expect(quick[0]?.score).toBe(1);
    for (const result of quick) {
      expect(result.score).toBeGreaterThanOrEqual(0);
      expect(result.score).toBeLessThanOrEqual(1);
    }
    expectNonIncreasing(quick);
  });
});
