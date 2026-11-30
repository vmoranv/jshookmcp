/**
 * Telemetry → dataset converter.
 *
 * The tracker's on-disk history (`~/.jshookmcp/state/search-quality.json`) only
 * ever describes the process that wrote it: a RingBuffer of 1000 records from
 * one machine. The same facts exist fleet-wide in the telemetry ingress, so
 * this module rebuilds the SAME snapshot shape from it —
 * `parseSearchQualitySnapshot` / `convertSearchQualitySnapshot` then work
 * unchanged, and nothing downstream learns a second input format.
 *
 * WHAT THE INGRESS ACTUALLY HOLDS (and what that costs us):
 *  - `search.query` spans → `search.id`, `search.query_text` (per the query
 *    text policy), `search.latency_ms`, `search.topk` (top 5 names), stages.
 *  - `search_feedback_used` metrics → `dim_tool` (the tool that was called),
 *    `dim_label` (a coarse `top1|top3|top5|top10|beyond` bucket) and
 *    `extra_json.search_id` (the join key).
 *
 * So the rank of the adopted tool is recovered EXACTLY from `search.topk` when
 * the tool is in it, and the coarse bucket is never used as a rank estimate:
 * a bucket converted into a number ("top3 → rank 3") would be fabricated data.
 * A feedback row whose tool is not in `search.topk` is dropped and counted.
 *
 * Rows that cannot produce an answer are dropped the same way the tracker drops
 * them, and every drop is counted, because a silent filter is indistinguishable
 * from an empty fleet.
 */
import type {
  SearchQualityTrackerSnapshot,
  SearchQueryRecord,
} from '../../../src/server/search/SearchQualityTracker';

/** The ingress caps `spans.attrs_json` well below this; the bound is a sanity guard. */
const MAX_TOPK_NAMES = 5;

export interface TelemetrySpanRecord {
  readonly searchId: string;
  readonly query: string;
  readonly timestamp: number;
  readonly latencyMs: number;
  readonly topK: readonly string[];
  readonly quickPath: boolean;
}

export interface TelemetryFeedbackRecord {
  readonly searchId: string;
  readonly tool: string;
  readonly rankBucket: string;
}

export interface TelemetryDropCounters {
  missingSearchId: number;
  missingTopk: number;
  withheldQuery: number;
  duplicateSearchId: number;
  toolOutsideTopk: number;
  malformedRow: number;
}

export interface TelemetryEtlStats {
  rowsRead: number;
  spans: number;
  feedback: number;
  dropped: TelemetryDropCounters;
  /** Records written to the snapshot (labelled or not). */
  records: number;
  /** Records carrying a usable (usedTool, usedToolRank) pair. */
  labelledRecords: number;
}

export interface ParsedTelemetry {
  readonly spans: readonly TelemetrySpanRecord[];
  readonly feedback: readonly TelemetryFeedbackRecord[];
  readonly stats: TelemetryEtlStats;
}

export interface TelemetrySnapshotResult {
  readonly snapshot: SearchQualityTrackerSnapshot;
  readonly stats: TelemetryEtlStats;
}

