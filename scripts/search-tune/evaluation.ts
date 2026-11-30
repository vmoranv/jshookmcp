/**
 * The single evaluation seam for Search.
 *
 * `runSearchEvaluation` owns corpus resolution, engine construction, isolation,
 * per-case ranking capture, metrics, latency sampling, baseline pairing,
 * significance, and the complexity ledger. Ablation, registry evaluation,
 * candidate experiments, and reporting are requests to this function only.
 */

import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

import type { Tool } from '@modelcontextprotocol/server';

import { DEFAULT_SEARCH_CONFIG } from '../../src/config/search-defaults';
import type { SearchConfig } from '../../src/types/config';
import type { SearchEvalCase } from '../../tests/server/search/fixtures/search-quality.fixture';
import { buildSearchQualityFixture } from '../../tests/server/search/fixtures/search-quality.fixture';
import { rerankResultsForContext } from '../../src/server/ToolRouter.policy';
import { computeComplexityLedger } from './complexity-ledger';
import type { ComplexityCounts, LedgerSource } from './complexity-ledger';
import { aggregateSearchMetrics, evaluateCase } from './metrics';
import type { AggregateMetrics, CaseMetrics, RankedResult } from './metrics';
import { adoptionVerdict, pairedBootstrap, signTest, winLossTie } from './significance';
import type {
  AdoptionVerdict,
  BootstrapInterval,
  SignTestResult,
  WinLossTie,
} from './significance';

export type CorpusKind = 'fixture' | 'registry' | 'probes' | 'realtime';
export type EvaluationStatus = 'ok' | 'blocked' | 'partial';

/** Structural engine interface; the real engine satisfies it, tests stub it. */
export interface SearchEngineLike {
  /**
   * Mirrors `ToolSearchEngine.search`: the third argument carries the tools the
   * host has already activated. Offline evaluation must pass it, otherwise
   * transition priors and `isActive` are always empty and no activation-policy
   * change can be measured.
   */
  search(
    query: string,
    topK?: number,
    activeToolNames?: ReadonlySet<string>,
    visibleDomains?: ReadonlySet<string>,
    profile?: 'search' | 'workflow' | 'full',
  ): Promise<
    ReadonlyArray<{
      readonly name: string;
      readonly score: number;
      readonly retrievalScore?: number;
      readonly domain?: string | null;
    }>
  >;
  /** Mirrors the engine's usage recorder; required to measure the recency stage. */
  recordToolCallFeedback?(toolName: string, lastQuery: string): void;
  extensionEtag?: string;
}

/**
 * Per-case session context.
 *
 * A ranking stage only exists when the session gives it something to act on:
 * the tier penalty needs a profile, recency needs usage history, the policy
 * rerank needs page/network state. Scoring every case statelessly makes those
 * stages structurally inert, so the ablation cannot tell «no effect» from «not
 * exercised». These fields carry the state a case is meant to be scored under.
 */
export interface SearchCaseContext {
  /** Tools the session invoked, oldest first. Applied on a per-case engine. */
  readonly recentTools?: readonly string[];
  /** Router state for the policy rerank stage. Defaults to a cold session. */
  readonly rerankState?: {
    readonly hasActivePage: boolean;
    readonly networkEnabled: boolean;
    readonly capturedRequestCount: number;
  };
}

/** Cases that carry session context; the quality fixture never does. */
export type ContextualEvalCase = SearchEvalCase & SearchCaseContext;

const COLD_SESSION_STATE = {
  hasActivePage: false,
  networkEnabled: false,
  capturedRequestCount: 0,
} as const;

export interface EvaluationCaseResult {
  readonly id: string;
  readonly query: string;
  readonly ranked: readonly RankedResult[];
  readonly latencyMs: readonly number[];
}

export interface LatencySummary {
  readonly p50: number;
  readonly p90: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
  readonly samples: number;
}

export interface BaselineCaseMetrics {
  readonly id: string;
  readonly reciprocalRankAt10: number;
  readonly ndcgAt10: number;
  readonly hitAt1: 0 | 1;
  readonly hitAt3: 0 | 1;
  readonly hitAt5: 0 | 1;
}

