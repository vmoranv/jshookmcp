/**
 * Search-engine telemetry tests: the `search.query` span and search metrics
 * emitted through the process-global instrumentation.
 *
 * The engine has no config access by design — it reads the global
 * instrumentation installed by MCPServer. In production that is the OTLP
 * exporter; in search-tune worker processes nothing is installed, so tuning
 * runs emit nothing. These tests install InMemoryInstrumentation as the
 * global and assert the span/metric shapes the lakehouse analysis relies on.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SEARCH_CONFIG } from '@src/config/search-defaults';
import { ToolSearchEngine } from '@server/search/ToolSearchEngineImpl';
import type {
  InstrumentationContract,
  MetricType,
  SpanLike,
} from '@server/observability/InstrumentationContract';
import {
  resetGlobalInstrumentation,
  setGlobalInstrumentation,
} from '@server/observability/InstrumentationContract';
import {
  resetGlobalQueryTextPolicy,
  setGlobalQueryTextPolicy,
} from '@server/observability/queryTextPolicy';

interface RecordedSpan {
  name: string;
  attrs: Record<string, unknown>;
  endAttrs: Record<string, unknown>;
}

interface RecordedMetric {
  name: string;
  value: number;
  type: MetricType;
  attrs: Record<string, unknown>;
}

/**
 * Local recording stub, NOT InMemoryInstrumentation: the in-memory backend
 * aggregates metrics by name and keeps no per-sample attributes, but these
 * tests must assert the attribute shapes (outcome, rank_bucket, tool) that
 * the lakehouse analysis depends on.
 */
class RecordingInstrumentation implements InstrumentationContract {
  readonly spans: RecordedSpan[] = [];
  readonly metrics: RecordedMetric[] = [];

  startSpan(name: string, attrs?: Record<string, unknown>): SpanLike {
    const record: RecordedSpan = { name, attrs: { ...attrs }, endAttrs: {} };
    this.spans.push(record);
    const startTime = Date.now();
    return {
      name,
      startTime,
      end: (endAttrs?: Record<string, unknown>) => Object.assign(record.endAttrs, endAttrs ?? {}),
      addEvent: () => undefined,
    };
  }

  emitMetric(name: string, value: number, type: MetricType, attrs?: Record<string, unknown>): void {
    this.metrics.push({ name, value, type, attrs: { ...attrs } });
  }

  /** No context mechanism in the recorder: parentage is unobservable here. */
  runWithSpan<T>(_span: SpanLike, fn: () => T): T {
    return fn();
  }
}

function makeTools() {
  return [
    {
      name: 'probe_hook_fetch',
      description: 'Hook the fetch API on the current page and inspect request bodies.',
      inputSchema: { type: 'object' as const, properties: {} },
    },
    {
      name: 'probe_decode_base64',
      description: 'Decode base64 encoded payloads from captured traffic.',
      inputSchema: { type: 'object' as const, properties: {} },
    },
  ];
}

function makeEngine(): ToolSearchEngine {
  // domainOverrides for every probe tool: without them the constructor falls
  // back to getToolDomain(), which requires an initialised registry — this
  // file deliberately exercises the engine standalone.
  const domainOverrides = new Map<string, string>([
    ['probe_hook_fetch', 'probe'],
    ['probe_decode_base64', 'probe'],
  ]);
  // Pass DEFAULT_SEARCH_CONFIG explicitly so telemetry-shape assertions cannot
  // drift if process-wide search defaults change.
  return new ToolSearchEngine(
    makeTools(),
    domainOverrides,
    undefined,
    undefined,
    DEFAULT_SEARCH_CONFIG,
  );
}

