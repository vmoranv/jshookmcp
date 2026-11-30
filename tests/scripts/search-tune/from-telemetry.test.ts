/**
 * Telemetry → dataset conversion.
 *
 * The load-bearing claims are: the join key survives the ingress, the adopted
 * tool's rank is recovered from `search.topk` instead of being estimated from
 * the coarse bucket, and every row that cannot produce an answer is COUNTED
 * rather than silently filtered.
 */
import { describe, expect, it } from 'vitest';

import {
  buildTelemetrySnapshot,
  parseTelemetryExport,
  TELEMETRY_EXPORT_SQL,
} from '../../../scripts/search-tune/datasets/from-telemetry';
import {
  convertSearchQualitySnapshot,
  parseSearchQualitySnapshot,
} from '../../../scripts/search-tune/datasets/realtime';

function spanRow(ts: number, attrs: Record<string, unknown>): Record<string, unknown> {
  return { kind: 'span', ts_ms: ts, name: 'search.query', attrs_json: JSON.stringify(attrs) };
}

function feedbackRow(
  ts: number,
  searchId: string,
  tool: string,
  bucket: string,
): Record<string, unknown> {
  return {
    kind: 'metric',
    ts_ms: ts,
    name: 'search_feedback_used',
    dim_tool: tool,
    dim_label: bucket,
    extra_json: JSON.stringify({ search_id: searchId }),
  };
}

/** The shape `wrangler d1 execute --json` actually prints. */
function wranglerDump(rows: readonly unknown[]): unknown[] {
  return [{ results: rows, success: true, meta: { rows_read: rows.length } }];
}

describe('datasets/from-telemetry', () => {
  it('joins on search.id and recovers the exact adopted rank from search.topk', () => {
    const dump = wranglerDump([
      spanRow(1_700_000_000_000, {
        'search.id': 's-1',
        'search.query_text': 'capture packets',
        'search.latency_ms': 12,
        'search.topk': 'network_capture,network_enable,page_click',
      }),
      feedbackRow(1_700_000_001_000, 's-1', 'network_enable', 'top3'),
    ]);

    const { snapshot, stats } = buildTelemetrySnapshot(parseTelemetryExport(dump));

    expect(stats.spans).toBe(1);
    expect(stats.feedback).toBe(1);
    expect(stats.records).toBe(1);
    expect(stats.labelledRecords).toBe(1);
    expect(snapshot.records).toEqual([
      {
        id: 's-1',
        query: 'capture packets',
        timestamp: 1_700_000_000_000,
        returnedTools: ['network_capture', 'network_enable', 'page_click'],
        returnedScores: [],
        latencyMs: 12,
        usedTool: 'network_enable',
        usedToolRank: 2,
      },
    ]);

    // The whole point: the coarse bucket says "top3", the real rank is the
    // second result (rank 2, 1-based — the same scale the tracker persists).
    const cases = convertSearchQualitySnapshot(parseSearchQualitySnapshot(snapshot));
    expect(cases).toHaveLength(1);
    expect(cases[0]?.idealTool).toBe('network_enable');
    expect(cases[0]?.query).toBe('capture packets');
  });

  it('writes 1-based ranks so MRR sees top-1 as 1, not division by zero', () => {
    const dump = wranglerDump([
      spanRow(10, {
        'search.id': 's-top1',
        'search.query_text': 'capture packets',
        'search.latency_ms': 5,
        'search.topk': 'network_capture,network_enable',
      }),
      feedbackRow(11, 's-top1', 'network_capture', 'top1'),
    ]);

    const { snapshot } = buildTelemetrySnapshot(parseTelemetryExport(dump));

    // 0-based rank 0 made MRR `1/0` = Infinity; the persisted contract is
    // 1-based, the same scale SearchQualityTracker writes.
    expect(snapshot.records[0]?.usedToolRank).toBe(1);
  });

  it('drops a feedback row whose tool never appeared in the recorded top 5', () => {
    const dump = wranglerDump([
      spanRow(1, {
        'search.id': 's-2',
        'search.query_text': 'pause execution',
        'search.latency_ms': 3,
        'search.topk': 'debug_pause,page_click',
      }),
      feedbackRow(2, 's-2', 'frida_attach', 'beyond'),
    ]);

    const { snapshot, stats } = buildTelemetrySnapshot(parseTelemetryExport(dump));

    expect(stats.dropped.toolOutsideTopk).toBe(1);
    expect(stats.records).toBe(0);
    expect(snapshot.records).toEqual([]);
  });

  it('keeps an unlabelled search out of the case list but counts it', () => {
    const dump = wranglerDump([
      spanRow(5, {
        'search.id': 's-3',
        'search.query_text': 'list sessions',
        'search.latency_ms': 7,
        'search.topk': 'debug_sessions',
      }),
    ]);

    const { snapshot, stats } = buildTelemetrySnapshot(parseTelemetryExport(dump));

    expect(stats.records).toBe(1);
    expect(stats.labelledRecords).toBe(0);
    expect(snapshot.records[0]?.usedTool).toBeUndefined();
    expect(convertSearchQualitySnapshot(parseSearchQualitySnapshot(snapshot))).toEqual([]);
  });

  it('counts each unusable row instead of silently filtering it', () => {
    const dump = wranglerDump([
      spanRow(1, { 'search.query_text': 'no id', 'search.topk': 'a' }),
      spanRow(2, { 'search.id': 's-4', 'search.query_text': '', 'search.topk': 'a' }),
      spanRow(3, { 'search.id': 's-5', 'search.query_text': 'no topk' }),
      { kind: 'span', ts_ms: 4, attrs_json: 'not-json' },
      { kind: 'metric', ts_ms: 5, dim_tool: 'a', extra_json: null },
      spanRow(6, {
        'search.id': 's-6',
        'search.query_text': 'dup',
        'search.topk': 'a,b',
      }),
      spanRow(7, {
        'search.id': 's-6',
        'search.query_text': 'dup',
        'search.topk': 'a,b',
      }),
    ]);

    const { stats } = buildTelemetrySnapshot(parseTelemetryExport(dump));

    expect(stats.dropped.missingSearchId).toBe(2);
    expect(stats.dropped.withheldQuery).toBe(1);
    expect(stats.dropped.missingTopk).toBe(1);
    expect(stats.dropped.malformedRow).toBe(1);
    expect(stats.dropped.duplicateSearchId).toBe(1);
    expect(stats.records).toBe(1);
  });

  it('bounds the topk list and tolerates a bare row array', () => {
    const dump = [
      spanRow(1, {
        'search.id': 's-7',
        'search.query_text': 'many results',
        'search.topk': 'a,b,c,d,e,f,g',
      }),
    ];

    const { snapshot } = buildTelemetrySnapshot(parseTelemetryExport(dump));

    expect(snapshot.records[0]?.returnedTools).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('exports both sides in one uniform row shape', () => {
    expect(TELEMETRY_EXPORT_SQL).toContain("FROM v_spans WHERE name = 'search.query'");
    expect(TELEMETRY_EXPORT_SQL).toContain("FROM v_metrics WHERE name = 'search_feedback_used'");
    expect(TELEMETRY_EXPORT_SQL).toContain('UNION ALL');
  });
});