export interface BaselineProvenance {
  readonly gitSha: string | null;
  readonly nodeVersion: string;
  readonly platform: string;
  readonly cpu: string;
  readonly seed: number;
  readonly evolveRatio: number;
  readonly split: {
    readonly evolve: number;
    readonly holdout: number;
    readonly singleTagCases: number;
  };
  readonly datasetHash: string;
  /**
   * Present on artifacts that record the tune/frozen boundary. `measured` names
   * the slice the artifact's aggregate was computed on, so two artifacts are
   * never paired across different slices by accident.
   */
  readonly frozenSplit?: {
    readonly salt: string;
    readonly frozenRatio: number;
    readonly tune: number;
    readonly frozen: number;
    readonly frozenIds: readonly string[];
    readonly measured: 'all' | 'tune' | 'frozen';
  };
  readonly budgetTruncated: boolean;
  readonly tuningBudgetMs: number;
  readonly winnerTrialId?: string;
  readonly optimizerScore?: number;
  readonly note?: string;
}
export interface BaselineArtifact {
  readonly version: 1;
  readonly createdAt: string;
  readonly corpus: {
    readonly kind: CorpusKind;
    readonly toolCount: number;
    readonly caseCount: number;
  };
  readonly config: {
    readonly paramsHash: string;
    readonly paramOverrides: Readonly<Record<string, number>>;
  };
  readonly aggregate: AggregateMetrics;
  readonly latency: LatencySummary;
  readonly perCase: readonly BaselineCaseMetrics[];
  readonly ledger?: ComplexityCounts;
  readonly provenance?: BaselineProvenance;
}

export interface DeltaReport {
  readonly baseline: { readonly createdAt: string; readonly paramsHash: string };
  readonly point: number;
  readonly interval: BootstrapInterval;
  readonly signTest: SignTestResult;
  readonly winLossTie: WinLossTie;
  readonly verdict: AdoptionVerdict;
  readonly perCase: readonly {
    readonly id: string;
    readonly current: number;
    readonly baseline: number;
    readonly delta: number;
  }[];
}

export interface EvaluationRequest {
  readonly corpus: CorpusKind;
  readonly cases?: readonly SearchEvalCase[];
  readonly engine?: SearchEngineLike;
  readonly toolCountHint?: number;
  readonly paramOverrides?: Readonly<Record<string, number>>;
  readonly searchConfigOverrides?: Partial<SearchConfig>;
  readonly mechanismOverrides?: readonly string[];
  /**
   * Tools already exposed/activated in the session being simulated. Applied to
   * every case — tuning trials need one uniform policy, so this stays a single
   * set.
   */
  readonly activeToolNames?: readonly string[];
  /**
   * Per-case session state, keyed by case id; wins over `activeToolNames`.
   *
   * Only mechanism ablations use it: a query's plausible prior state depends on
   * which tool the session just used, which differs per case. Tuning must NOT
   * use it — a policy scored against per-case hand-picked states is not the
   * policy the server ships.
   */
  readonly activeToolNamesByCase?: Readonly<Record<string, readonly string[]>>;
  readonly latencyRepeats?: number;
  readonly topK?: number;
  readonly compareTo?: BaselineArtifact;
  readonly include?: {
    readonly perCase?: boolean;
    readonly significance?: boolean;
    readonly ledger?: boolean;
  };
  readonly ledgerSource?: LedgerSource;
  readonly isolation?: { readonly stateDir?: string };
  readonly now?: () => Date;
}

export interface EvaluationReport {
  readonly status: EvaluationStatus;
  readonly blockers: readonly string[];
  readonly corpus: {
    readonly kind: CorpusKind;
    readonly toolCount: number;
    readonly caseCount: number;
  };
  readonly config: {
    readonly paramsHash: string;
    readonly paramOverrides: Readonly<Record<string, number>>;
    readonly mechanisms: readonly string[];
    /** Normalised (sorted, de-duplicated) active set used for every query. */
    readonly activeToolNames: readonly string[];
    /** Number of cases that ran with their own session state. */
    readonly perCaseActiveSets: number;
  };
  readonly aggregate: AggregateMetrics;
  readonly latency: LatencySummary;
  readonly perCase?: readonly EvaluationCaseResult[];
  readonly delta?: DeltaReport;
  readonly ledger?: ComplexityCounts;
  readonly determinism: {
    readonly rankedHash: string;
    readonly repeatHash?: string;
    readonly identical?: boolean;
  };
  readonly createdAt: string;
}

