import type { ToolProfile } from '@server/ToolCatalog';
import {
  getGlobalInstrumentation,
  MetricNames,
  type SpanLike,
} from '@server/observability/InstrumentationContract';
import type { StageTimings } from './ToolSearchEngine.helpers';
import type { ToolSearchResult } from './ToolSearchEngineImpl';

// ── Full-search pipeline ──
//
// The full search path used to live as a 265-line method whose stage
// boundaries were only visible as scattered `stages.mark()` calls, and whose
// three rejection gates each carried their own copy of the early-exit
// telemetry block. It is now a declarative stage array: every stage is a named
// single-responsibility method on the engine, the runner walks the array and
// closes each stage's mark window, and gate telemetry is emitted in one place.
// Pure code motion — same shared Float64Array, same mark names and windows,
// same span attributes and metric outcomes.

/**
 * Reverse-engineering shorthands (bp, dbg, mem, ...) — the base class of
 * tokens whose synonym expansion is unambiguous. Hoisted to module scope:
 * these Sets were rebuilt on every full search.
 */
const RE_SHORTHAND_TOKENS: ReadonlySet<string> = new Set([
  'bp',
  'dbg',
  'mem',
  'disasm',
  'syms',
  'fn',
  'dex',
  'pkt',
  'pkts',
  'regs',
  'rop',
  'proc',
  'etw',
  'apk',
  'ws',
  'eval',
  'sec',
  'har',
  'int',
  'diff',
]);

/**
 * Selective synonym expansion:
 * If query is verbose (>= 4 content tokens), only expand tokens whose
 * synonym cloud is unambiguous enough not to pollute BM25 IDF. Shorthands
 * are one class; launch/verb and browser-brand words are the others that
 * measurably fix terse intents ("start a headless Chrome") without opening
 * the broad `emulate -> adb` hole.
 */
export const ALWAYS_EXPAND_TOKENS: ReadonlySet<string> = new Set([
  ...RE_SHORTHAND_TOKENS,
  'start',
  'headless',
  'chrome',
  'chromium',
]);

/** Inputs to one full search. Threaded read-only through every stage. */
export interface FullSearchPipelineInput {
  cacheKey: string;
  query: string;
  contentTokens: string[];
  queryTokens: string[];
  correctedTokens: readonly string[];
  topK: number;
  activeToolNames?: ReadonlySet<string>;
  visibleDomains?: ReadonlySet<string>;
  profile?: ToolProfile;
  explicitToolMention: string | null;
  intentToolBonuses: Map<string, number>;
  searchStartTime: number;
  telemetrySpan: SpanLike;
  searchId: string;
  /**
   * The redacted query text + ids shared by every `search_queries_total` /
   * `search_latency_ms` datapoint this pipeline emits. The counter is the
   * volume path into the metrics table — carrying the text HERE is what makes
   * the query corpus exist at all (the span stream is quota-sampled; the
   * counter is not).
   */
  queryAttrs: Record<string, string>;
  stages: StageTimings;
}

/**
 * Per-search mutable state: the pipeline inputs plus everything the stages
 * accumulate. One allocation per search; `scores` stays a single shared
 * Float64Array exactly as before (no per-stage copies).
 */
export interface FullSearchPipelineState extends FullSearchPipelineInput {
  expansionTokens: string[];
  correctedExpansions: string[];
  scores: Float64Array;
  topBm25Score: number;
  hasSignal: boolean;
  workflowBoosts: ReadonlyMap<string, number> | undefined;
  preAdjust: Array<[number, number]>;
  results: ToolSearchResult[];
  headRetrievalScore: number;
}

export function createFullSearchState(
  input: FullSearchPipelineInput,
  docCount: number,
): FullSearchPipelineState {
  return {
    ...input,
    expansionTokens: [],
    correctedExpansions: [],
    scores: new Float64Array(docCount),
    topBm25Score: 0,
    hasSignal: false,
    workflowBoosts: undefined,
    preAdjust: [],
    results: [],
    headRetrievalScore: 0,
  };
}

/**
 * A rejection gate's outcome — also the metric label emitted on the
 * `searchQueriesTotal` counter.
 */
export type FullSearchGateOutcome =
  | 'no_match_relevance_gate'
  | 'out_of_domain_weak_match'
  | 'below_confidence_floor';

/** Return null to continue to the next stage, or a gate outcome to short-circuit. */
export type FullSearchStageResult = FullSearchGateOutcome | null;

export interface FullSearchStage {
  /** Stage name in the stage-timing attributes (`search.stage.<name>_ms`). */
  readonly name: string;
  /**
   * When the stage's mark fires: `always` after every run (scoring stages,
   * plus the confidence gate which marks on both the pass and reject paths),
   * `fire` only when the stage rejects (weak-match gate), `never` (relevance
   * gate and the quality tail — they own no mark in the telemetry contract).
   */
  readonly mark: 'never' | 'fire' | 'always';
  run(state: FullSearchPipelineState): FullSearchStageResult;
}

/**
 * Walk the stage array in order. A stage returning null continues; anything
 * else rejects the search: the gate's mark (if any) closes, one shared
 * early-exit telemetry block runs, and the pipeline returns no results.
 */
export function runFullSearchStages(
  pipeline: readonly FullSearchStage[],
  state: FullSearchPipelineState,
): ToolSearchResult[] {
  for (const stage of pipeline) {
    const outcome = stage.run(state);
    if (outcome === null) {
      if (stage.mark === 'always') state.stages.mark(stage.name);
      continue;
    }
    if (stage.mark !== 'never') state.stages.mark(stage.name);
    emitGateTelemetry(state, outcome);
    return [];
  }
  return state.results;
}

/** The single copy of the early-exit telemetry the three rejection gates share. */
function emitGateTelemetry(state: FullSearchPipelineState, outcome: FullSearchGateOutcome): void {
  const { telemetrySpan, searchStartTime, stages } = state;
  const latencyMs = performance.now() - searchStartTime;
  telemetrySpan.end({
    // The relevance gate fires before any projection has run and carries the
    // path discriminator; the post-projection gates omit it (unchanged from
    // the pre-pipeline layout).
    ...(outcome === 'no_match_relevance_gate' ? { 'search.quick_path': false } : {}),
    'search.result_count': 0,
    'search.latency_ms': Math.round(latencyMs),
    ...stages.attrs(),
  });
  getGlobalInstrumentation().emitMetric(MetricNames.searchQueriesTotal, 1, 'counter', {
    outcome,
    ...state.queryAttrs,
  });
}