describe('ToolSearchEngine telemetry', () => {
  let instrumentation: RecordingInstrumentation;

  afterEach(() => {
    resetGlobalInstrumentation();
    resetGlobalQueryTextPolicy();
  });

  function install(): RecordingInstrumentation {
    instrumentation = new RecordingInstrumentation();
    setGlobalInstrumentation(instrumentation);
    return instrumentation;
  }

  it('emits one search.query span per full-path search with ranking telemetry', async () => {
    install();
    const engine = makeEngine();
    await engine.search('inspect request bodies from the page');

    expect(instrumentation.spans).toHaveLength(1);
    const span = instrumentation.spans[0]!;
    expect(span.name).toBe('search.query');
    expect(typeof span.attrs['search.id']).toBe('string');
    expect(span.endAttrs['search.quick_path']).toBe(false);
    expect(span.endAttrs['search.vector_participated']).toBeUndefined();
    expect(typeof span.endAttrs['search.result_count']).toBe('number');
    expect(typeof span.endAttrs['search.latency_ms']).toBe('number');
  });

  it('captures the query text per the global policy (truncated by default)', async () => {
    install();
    const engine = makeEngine();
    const longQuery = `${'inspect '.repeat(12)}request bodies`;
    await engine.search(longQuery);

    const attr = instrumentation.spans[0]!.attrs['search.query_text'];
    expect(typeof attr).toBe('string');
    expect(String(attr).length).toBeLessThanOrEqual(64 + 20);
    expect(attr).not.toBe(longQuery);

    setGlobalQueryTextPolicy('full');
    await engine.search(longQuery);
    expect(instrumentation.spans.at(-1)!.attrs['search.query_text']).toBe(longQuery);
  });

  it('marks quick-path searches (exact tool name) with quick_path=true', async () => {
    install();
    const engine = makeEngine();
    await engine.search('probe_hook_fetch');

    const span = instrumentation.spans[0]!;
    expect(span.endAttrs['search.quick_path']).toBe(true);
  });

  it('marks cache hits distinctly — second identical query never re-scores', async () => {
    install();
    const engine = makeEngine();
    await engine.search('inspect request bodies from the page');
    await engine.search('inspect request bodies from the page');

    expect(instrumentation.spans).toHaveLength(2);
    expect(instrumentation.spans[1]!.endAttrs['search.cache_hit']).toBe(true);
  });

  it('emits search_queries_total / search_latency_ms metrics with an outcome attr', async () => {
    install();
    const engine = makeEngine();
    await engine.search('inspect request bodies from the page');

    const names = instrumentation.metrics.map((m) => m.name);
    expect(names).toContain('search_queries_total');
    expect(names).toContain('search_latency_ms');
    const total = instrumentation.metrics.find((m) => m.name === 'search_queries_total')!;
    expect(String(total.attrs['outcome'])).toMatch(/^full_path_/);
  });

  it('carries the query text on BOTH halves of the search pair at every outcome', async () => {
    // The metrics table is the volume path for the query corpus: the D1
    // `metrics` row only exists because the counter exists, and the counter
    // is what the reranker corpus is built from (span rows are quota-
    // sampled; counter rows are not). Both halves MUST carry identical attrs
    // — the worker's fold groups by full-attrs hash — and the text MUST ride
    // the same redactQueryText policy as the span.
    install();
    const engine = makeEngine();
    const longQuery = `${'inspect '.repeat(12)}request bodies`;
    await engine.search(longQuery);

    const pair = instrumentation.metrics.filter((m) => m.name.startsWith('search_'));
    expect(pair.length).toBeGreaterThanOrEqual(2);
    for (const metric of pair) {
      expect(metric.attrs['search.query_text']).toBe(
        // Same redaction the span carries (truncated by default).
        instrumentation.spans[0]!.attrs['search.query_text'],
      );
      expect(typeof metric.attrs['search.id']).toBe('string');
    }

    // Gate path (out-of-domain rejection) carries it too — rejected queries
    // are exactly the tail a reranker must learn.
    install();
    const fresh = makeEngine();
    await fresh.search('zzzz qqqq xyzzy plugh');
    const rejected = instrumentation.metrics.filter(
      (m) =>
        m.name === 'search_queries_total' && m.attrs['outcome'] === 'out_of_domain_vocab_rejection',
    );
    if (rejected.length > 0) {
      expect(rejected[0]!.attrs['search.query_text']).toBe('zzzz qqqq xyzzy plugh');
    }
  });

  it('emits search_feedback_used with a rank bucket when a tool call follows a search', async () => {
    install();
    const engine = makeEngine();
    const results = await engine.search('inspect request bodies from the page');
    engine.associateLastSearch(results[0]!.name);

    const feedback = instrumentation.metrics.filter((m) => m.name === 'search_feedback_used');
    expect(feedback).toHaveLength(1);
    expect(feedback[0]!.attrs['rank_bucket']).toBe('top1');
    expect(feedback[0]!.attrs['tool']).toBe(results[0]!.name);
  });

  it('emits nothing when no instrumentation is installed (tuning workers)', async () => {
    resetGlobalInstrumentation();
    const engine = makeEngine();
    await expect(engine.search('inspect request bodies from the page')).resolves.toBeDefined();
    // No throw, no crash — the no-op default carries the whole contract.
  });
});