interface LoadedCorpus {
  readonly kind: CorpusKind;
  readonly tools: readonly Tool[];
  readonly domainByToolName: ReadonlyMap<string, string>;
  readonly sceneKeywords?: ReadonlyMap<string, readonly string[]>;
  readonly cases: readonly SearchEvalCase[];
}

export async function runSearchEvaluation(request: EvaluationRequest): Promise<EvaluationReport> {
  const blockers: string[] = [];
  const createdAt = (request.now ?? (() => new Date()))().toISOString();
  const topK = clampInt(request.topK ?? 10, 1, 50);
  const repeats = clampInt(request.latencyRepeats ?? 3, 1, 5);

  const corpus = await resolveCorpus(request);
  const activeToolNames = normalizeActiveToolNames(request.activeToolNames);
  const activeByCase = normalizeActiveByCase(request.activeToolNamesByCase, corpus.cases);
  const activeFor = (caseId: string): ReadonlySet<string> | undefined =>
    activeByCase?.get(caseId) ?? activeToolNames;
  if (corpus.cases.length === 0) {
    return emptyReport(request, blockers.concat('insufficient-cases'), createdAt);
  }

  let tempDir: string | undefined;
  if (!request.isolation?.stateDir && !request.engine) {
    tempDir = await mkdtemp(join(tmpdir(), 'jshook-search-eval-'));
  }
  const stateDir = request.isolation?.stateDir ?? tempDir;

  const run = async (): Promise<EvaluationReport> => {
    const engine = request.engine ?? (await buildEngine(corpus, request));
    // The recency tracker has no reset, so a case that declares usage history
    // must be scored on its own engine; otherwise its tools leak into every
    // later case and the ablation measures the leak.
    const needsPerCaseEngine = hasContextualCases(corpus.cases);
    await warmUpEngine({ engine, corpus, topK, activeFor });
    const measurement = await measureRepeats({
      engine,
      corpus,
      request,
      topK,
      repeats,
      needsPerCaseEngine,
      activeFor,
      blockers,
    });
    return buildEvaluationReport({
      request,
      corpus,
      createdAt,
      blockers,
      measurement,
      activeByCase,
    });
  };

  try {
    return await withStateDir(stateDir, run);
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface RepeatMeasurement {
  readonly rankedByCase: Map<string, RankedResult[]>;
  readonly latencyByCase: Map<string, number[]>;
  /** One determinism hash per repeat, over the per-case top-1 sequence. */
  readonly hashes: string[];
}

interface MeasurementOptions {
  readonly engine: SearchEngineLike;
  readonly corpus: LoadedCorpus;
  readonly request: EvaluationRequest;
  readonly topK: number;
  readonly repeats: number;
  readonly needsPerCaseEngine: boolean;
  readonly activeFor: (caseId: string) => ReadonlySet<string> | undefined;
  readonly blockers: string[];
}

interface CaseMeasurement {
  readonly ranked: RankedResult[];
  readonly topName: string;
  readonly elapsedMs: number;
}

function hasContextualCases(cases: readonly SearchEvalCase[]): boolean {
  return cases.some((testCase) => ((testCase as ContextualEvalCase).recentTools?.length ?? 0) > 0);
}

/**
 * Warmup is discarded: it absorbs JIT and lazy-index cost so measured latency
 * reflects steady-state search, matching the evaluation contract.
 */
async function warmUpEngine(opts: {
  engine: SearchEngineLike;
  corpus: LoadedCorpus;
  topK: number;
  activeFor: (caseId: string) => ReadonlySet<string> | undefined;
}): Promise<void> {
  const { engine, corpus, topK, activeFor } = opts;
  const baseEtag = typeof engine.extensionEtag === 'string' ? engine.extensionEtag : '';
  bustCache(engine, baseEtag, -1);
  const warmupCases = corpus.cases.slice(0, Math.min(15, corpus.cases.length));
  for (const warmupCase of warmupCases) {
    try {
      await engine.search(warmupCase.query, topK, activeFor(warmupCase.id));
    } catch {
      // Warmup failures are surfaced by the measured pass.
    }
  }
}

/** Score the corpus `repeats` times, recording top-1 hashes for determinism. */
async function measureRepeats(opts: MeasurementOptions): Promise<RepeatMeasurement> {
  const { engine, corpus, request, topK, repeats, needsPerCaseEngine, activeFor, blockers } = opts;
  const baseEtag = typeof engine.extensionEtag === 'string' ? engine.extensionEtag : '';
  const rankedByCase = new Map<string, RankedResult[]>();
  const latencyByCase = new Map<string, number[]>();
  const hashes: string[] = [];

  for (let repeat = 0; repeat < repeats; repeat += 1) {
    bustCache(engine, baseEtag, repeat);
    const names: string[] = [];
    for (const testCase of corpus.cases) {
      try {
        const scored = await scoreCase({
          engine,
          corpus,
          request,
          testCase,
          topK,
          needsPerCaseEngine,
          activeFor,
        });
        names.push(scored.topName);
        if (repeat === 0) rankedByCase.set(testCase.id, scored.ranked);
        const samples = latencyByCase.get(testCase.id) ?? [];
        samples.push(scored.elapsedMs);
        latencyByCase.set(testCase.id, samples);
      } catch (error) {
        blockers.push(`case-error:${testCase.id}:${errorMessage(error)}`);
        if (repeat === 0) rankedByCase.set(testCase.id, []);
      }
    }
    hashes.push(hashText(names.join('\n')));
  }
  restoreEtag(engine, baseEtag);
  return { rankedByCase, latencyByCase, hashes };
}

/** Score one case under its session context, then apply the shipped rerank. */
async function scoreCase(opts: {
  engine: SearchEngineLike;
  corpus: LoadedCorpus;
  request: EvaluationRequest;
  testCase: SearchEvalCase;
  topK: number;
  needsPerCaseEngine: boolean;
  activeFor: (caseId: string) => ReadonlySet<string> | undefined;
}): Promise<CaseMeasurement> {
  const { engine, corpus, request, testCase, topK, needsPerCaseEngine, activeFor } = opts;
  const started = performance.now();
  const context = testCase as ContextualEvalCase;
  const caseEngine =
    needsPerCaseEngine && (context.recentTools?.length ?? 0) > 0
      ? await buildEngine(corpus, request)
      : engine;
  for (const usedTool of context.recentTools ?? []) {
    caseEngine.recordToolCallFeedback?.(usedTool, '');
  }
  const visibleDomains = context.visibleDomains ? new Set(context.visibleDomains) : undefined;
  const results = await caseEngine.search(
    testCase.query,
    topK,
    activeFor(testCase.id),
    visibleDomains,
    context.profile,
  );
  const elapsedMs = performance.now() - started;
  // Production routes through the policy rerank (ToolRouter.ts:304);
  // evaluating pre-rerank results measures a pipeline that never ships.
  const reranked = rerankResultsForContext(
    results.map((result) => ({
      name: result.name,
      domain: result.domain ?? null,
      shortDescription: '',
      score: result.score,
      retrievalScore: result.retrievalScore,
      isActive: false,
    })),
    testCase.query,
    null,
    context.rerankState ?? COLD_SESSION_STATE,
  );
  const ranked = reranked.map((result): RankedResult => ({
    name: result.name,
    score: result.score,
    domain: result.domain ?? null,
  }));
  return { ranked, topName: ranked[0]?.name ?? '', elapsedMs };
}

async function resolveLedger(
  source: LedgerSource | undefined,
  blockers: string[],
): Promise<ComplexityCounts | undefined> {
  try {
    return await computeComplexityLedger(source);
  } catch (error) {
    blockers.push(`ledger-unavailable:${errorMessage(error)}`);
    return undefined;
  }
}

/** Fold a measurement into the report contract (metrics, delta, ledger, status). */
async function buildEvaluationReport(opts: {
  request: EvaluationRequest;
  corpus: LoadedCorpus;
  createdAt: string;
  blockers: string[];
  measurement: RepeatMeasurement;
  activeByCase: ReadonlyMap<string, ReadonlySet<string>> | undefined;
}): Promise<EvaluationReport> {
  const { request, corpus, createdAt, blockers, measurement, activeByCase } = opts;
  const { rankedByCase, latencyByCase, hashes } = measurement;
  const caseMetrics = corpus.cases.map((testCase) =>
    evaluateCase(rankedByCase.get(testCase.id) ?? [], testCase),
  );
  const aggregate = aggregateSearchMetrics(caseMetrics);
  const latency = summarizeLatency([...latencyByCase.values()].flat());
  const rankedHash = hashes[0] ?? '';
  const repeatHash = hashes[1];
  const identical = repeatHash === undefined ? undefined : rankedHash === repeatHash;
  if (identical === false) blockers.push('nondeterministic-repeat');

  const perCase = request.include?.perCase
    ? corpus.cases.map((testCase) => ({
        id: testCase.id,
        query: testCase.query,
        ranked: rankedByCase.get(testCase.id) ?? [],
        latencyMs: latencyByCase.get(testCase.id) ?? [],
      }))
    : undefined;
  const delta =
    request.compareTo && request.include?.significance !== false
      ? buildDelta(corpus.cases, caseMetrics, request.compareTo, blockers)
      : undefined;
  const ledger = request.include?.ledger
    ? await resolveLedger(request.ledgerSource, blockers)
    : undefined;
  const failedCases = blockers.filter((blocker) => blocker.startsWith('case-error:')).length;
  const status: EvaluationStatus =
    failedCases >= corpus.cases.length ? 'blocked' : blockers.length > 0 ? 'partial' : 'ok';

  return {
    status,
    blockers,
    corpus: {
      kind: corpus.kind,
      toolCount: request.engine ? (request.toolCountHint ?? 0) : corpus.tools.length,
      caseCount: corpus.cases.length,
    },
    config: {
      paramsHash: paramsHash(request, activeByCase?.size ?? 0),
      paramOverrides: request.paramOverrides ?? {},
      mechanisms: request.mechanismOverrides ?? [],
      activeToolNames: sortedActiveToolNames(request.activeToolNames),
      perCaseActiveSets: activeByCase?.size ?? 0,
    },
    aggregate,
    latency,
    perCase,
    delta,
    ledger,
    determinism: { rankedHash, repeatHash, identical },
    createdAt,
  };
}

async function resolveCorpus(request: EvaluationRequest): Promise<LoadedCorpus> {
  const fixture = buildSearchQualityFixture();
  if (request.corpus === 'probes') {
    const { buildMechanismProbeFixture } =
      await import('../../tests/server/search/fixtures/mechanism-probes.fixture');
    const probes = buildMechanismProbeFixture();
    return {
      kind: 'probes',
      tools: fixture.tools,
      domainByToolName: fixture.domainByToolName,
      cases: request.cases ?? probes.cases,
    };
  }
  // Real traffic is the only slice that is not written by the tuner: it is
  // recorded usage (`~/.jshookmcp/state/search-quality.json`) scored against the
  // shipped registry, so it measures the product on queries nobody curated.
  let cases = request.cases;
  if (cases === undefined && request.corpus === 'realtime') {
    const { loadRealtimeDataset } = await import('./datasets/realtime');
    cases = (await loadRealtimeDataset()).cases;
  }
  cases ??= fixture.cases;
  if (request.engine) {
    return {
      kind: request.corpus,
      tools: [],
      domainByToolName: new Map(),
      cases,
    };
  }
  if (request.corpus === 'fixture') {
    return {
      kind: 'fixture',
      tools: fixture.tools,
      domainByToolName: fixture.domainByToolName,
      cases,
    };
  }
  const { initRegistry, getAllManifests } = await import('../../src/server/registry/index');
  const { loadSearchCatalog } = await import('../../src/server/registry/SearchCatalog');
  await initRegistry();
  const catalog = await loadSearchCatalog();
  const tools: Tool[] = [];
  const domainByToolName = new Map<string, string>();
  for (const manifest of getAllManifests()) {
    for (const registration of manifest.registrations) {
      tools.push(registration.tool);
      domainByToolName.set(registration.tool.name, manifest.domain);
    }
  }
  return {
    // Only the *tools* come from the registry; the label stays the caller's so a
    // realtime run is never reported as a curated registry run.
    kind: request.corpus,
    tools,
    domainByToolName,
    sceneKeywords: catalog.sceneKeywordsByToolName,
    cases,
  };
}

async function buildEngine(
  corpus: LoadedCorpus,
  request: EvaluationRequest,
): Promise<SearchEngineLike> {
  if (corpus.kind === 'fixture' || corpus.kind === 'probes') {
    const { initRegistry } = await import('../../src/server/registry/index');
    await initRegistry();
  }
  const { ToolSearchEngine } = await import('../../src/server/search/ToolSearchEngineImpl');
  const config: SearchConfig = {
    ...DEFAULT_SEARCH_CONFIG,
    ...request.searchConfigOverrides,
  };
  return new ToolSearchEngine(
    [...corpus.tools],
    corpus.domainByToolName,
    undefined,
    undefined,
    config,
    corpus.sceneKeywords,
  );
}

function buildDelta(
  cases: readonly SearchEvalCase[],
  caseMetrics: readonly CaseMetrics[],
  baseline: BaselineArtifact,
  blockers: string[],
): DeltaReport | undefined {
  const baselineById = new Map(baseline.perCase.map((record) => [record.id, record]));
  const perCase: { id: string; current: number; baseline: number; delta: number }[] = [];
  for (let index = 0; index < cases.length; index += 1) {
    const testCase = cases[index]!;
    const base = baselineById.get(testCase.id);
    if (!base) {
      blockers.push(`baseline-case-missing:${testCase.id}`);
      return undefined;
    }
    const current = caseObjective(caseMetrics[index]!);
    const baselineValue = caseObjective(base);
    perCase.push({
      id: testCase.id,
      current,
      baseline: baselineValue,
      delta: current - baselineValue,
    });
  }
  const deltas = perCase.map((record) => record.delta);
  const interval = pairedBootstrap(deltas, { resamples: 10_000, confidence: 0.95, seed: 42 });
  return {
    baseline: { createdAt: baseline.createdAt, paramsHash: baseline.config.paramsHash },
    point: interval.point,
    interval,
    signTest: signTest(deltas),
    winLossTie: winLossTie(deltas),
    verdict: adoptionVerdict(interval.point, interval, 0.02),
    perCase,
  };
}

function caseObjective(
  metrics: Pick<CaseMetrics, 'reciprocalRankAt10' | 'ndcgAt10' | 'hitAt1' | 'hitAt3'>,
): number {
  return (
    0.45 * metrics.reciprocalRankAt10 +
    0.25 * metrics.ndcgAt10 +
    0.15 * metrics.hitAt1 +
    0.15 * metrics.hitAt3
  );
}

function summarizeLatency(samples: readonly number[]): LatencySummary {
  if (samples.length === 0) {
    return { p50: 0, p90: 0, p95: 0, p99: 0, max: 0, samples: 0 };
  }
  const sorted = samples.toSorted((a, b) => a - b);
  const at = (quantile: number): number => {
    const index = Math.min(
      sorted.length - 1,
      Math.max(0, Math.floor(quantile * (sorted.length - 1))),
    );
    return Number(sorted[index]!.toFixed(3));
  };
  return {
    p50: at(0.5),
    p90: at(0.9),
    p95: at(0.95),
    p99: at(0.99),
    max: Number(sorted[sorted.length - 1]!.toFixed(3)),
    samples: sorted.length,
  };
}

function paramsHash(request: EvaluationRequest, perCaseActiveSets: number): string {
  return hashText(
    stableStringify({
      paramOverrides: request.paramOverrides ?? {},
      searchConfigOverrides: request.searchConfigOverrides ?? {},
      mechanismOverrides: request.mechanismOverrides ?? [],
      // Sorted so set order never splits an otherwise identical run.
      activeToolNames: sortedActiveToolNames(request.activeToolNames),
      perCaseActiveSets,
    }),
  );
}

/**
 * Sorted, de-duplicated active set, or `undefined` when nothing is active.
 * `undefined` (not an empty set) is what the engine's fast paths test for.
 */
function normalizeActiveToolNames(
  names: readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  const sorted = sortedActiveToolNames(names);
  return sorted.length === 0 ? undefined : new Set(sorted);
}

/**
 * Build per-case Sets, dropping entries that do not correspond to a case in the
 * run (a stale key must not silently change the params hash) and entries that
 * resolve to nothing.
 */
function normalizeActiveByCase(
  byCase: Readonly<Record<string, readonly string[]>> | undefined,
  cases: readonly SearchEvalCase[],
): ReadonlyMap<string, ReadonlySet<string>> | undefined {
  if (!byCase) return undefined;
  const known = new Set(cases.map((testCase) => testCase.id));
  const out = new Map<string, ReadonlySet<string>>();
  for (const [id, names] of Object.entries(byCase)) {
    if (!known.has(id)) continue;
    const sorted = sortedActiveToolNames(names);
    if (sorted.length > 0) out.set(id, new Set(sorted));
  }
  return out.size > 0 ? out : undefined;
}

function sortedActiveToolNames(names: readonly string[] | undefined): string[] {
  if (!names || names.length === 0) return [];
  return [...new Set(names)].toSorted();
}

function bustCache(engine: SearchEngineLike, baseEtag: string, repeat: number): void {
  try {
    engine.extensionEtag = `${baseEtag}#eval-${repeat}`;
  } catch {
    // A frozen stub has no cache; nothing to bust.
  }
}

function restoreEtag(engine: SearchEngineLike, baseEtag: string): void {
  try {
    engine.extensionEtag = baseEtag;
  } catch {
    // Frozen stub.
  }
}

async function withStateDir<T>(dir: string | undefined, run: () => Promise<T>): Promise<T> {
  const previous = process.env.JSHOOK_STATE_DIR;
  if (dir) process.env.JSHOOK_STATE_DIR = dir;
  try {
    return await run();
  } finally {
    if (dir) {
      if (previous === undefined) delete process.env.JSHOOK_STATE_DIR;
      else process.env.JSHOOK_STATE_DIR = previous;
    }
  }
}

function emptyReport(
  request: EvaluationRequest,
  blockers: readonly string[],
  createdAt: string,
): EvaluationReport {
  const emptyAggregate = aggregateSearchMetrics([]);
  return {
    status: 'blocked',
    blockers,
    corpus: { kind: request.corpus, toolCount: request.toolCountHint ?? 0, caseCount: 0 },
    config: {
      paramsHash: paramsHash(request, 0),
      paramOverrides: request.paramOverrides ?? {},
      mechanisms: request.mechanismOverrides ?? [],
      activeToolNames: sortedActiveToolNames(request.activeToolNames),
      perCaseActiveSets: 0,
    },
    aggregate: emptyAggregate,
    latency: { p50: 0, p90: 0, p95: 0, p99: 0, max: 0, samples: 0 },
    determinism: { rankedHash: '' },
    createdAt,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).toSorted(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * Convert a measured report into a durable baseline artifact. Requires
 * per-case data so later candidates can be paired against the same cases.
 */
export function toBaselineArtifact(
  report: EvaluationReport,
  cases: readonly SearchEvalCase[],
  provenance?: BaselineProvenance,
): BaselineArtifact {
  if (!report.perCase) throw new Error('perCase is required to build a baseline artifact');
  const byId = new Map(report.perCase.map((record) => [record.id, record]));
  const perCase = cases.map((testCase) => {
    const record = byId.get(testCase.id);
    if (!record) throw new Error(`missing per-case result: ${testCase.id}`);
    const metrics = evaluateCase(record.ranked, testCase);
    return {
      id: testCase.id,
      reciprocalRankAt10: metrics.reciprocalRankAt10,
      ndcgAt10: metrics.ndcgAt10,
      hitAt1: metrics.hitAt1,
      hitAt3: metrics.hitAt3,
      hitAt5: metrics.hitAt5,
    };
  });
  return {
    version: 1,
    createdAt: report.createdAt,
    corpus: report.corpus,
    config: {
      paramsHash: report.config.paramsHash,
      paramOverrides: report.config.paramOverrides,
    },
    aggregate: report.aggregate,
    latency: report.latency,
    perCase,
    ledger: report.ledger,
    provenance,
  };
}
// ── CLI ──

const invokedDirectly =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const args = process.argv.slice(2);
  const get = (name: string, fallback: string): string => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? (args[index + 1] ?? fallback) : fallback;
  };
  const report = await runSearchEvaluation({
    corpus: get('corpus', 'fixture') as CorpusKind,
    latencyRepeats: Number(get('repeats', '3')),
    include: { ledger: true, perCase: false, significance: false },
  });
  const json = JSON.stringify(report, null, 2);
  const out = get('out', '');
  if (out.length > 0) await writeFile(out, json, 'utf8');
  else console.log(json);
}