function emptyStats(): TelemetryEtlStats {
  return {
    rowsRead: 0,
    spans: 0,
    feedback: 0,
    dropped: {
      missingSearchId: 0,
      missingTopk: 0,
      withheldQuery: 0,
      duplicateSearchId: 0,
      toolOutsideTopk: 0,
      malformedRow: 0,
    },
    records: 0,
    labelledRecords: 0,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

/** `wrangler d1 execute --json` prints `[{results:[...]}, ...]`; a bare row array is accepted too. */
export function telemetryRows(dump: unknown): readonly unknown[] {
  if (Array.isArray(dump)) {
    const blocks = dump.filter((item) => asRecord(item)?.['results'] !== undefined);
    if (blocks.length > 0) {
      return blocks.flatMap((block) => {
        const rows = (block as { results?: unknown }).results;
        return Array.isArray(rows) ? rows : [];
      });
    }
    return dump;
  }
  const record = asRecord(dump);
  const rows = record?.['results'];
  return Array.isArray(rows) ? rows : [];
}

function parseJsonObject(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

export function parseTelemetryExport(dump: unknown): ParsedTelemetry {
  const stats = emptyStats();
  const spans: TelemetrySpanRecord[] = [];
  const feedback: TelemetryFeedbackRecord[] = [];
  const rows = telemetryRows(dump);
  stats.rowsRead = rows.length;

  for (const raw of rows) {
    const row = asRecord(raw);
    if (!row) {
      stats.dropped.malformedRow += 1;
      continue;
    }

    if (row['kind'] === 'span') {
      const attrs = parseJsonObject(row['attrs_json']);
      if (!attrs) {
        stats.dropped.malformedRow += 1;
        continue;
      }
      const searchId = attrs['search.id'];
      if (typeof searchId !== 'string' || searchId.length === 0) {
        stats.dropped.missingSearchId += 1;
        continue;
      }
      const query =
        typeof attrs['search.query_text'] === 'string' ? attrs['search.query_text'] : '';
      if (query.trim().length === 0) {
        // Policy `off` stores an empty string: an unanswerable row, not a bad one.
        stats.dropped.withheldQuery += 1;
        continue;
      }
      const topkRaw = attrs['search.topk'];
      const topK =
        typeof topkRaw === 'string'
          ? topkRaw
              .split(',')
              .map((name) => name.trim())
              .filter((name) => name.length > 0)
              .slice(0, MAX_TOPK_NAMES)
          : [];
      if (topK.length === 0) {
        stats.dropped.missingTopk += 1;
        continue;
      }
      const latency = attrs['search.latency_ms'];
      spans.push({
        searchId,
        query,
        timestamp: typeof row['ts_ms'] === 'number' ? row['ts_ms'] : 0,
        latencyMs: typeof latency === 'number' ? latency : 0,
        topK,
        quickPath: attrs['search.quick_path'] === true,
      });
      stats.spans += 1;
      continue;
    }

    if (row['kind'] === 'metric') {
      const extra = parseJsonObject(row['extra_json']);
      const searchId = extra?.['search_id'];
      const tool = row['dim_tool'];
      if (typeof searchId !== 'string' || searchId.length === 0 || typeof tool !== 'string') {
        stats.dropped.missingSearchId += 1;
        continue;
      }
      feedback.push({
        searchId,
        tool,
        rankBucket: typeof row['dim_label'] === 'string' ? row['dim_label'] : '',
      });
      stats.feedback += 1;
    }
  }

  return { spans, feedback, stats };
}

/**
 * Build the snapshot the existing loaders consume.
 *
 * `returnedScores` is empty on purpose: the ingress never carried scores, and
 * inventing them (e.g. a decaying function of rank) would make any downstream
 * score-based analysis look measured when it is not.
 */
export function buildTelemetrySnapshot(parsed: ParsedTelemetry): TelemetrySnapshotResult {
  const stats: TelemetryEtlStats = {
    ...parsed.stats,
    dropped: { ...parsed.stats.dropped },
    records: 0,
    labelledRecords: 0,
  };

  const feedbackBySearch = new Map<string, TelemetryFeedbackRecord>();
  for (const row of parsed.feedback) {
    if (!feedbackBySearch.has(row.searchId)) feedbackBySearch.set(row.searchId, row);
  }

  const records: SearchQueryRecord[] = [];
  const seen = new Set<string>();
  for (const span of parsed.spans) {
    if (seen.has(span.searchId)) {
      stats.dropped.duplicateSearchId += 1;
      continue;
    }
    seen.add(span.searchId);

    const record: SearchQueryRecord = {
      id: span.searchId,
      query: span.query,
      timestamp: span.timestamp,
      returnedTools: [...span.topK],
      returnedScores: [],
      latencyMs: span.latencyMs,
    };

    const feedback = feedbackBySearch.get(span.searchId);
    if (feedback) {
      const rank = span.topK.indexOf(feedback.tool);
      if (rank < 0) {
        // The tool was adopted but never surfaced in the recorded top 5, so its
        // rank is unknown. Dropping is the honest move: the bucket ("beyond")
        // means "≥ 5", not a rank the metrics could use.
        stats.dropped.toolOutsideTopk += 1;
        continue;
      }
      record.usedTool = feedback.tool;
      // 1-based, matching SearchQualityTracker (`rank + 1`) and every consumer
      // that divides by it. A 0-based top-1 wrote 0 here, so MRR computed
      // `1/0` = Infinity and a second place scored as if it were first.
      record.usedToolRank = rank + 1;
      stats.labelledRecords += 1;
    }

    records.push(record);
    stats.records += 1;
  }

  return { snapshot: { lastRecordId: null, records }, stats };
}

/** Whole pipeline in one call: dump → snapshot + stats. */
export function telemetryDumpToSnapshot(dump: unknown): TelemetrySnapshotResult {
  return buildTelemetrySnapshot(parseTelemetryExport(dump));
}

/** The export SQL: one uniform row shape so a single `--json` dump carries both sides. */
export const TELEMETRY_EXPORT_SQL = [
  "SELECT 'span' AS kind, ts_ms, name, NULL AS dim_tool, NULL AS dim_label,",
  '       NULL AS extra_json, attrs_json',
  "FROM v_spans WHERE name = 'search.query'",
  'UNION ALL',
  "SELECT 'metric', ts_ms, name, dim_tool, dim_label, extra_json, NULL",
  "FROM v_metrics WHERE name = 'search_feedback_used'",
  'ORDER BY ts_ms',
].join(' ');
