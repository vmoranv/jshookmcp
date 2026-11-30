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
  SEARCH_TIER_PENALTY_SEARCH: 0.4,
  SEARCH_TIER_PENALTY_WORKFLOW: 0.7,
  SEARCH_TIER_PENALTY_FULL: 1.0,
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

describe('search/SearchProfileTier', () => {
  beforeEach(() => {
    vi.resetModules();
    state.getToolDomain.mockClear();
    const fixture = buildSearchQualityFixture();
    state.allTools = [...fixture.tools];
  });

  it('search tier: explicit tool name escapes penalty', async () => {
    const { ToolSearchEngine } = await import('@server/search/ToolSearchEngineImpl');
    const engine = new ToolSearchEngine();
    const visibleDomains = new Set(['browser']);
    const results = await engine.search(
      'call tls_keylog_enable',
      10,
      undefined,
      visibleDomains,
      'search',
    );
    // Explicit name mention should promote despite off-tier penalty
    expect(topNames(results, 3)).toContain('tls_keylog_enable');
  });

  it('search tier: browser query ranks in-tier tools higher', async () => {
    const { ToolSearchEngine } = await import('@server/search/ToolSearchEngineImpl');
    const engine = new ToolSearchEngine();
    const visibleDomains = new Set(['browser']);
    const results = await engine.search(
      'navigate to URL and click',
      10,
      undefined,
      visibleDomains,
      'search',
    );
    const top3 = topNames(results, 3);
    expect(top3).toContain('page_navigate');
    expect(top3).toContain('page_click');
  });

  it('workflow tier: in-tier network tools rank high', async () => {
    const { ToolSearchEngine } = await import('@server/search/ToolSearchEngineImpl');
    const engine = new ToolSearchEngine();
    const visibleDomains = new Set(['browser', 'network', 'debugger']);
    const results = await engine.search(
      'capture network requests',
      10,
      undefined,
      visibleDomains,
      'workflow',
    );
    expect(topNames(results, 5)).toContain('network_enable');
  });

  it('full tier: no penalty applied', async () => {
    const { ToolSearchEngine } = await import('@server/search/ToolSearchEngineImpl');
    const engine = new ToolSearchEngine();
    const allDomains = new Set([
      'browser',
      'network',
      'debugger',
      'analysis',
      'instrumentation',
      'memory',
    ]);
    const results = await engine.search(
      'V8 heap snapshot capture',
      10,
      undefined,
      allDomains,
      'full',
    );
    expect(topNames(results, 10)).toContain('v8_heap_snapshot_capture');
  });
});
