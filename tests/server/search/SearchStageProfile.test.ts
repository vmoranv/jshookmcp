/**
 * `search.query` must carry a per-stage latency breakdown.
 *
 * WHY: the span used to report only the total, which cannot answer "which stage
 * is slow" — the question the whole observability gap came down to. The stages
 * are attributes on the existing span rather than child spans, because the
 * ingress caps an install at 8,000 span+metric rows/day and a per-stage fan-out
 * would multiply the row count.
 *
 * The load-bearing assertion is `unaccounted_ms`: a stage that silently stops
 * being measured shows up there instead of vanishing, so this suite fails only
 * if the breakdown itself disappears.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tool } from '@modelcontextprotocol/server';

const state = vi.hoisted(() => ({
  allTools: [] as Tool[],
  getToolDomain: vi.fn((name: string) => {
    if (name.startsWith('page_')) return 'browser';
    if (name.startsWith('network_')) return 'network';
    if (name.startsWith('debug_')) return 'debugger';
    return null;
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
  SEARCH_AFFINITY_BOOST_FACTOR: 0.2,
  SEARCH_AFFINITY_TOP_N: 3,
  SEARCH_DOMAIN_HUB_THRESHOLD: 2,
  SEARCH_QUERY_CACHE_CAPACITY: 8,
  SEARCH_RRF_K: 60,
  SEARCH_RRF_RESCALE_FACTOR: 1000,
  SEARCH_RRF_BM25_BLEND: 0.5,
  SEARCH_SYNONYM_EXPANSION_LIMIT: 3,
  SEARCH_NAME_TOKEN_WEIGHT: 3,
  SEARCH_DOMAIN_TOKEN_WEIGHT: 2,
  SEARCH_DESC_TOKEN_WEIGHT: 1,
  SEARCH_PARAM_TOKEN_WEIGHT: 1.5,
  SEARCH_SCENE_KEYWORD_WEIGHT: 0.8,
  SEARCH_BM25_K1: 1.5,
  SEARCH_BM25_B: 0.75,
  SEARCH_CACHE_VECTOR_WEIGHT_TOLERANCE: 0.05,
  SEARCH_TIER_PENALTY: 1,
  SEARCH_TIER_PENALTY_SEARCH: 1,
  SEARCH_TIER_PENALTY_WORKFLOW: 1,
  SEARCH_TIER_PENALTY_FULL: 1,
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
  SEARCH_SELF_RAG_ENABLED: true,
}));

function makeTool(name: string, description: string): Tool {
  return { name, description, inputSchema: { type: 'object', properties: {} } };
}

const FULL_PATH_STAGES = [
  'tokenize',
  'filters',
  'cache_lookup',
  'intent',
  'synonyms',
  'bm25',
  'fusion',
  'boosts',
  'expansion',
  'workflow_boost',
  'project',
  'confidence_floor',
  'cache_write',
];

describe('search/stage-profile', () => {
  beforeEach(() => {
    vi.resetModules();
    state.getToolDomain.mockClear();
    state.allTools = [
      makeTool('page_navigate', 'Navigate a page to a URL'),
      makeTool('page_click', 'Click an element on the page'),
      makeTool('network_enable', 'Enable network request capture'),
      makeTool('debug_pause', 'Pause execution in the debugger'),
    ];
  });

  afterEach(async () => {
    const { resetGlobalInstrumentation } =
      await import('@server/observability/InstrumentationContract');
    resetGlobalInstrumentation();
  });

  it('reports every full-path stage plus the unaccounted remainder', async () => {
    const { setGlobalInstrumentation, SpanNames } =
      await import('@server/observability/InstrumentationContract');
    const { RecordingInstrumentation } = await import('@tests/shared/recording-instrumentation');
    const instrumentation = new RecordingInstrumentation();
    setGlobalInstrumentation(instrumentation);

    const { ToolSearchEngine } = await import('@server/search/ToolSearchEngineImpl');
    const engine = new ToolSearchEngine();
    const results = await engine.search('navigate a page to a url', 5);
    expect(results.length).toBeGreaterThan(0);

    const spans = instrumentation.spansNamed(SpanNames.searchQuery);
    expect(spans).toHaveLength(1);
    const endAttrs = spans[0]!.endAttrs ?? {};

    for (const stage of FULL_PATH_STAGES) {
      const value = endAttrs[`search.stage.${stage}_ms`];
      expect(typeof value, `missing search.stage.${stage}_ms`).toBe('number');
      expect(value as number).toBeGreaterThanOrEqual(0);
    }

    const unaccounted = endAttrs['search.stage.unaccounted_ms'];
    expect(typeof unaccounted).toBe('number');
    expect(unaccounted as number).toBeGreaterThanOrEqual(0);

    // The ranked list is what makes adoption ranks recoverable downstream: the
    // feedback metric only reports a coarse top1/top3/top5 bucket.
    expect(endAttrs['search.topk']).toBe(
      results
        .slice(0, 5)
        .map((result) => result.name)
        .join(','),
    );

    const measured = FULL_PATH_STAGES.reduce(
      (sum, stage) => sum + (endAttrs[`search.stage.${stage}_ms`] as number),
      0,
    );
    const total = endAttrs['search.latency_ms'] as number;
    // Stages are closed in order and cover the span minus the tracker/metric
    // tail, so they cannot exceed the reported total by more than rounding.
    expect(measured).toBeLessThanOrEqual(total + 1);
  });

  it('marks the quick path instead of inventing BM25 stages', async () => {
    const { setGlobalInstrumentation, SpanNames } =
      await import('@server/observability/InstrumentationContract');
    const { RecordingInstrumentation } = await import('@tests/shared/recording-instrumentation');
    const instrumentation = new RecordingInstrumentation();
    setGlobalInstrumentation(instrumentation);

    const { ToolSearchEngine } = await import('@server/search/ToolSearchEngineImpl');
    const engine = new ToolSearchEngine();
    await engine.search('page_navigate', 5);

    const endAttrs = instrumentation.spansNamed(SpanNames.searchQuery)[0]!.endAttrs ?? {};
    expect(endAttrs['search.quick_path']).toBe(true);
    expect(typeof endAttrs['search.stage.quick_path_ms']).toBe('number');
    expect(endAttrs['search.stage.bm25_ms']).toBeUndefined();
    expect(typeof endAttrs['search.stage.unaccounted_ms']).toBe('number');
  });

  it('marks the cache hit and still reports the remainder', async () => {
    const { setGlobalInstrumentation, SpanNames } =
      await import('@server/observability/InstrumentationContract');
    const { RecordingInstrumentation } = await import('@tests/shared/recording-instrumentation');
    const instrumentation = new RecordingInstrumentation();
    setGlobalInstrumentation(instrumentation);

    const { ToolSearchEngine } = await import('@server/search/ToolSearchEngineImpl');
    const engine = new ToolSearchEngine();
    await engine.search('navigate a page to a url', 5);
    await engine.search('navigate a page to a url', 5);

    const spans = instrumentation.spansNamed(SpanNames.searchQuery);
    expect(spans).toHaveLength(2);
    const endAttrs = spans[1]!.endAttrs ?? {};

    expect(endAttrs['search.cache_hit']).toBe(true);
    expect(typeof endAttrs['search.stage.cache_lookup_ms']).toBe('number');
    expect(endAttrs['search.stage.bm25_ms']).toBeUndefined();
    expect(typeof endAttrs['search.stage.unaccounted_ms']).toBe('number');
  });
});
