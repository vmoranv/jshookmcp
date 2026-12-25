import { randomUUID } from 'node:crypto';
import type { Tool } from '@modelcontextprotocol/server';
import { allTools, getToolDomain } from '@server/ToolCatalog';
import type { ToolProfile } from '@server/ToolCatalog';
import type { SearchConfig } from '@internal-types/config';
import { readEnvInteger } from '@src/config/environment';
import { escapeRegexStr } from '@src/utils/escapeForRegex';
import {
  SEARCH_BM25_B,
  SEARCH_BM25_K1,
  SEARCH_COVERAGE_PRECISION_FACTOR,
  SEARCH_DOMAIN_MENTION_MULTIPLIER,
  SEARCH_DESC_TOKEN_WEIGHT,
  SEARCH_DOMAIN_TOKEN_WEIGHT,
  SEARCH_EXACT_NAME_MATCH_MULTIPLIER,
  SEARCH_NAME_TOKEN_WEIGHT,
  SEARCH_PARAM_TOKEN_WEIGHT,
  SEARCH_PREFIX_MATCH_MULTIPLIER,
  SEARCH_TYPO_CORRECTION_WEIGHT,
  SEARCH_QUERY_CACHE_CAPACITY,
  SEARCH_RECENCY_MAX_BOOST,
  SEARCH_RECENCY_TRACKER_MAX,
  SEARCH_RECENCY_WINDOW_MS,
  SEARCH_SCENE_KEYWORD_WEIGHT,
  SEARCH_MIN_CONTENT_TOKENS,
  SEARCH_RESULT_CLIFF_GAP,
  SEARCH_RESULT_CLIFF_TAIL_RATIO,
  SEARCH_RESULT_MIN_COUNT,
  SEARCH_RESULT_SCORE_RATIO,
  SEARCH_SELF_RAG_ENABLED,
  SEARCH_TIER_PENALTY,
  SEARCH_TIER_PENALTY_SEARCH,
  SEARCH_TIER_PENALTY_WORKFLOW,
  SEARCH_TIER_PENALTY_FULL,
} from '@src/constants';
import { BM25ScorerImpl } from './BM25Scorer';
import { IntentBoostImpl } from './IntentBoost';
import { mergeIntentToolBonuses } from './IntentBoost';
import { applyIntentBonusBandToScores, pinIntentRoutedResults } from './SearchIntentBonus';
import { SearchFusion } from './SearchFusion';
import {
  ALWAYS_EXPAND_TOKENS,
  createFullSearchState,
  runFullSearchStages,
  type FullSearchPipelineState,
  type FullSearchStage,
  type FullSearchStageResult,
} from './FullSearchPipeline';
import { SearchResultProjector } from './SearchResultProjector';
import { chooseCorrection, correctionBudget } from './TypoCorrector';
import { SearchResultCache, type CachedSearchEntry } from './SearchResultCache';
import {
  QueryNormalizer,
  readStemMode,
  foldTokenSetWithMode,
  type StemMode,
} from './QueryNormalizer';
import { ReRanker, type ToolMetadata } from './ReRanker';
import { foldPluralTokens, matchesDomainName } from './DomainMention';
import { ScoreCalibrator } from './ScoreCalibrator';
import { WorkflowTransitionGraph } from './WorkflowTransitionGraph';
import { SearchQualityTracker } from './SearchQualityTracker';
import {
  getGlobalInstrumentation,
  MetricNames,
  SpanNames,
  type SpanLike,
} from '@server/observability/InstrumentationContract';
import { redactQueryText } from '@server/observability/queryTextPolicy';
import { getToolRequestContext } from '@server/runtime/ToolRequestContext';
import {
  applyGraphExpansionToScores,
  buildAffinityGraph,
  createStageTimings,
  enforceNonIncreasingScores,
  findDelimitedIndex,
  trimRankedResults,
  type AffinityEdge,
  type StageTimings,
} from './ToolSearchEngine.helpers';
import { buildSearchCacheKey, capturePositiveScores, materializeScores } from './SearchStatement';
import { ToolMerkleTree, type ToolStateWitness } from './ToolMerkleWitness';
import { buildCatalogDescriptors, type CatalogToolDescriptor } from './CatalogSnapshot';

// ── public types ──

export interface ToolSearchResult {
  name: string;
  domain: string | null;
  shortDescription: string;
  /**
   * Final ordering score in [0,1]. The full pipeline stores the blended re-rank
   * score; the exact-name quick path has no re-rank stage and stores the
   * top-normalised retrieval score. Both feed the relevance floor and warm
   * selection on the same relative scale.
   */
  score: number;
  /**
   * Pre-rerank retrieval score. Policy re-ranking and stage-ablation probes
   * operate on this scale; it is stripped from the public search payload.
   */
  retrievalScore?: number;
  isActive: boolean;
}

/** Result set plus the pre-rerank score of its head, used by the confidence gate. */
interface ProjectedSearchResults {
  readonly results: ToolSearchResult[];
  readonly headRetrievalScore: number;
}

/**
 * Internal strategy toggles. Not exported: the values are fixed at construction
 * and every consumer reads them through the engine, so there is no external
 * caller to serve. (The setter that made these runtime-mutable existed only for
 * an ablation harness that has been removed.)
 */
interface SearchStrategyFlags {
  /** S1: Expand synonyms & reverse-engineering shorthands (bp, dbg, mem, etc.) */
  enableSynonyms?: boolean;
  /** S2: Boost scores based on inputSchema parameter & required field matching */
  enableTypeSchema?: boolean;
  /** S3: Out-of-domain vocabulary check and query length term-drift penalty */
  enableOutOfDomainGating?: boolean;
  /** S4: Platt logistic calibrated confidence floor to reject irrelevant queries */
  enableScoreCalibration?: boolean;
  /** S5: Maximal Marginal Relevance & category slot saturation diversification */
  enableMMR?: boolean;
  /** S6: Sequential ItemCF / Swing workflow transition graph boosts */
  enableWorkflowTransitions?: boolean;
  /** S7: BM25 term + prefix postings (the lexical core) */
  enableBm25?: boolean;
  /** S8: Lift a tool the query names outright */
  enableExplicitMention?: boolean;
  /** S9: Intent-rule bonus bands (independent of whether rules are configured) */
  enableIntentBonusBands?: boolean;
  /** S10: Correct out-of-vocabulary query tokens against the catalog vocabulary */
  enableTypoCorrection?: boolean;
}

// ── internal types ──

interface ToolDocument {
  name: string;
  domain: string | null;
  description: string;
  shortDescription: string;
  tokens: string[];
  length: number;
  /** Pre-computed name tokens for search-time reuse. */
  nameTokens: string[];
  /** Pre-computed Set of name tokens — avoids per-search Set construction. */
  nameTokenSet: ReadonlySet<string>;
  /** nameTokenSet.size cached for quick access. */
  nameTokenCount: number;
  /** Pre-computed parameter names for type-directed signature matching. */
  paramNames: ReadonlySet<string>;
  /** Pre-computed required parameters for signature matching. */
  requiredParams: ReadonlySet<string>;
  /** Pre-computed Set of all tokens for O(1) query-coverage validation. */
  tokenSet: ReadonlySet<string>;
  /**
   * Doc-expansion scene phrases (natural-language paraphrases of the tool's
   * intent). Kept on the document so downstream layers that only see
   * name+description — notably the re-ranker's keyword-overlap and
   * intent-alignment features — can see the expansion corpus too.
   */
  scenePhrases: readonly string[];
}

/**
 * Pre-adjust scores for one query. Recency, tier, explicit mention, and the
 * re-ranker are replayed on hit so they can change without a new BM25 pass.
 * The cache key carries the query, catalog etag, and stem mode, so scores are
 * never replayed across a catalog or index-mode change.
 */
// ── ToolSearchEngine ──

/**
 * How many ranked names `search.topk` carries. Five is the ceiling that keeps
 * the attribute small (tool names are ~20 chars) while still covering the
 * adoption buckets the feedback metric reports (`top1`/`top3`/`top5`), which is
 * what makes a rank recoverable downstream instead of a coarse bucket.
 */
const SEARCH_TOPK_ATTR_LIMIT = 5;

/** A single CJK ideograph — the tokenization unit produced for Chinese text. */
const CJK_CHAR_TOKEN = /^[\u4e00-\u9fff]$/;

/**
 * Task verbs/nouns that name an action but not a reverse-engineering
 * capability. Matching one of these alone cannot establish that a result is
 * on-topic: "summarize this PDF" matches `tls_keylog_summarize` on the verb,
 * while the object (`pdf`) is absent from the catalog. Used only by the
 * out-of-domain gate, never for ranking.
 */
const GENERIC_TASK_TOKENS: ReadonlySet<string> = new Set([
  'add',
  'book',
  'build',
  'calculate',
  'call',
  'check',
  'choose',
  'close',
  'create',
  'delete',
  'download',
  'edit',
  'find',
  'get',
  'go',
  'install',
  'list',
  'make',
  'move',
  'next',
  'open',
  'order',
  'previous',
  'read',
  'remove',
  'run',
  'save',
  'schedule',
  'search',
  'send',
  'set',
  'show',
  'start',
  'stop',
  'summarize',
  'take',
  'translate',
  'update',
  'upload',
  'use',
  'view',
  'wait',
  'write',
]);

const EMPTY_DOMAIN_WORDS: ReadonlySet<string> = new Set<string>();

export class ToolSearchEngine {
  private readonly docs: ToolDocument[] = [];
  private readonly invertedIndex = new Map<
    string,
    { docIndex: number; tf: number; weight: number }[]
  >();
  /** Sorted index keys for O(log V) prefix lookup instead of O(V) scan. */
  private readonly sortedKeys: string[];
  private readonly avgDocLength: number;
  private readonly docCount: number;
  private readonly domainOverrides?: ReadonlyMap<string, string>;
  private readonly domainScoreMultipliers?: ReadonlyMap<string, number>;
  private readonly toolScoreMultipliers?: ReadonlyMap<string, number>;

  /** Extension identity tag — included in query cache keys so extension
   *  reloads invalidate stale cached results. Set externally by the caller. */
  extensionEtag = '';

  /** Name → doc index for O(1) lookup during affinity expansion. */
  private readonly docNameIndex = new Map<string, number>();
  /** Prefix-group affinity graph: docIndex → neighbor edges. */
  private readonly affinityGraph: ReadonlyMap<number, ReadonlyArray<AffinityEdge>>;
  /**
   * Query result LRU cache. Full-path entries are versioned by the feedback
   * fold epoch. Recency and tier are replayed on hit.
   */
  private readonly queryCache: SearchResultCache;
  /**
   * Effective SEARCH_STEM_MODE captured at construction. doc.tokenSet is
   * stem-folded once at index time with this mode; including it in the cache
   * key prevents a post-switch query from replaying rankings computed under a
   * different mode. Exposed to the cache-key builder at search time.
   */
  private readonly stemMode: StemMode;
  /**
   * `SEARCH_STEM_DRIFT_THRESHOLD`, pinned at construction for the same reason as
   * `stemMode`: it shapes rankings, and `scripts/search-tune/stem-scan.ts` sets
   * it per variant before constructing each engine. Reading it inside the
   * per-document loop meant a parse per candidate per search.
   */
  private readonly stemDriftThreshold: number;
  /** Per-tool recency tracker for frequency / recency boosts. */
  private readonly recencyTracker = new Map<string, number>();

  // Extracted modules
  private readonly bm25Scorer: BM25ScorerImpl;
  private readonly intentBoost: IntentBoostImpl;
  private readonly reRanker: ReRanker;
  private readonly qualityTracker = new SearchQualityTracker();
  private readonly fusion: SearchFusion;
  private readonly resultProjector: SearchResultProjector;

  // ── Lookup tables & Cryptographic State (Mina / PLONK inspired) ──
  private readonly idfLookupTable: Float64Array;
  private readonly docNormTable: Float64Array;
  /** Lazily built on first getStateRoot() or getToolWitness() call. */
  private merkleTree: ToolMerkleTree | null = null;
  /** Canonical descriptors the state root commits to (schema included). */
  private readonly catalogDescriptors: readonly CatalogToolDescriptor[];

  /** Dynamic search strategy flags for ablation and DreamRSI counterfactual evaluation. */
  private strategyFlags: Required<SearchStrategyFlags> = {
    enableSynonyms: true,
    enableTypeSchema: true,
    enableOutOfDomainGating: true,
    enableScoreCalibration: true,
    enableMMR: true,
    enableWorkflowTransitions: true,
    enableBm25: true,
    enableExplicitMention: true,
    enableIntentBonusBands: true,
    enableTypoCorrection: true,
  };

  /**
   * Tokenise the doc-expansion scene phrases of one tool.
   *
   * sceneKeywords entries are natural-language PHRASES ("watch requests
   * live"). Their individual words must be indexed as tokens — indexing each
   * phrase string as a single token makes the whole expansion corpus
   * unreachable, because word-level query tokens can never equal a full
   * phrase string. Stop words are skipped, mirroring the description-token
   * treatment.
   */
  private tokeniseScenePhrases(phrases: readonly string[]): string[] {
    const tokens: string[] = [];
    for (const phrase of phrases) {
      for (const token of this.bm25Scorer.tokenise(phrase)) {
        if (QueryNormalizer.isStopWord(token)) continue;
        tokens.push(token);
      }
    }
    return tokens;
  }

  /**
   * Index one tool: build its document record and its inverted-index postings.
   *
   * Per-field weights decide how strongly a matched token counts: the tool
   * name outweighs the domain, which outweighs the description, which
   * outweighs the doc-expansion scene phrases.
   *
   * @returns the document length, for the corpus average.
   */
  private indexTool(
    tool: Tool,
    index: number,
    sceneKeywords: ReadonlyMap<string, readonly string[]> | undefined,
  ): number {
    const domain = this.domainOverrides?.get(tool.name) ?? getToolDomain(tool.name);
    const description = tool.description ?? '';
    const shortDescription = QueryNormalizer.extractShortDescription(description);

    const nameTokens = this.bm25Scorer.tokenise(tool.name);
    const nameTokenSet = new Set(nameTokens);
    const domainTokens = domain ? this.bm25Scorer.tokenise(domain) : [];
    const descTokens = this.bm25Scorer.tokenise(description);
    const paramTokens = QueryNormalizer.extractParamTokens(tool.inputSchema);
    const { paramNames, requiredParams } = QueryNormalizer.extractSchemaSignature(tool.inputSchema);

    const allTokens = [...nameTokens, ...domainTokens, ...descTokens, ...paramTokens];

    const toolScenePhrases = sceneKeywords?.get(tool.name) ?? [];
    const sceneTokens = this.tokeniseScenePhrases(toolScenePhrases);

    const doc: ToolDocument = {
      name: tool.name,
      domain,
      description,
      shortDescription,
      tokens: allTokens,
      length: allTokens.length,
      nameTokens,
      nameTokenSet,
      nameTokenCount: nameTokenSet.size,
      paramNames: new Set(paramNames),
      requiredParams: new Set(requiredParams),
      // The scene tokens belong to the document's vocabulary: the term-drift
      // penalty counts how many query words the candidate covers, and a tool
      // whose expansion phrases match the query must not look like it
      // covers nothing. Tokens are stem-normalised when SEARCH_STEM_MODE
      // enables the tokenSet wiring; off-mode indexes them verbatim.
      tokenSet: new Set(
        [...allTokens, ...sceneTokens].map((t) => foldTokenSetWithMode(t, this.stemMode)),
      ),
      scenePhrases: toolScenePhrases,
    };
    this.docs.push(doc);
    this.docNameIndex.set(tool.name, index);

    const termFreqs = new Map<string, { tf: number; weight: number }>();
    const addTokens = (tokens: readonly string[], weight: number, skipStopWords: boolean) => {
      for (const token of tokens) {
        if (skipStopWords && QueryNormalizer.isStopWord(token)) continue;
        const entry = termFreqs.get(token) ?? { tf: 0, weight: 0 };
        entry.tf++;
        entry.weight = Math.max(entry.weight, weight);
        termFreqs.set(token, entry);
      }
    };

    addTokens(nameTokens, SEARCH_NAME_TOKEN_WEIGHT, false);
    addTokens(domainTokens, SEARCH_DOMAIN_TOKEN_WEIGHT, false);
    addTokens(descTokens, SEARCH_DESC_TOKEN_WEIGHT, true);
    addTokens(paramTokens, SEARCH_PARAM_TOKEN_WEIGHT, false);
    addTokens(sceneTokens, SEARCH_SCENE_KEYWORD_WEIGHT, true);

    for (const [token, { tf, weight }] of termFreqs) {
      let postings = this.invertedIndex.get(token);
      if (!postings) {
        postings = [];
        this.invertedIndex.set(token, postings);
      }
      postings.push({ docIndex: index, tf, weight });
    }

    return doc.length;
  }

  constructor(
    tools?: Tool[],
    domainOverrides?: ReadonlyMap<string, string>,
    domainScoreMultipliers?: ReadonlyMap<string, number>,
    toolScoreMultipliers?: ReadonlyMap<string, number>,
    searchConfig?: SearchConfig,
    sceneKeywords?: ReadonlyMap<string, readonly string[]>,
    catalogDescriptors?: readonly CatalogToolDescriptor[],
  ) {
    const source = tools ?? allTools;
    // Pin the stem mode for the engine's lifetime. Both index-time doc.tokenSet
    // and query-time folding use this snapshot, and the cache key carries it,
    // so a mid-process SEARCH_STEM_MODE change can neither desync the two
    // sides nor replay rankings computed under the prior mode.
    this.stemMode = readStemMode();
    // Strict parse: the old parseInt accepted numeric prefixes ('2junk')
    // and negative/out-of-range values, silently overriding the measured
    // default. readEnvInteger rejects junk and out-of-range, falling back to 2.
    this.stemDriftThreshold = readEnvInteger('SEARCH_STEM_DRIFT_THRESHOLD', 2, {
      min: 0,
      max: 100,
    });
    // Construction-time only: a mid-process flip would change rankings while the
    // query cache key (and any external baseline) still assumes the old value.
    this.strategyFlags.enableWorkflowTransitions =
      searchConfig?.enableWorkflowTransitions !== false;
    this.strategyFlags.enableBm25 = searchConfig?.enableBm25 !== false;
    this.strategyFlags.enableExplicitMention = searchConfig?.enableExplicitMention !== false;
    this.strategyFlags.enableOutOfDomainGating = searchConfig?.enableOutOfDomainGating !== false;
    this.strategyFlags.enableScoreCalibration = searchConfig?.enableScoreCalibration !== false;
    this.strategyFlags.enableIntentBonusBands = searchConfig?.enableIntentBonusBands !== false;
    this.strategyFlags.enableTypoCorrection = searchConfig?.enableTypoCorrection !== false;
    this.strategyFlags.enableMMR = searchConfig?.enableMMR !== false;
    this.strategyFlags.enableSynonyms = searchConfig?.enableSynonyms !== false;
    this.strategyFlags.enableTypeSchema = searchConfig?.enableTypeSchema !== false;
    this.domainOverrides = domainOverrides;
    this.domainScoreMultipliers = domainScoreMultipliers;
    this.toolScoreMultipliers = toolScoreMultipliers;
    this.docCount = source.length;
    // The commitment covers the schema as well as the description. Callers that
    // already built descriptors (the production rebuild path) pass them in so
    // the snapshot they diff is byte-for-byte the one the root commits to.
    this.catalogDescriptors = catalogDescriptors
      ? [...catalogDescriptors]
      : buildCatalogDescriptors(source, this.buildDomainMap(source));

    // Initialize extracted modules
    this.bm25Scorer = new BM25ScorerImpl(searchConfig);
    this.intentBoost = new IntentBoostImpl(searchConfig?.intentToolBoostRules);

    let totalLength = 0;
    for (let i = 0; i < source.length; i++) {
      totalLength += this.indexTool(source[i]!, i, sceneKeywords);
    }

    this.avgDocLength = this.docCount > 0 ? totalLength / this.docCount : 1;
    this.sortedKeys = [...this.invertedIndex.keys()].toSorted();

    // ── Lookup tables (PLONK-style lookup argument precomputation) ──
    this.idfLookupTable = new Float64Array(this.docCount + 1);
    for (let df = 0; df <= this.docCount; df++) {
      this.idfLookupTable[df] = Math.log((this.docCount - df + 0.5) / (df + 0.5) + 1);
    }

    this.docNormTable = new Float64Array(this.docCount);
    const b = SEARCH_BM25_B;
    for (let i = 0; i < this.docCount; i++) {
      this.docNormTable[i] = 1 - b + b * (this.docs[i]!.length / this.avgDocLength);
    }

    // ── Re-ranker: build domain keywords from tool metadata (candidate tokens cached lazily) ──
    this.reRanker = new ReRanker();
    this.reRanker.buildFromTools(
      this.docs.map((d): ToolMetadata => ({
        name: d.name,
        domain: d.domain ?? '',
        description: d.description,
      })),
    );
    this.resultProjector = new SearchResultProjector({
      docs: this.docs,
      docNameIndex: this.docNameIndex,
      reRanker: this.reRanker,
      enableMMR: this.strategyFlags.enableMMR === true,
    });

    // ── Tool affinity graph (§4.1.4 dependency hull expansion) ──
    this.affinityGraph = buildAffinityGraph(this.docs);

    this.fusion = new SearchFusion({ docs: this.docs });

    // ── Query result cache (§4.3 CSAPC) ──
    this.queryCache = new SearchResultCache(SEARCH_QUERY_CACHE_CAPACITY);
  }

  /** Cached domain-word sets; a family name cannot discriminate inside the family. */
  private readonly domainNameTokens = new Map<string, ReadonlySet<string>>();

  private domainWords(domain: string | null): ReadonlySet<string> {
    if (!domain) return EMPTY_DOMAIN_WORDS;
    let words = this.domainNameTokens.get(domain);
    if (!words) {
      words = new Set(
        domain
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((part) => part.length > 0),
      );
      this.domainNameTokens.set(domain, words);
    }
    return words;
  }

  private buildDomainMap(tools: readonly Tool[]): Map<string, string | null> {
    const map = new Map<string, string | null>();
    for (const tool of tools) {
      map.set(tool.name, this.domainOverrides?.get(tool.name) ?? getToolDomain(tool.name));
    }
    return map;
  }

  /**
   * When the query is verbose, keep only the tokens with the highest IDF.
   * Rare tokens carry more signal; out-of-vocabulary tokens are noise.
   */
  private distillQueryTokens(queryTokens: string[]): string[] {
    // Always return a fresh array: the caller pushes synonym expansions into
    // the result, and an aliased reference would also mutate the caller's
    // contentTokens — inflating the confidence-floor query length (L=10 for a
    // 3-token query) and spuriously rejecting short queries.
    if (queryTokens.length <= 6) return [...queryTokens];
    const inVocab = queryTokens.filter((t) => this.invertedIndex.has(t));
    if (inVocab.length < 3) return [...queryTokens];
    const scored = inVocab.map((t) => {
      const df = this.invertedIndex.get(t)!.length;
      const idf = this.idfLookupTable[df] ?? 0;
      return { token: t, idf };
    });
    scored.sort((a, b) => b.idf - a.idf);
    const kept = new Set(scored.slice(0, 6).map((s) => s.token));
    return queryTokens.filter((t) => kept.has(t));
  }

  /**
   * Inflections of `sources` only, minus everything already scored.
   *
   * Used for corrections: the guess is about one word's spelling, so it earns
   * that word's plural/singular variant but not its synonym cloud — expanding
   * `interceptor`→`intercept` into fetch/xhr/api/request is how a corrected typo
   * turned into a ranking regression.
   */
  private inflectTokens(sources: readonly string[], alreadyScored: readonly string[]): string[] {
    const scored = new Set(alreadyScored);
    const inflected: string[] = [];
    for (const token of sources) {
      const variant = this.bm25Scorer.inflectQueryToken(token);
      if (!variant || scored.has(variant)) continue;
      scored.add(variant);
      inflected.push(variant);
    }
    return inflected;
  }

  /**
   * Correct query tokens absent from the inverted index to their nearest
   * catalog word. Returns only the substitutes: the original token stays in the
   * query, where it scores nothing, so the caller never has to undo this.
   *
   * Candidates are bounded twice — by the first character (the sorted key
   * array makes that a prefix range) and by length — so a correction costs a
   * scan over one letter's vocabulary rather than the whole index.
   */
  /**
   * Map each out-of-vocabulary token index to the word it probably meant.
   *
   * Indexed rather than just listed so the query text can be reconstructed with
   * the corrections in place: intent rules match words, and they must see
   * "navigate" when the user typed "nagivate".
   */
  private correctUnknownQueryTokens(tokens: readonly string[]): ReadonlyMap<number, string> {
    const corrected = new Map<number, string>();
    if (!this.strategyFlags.enableTypoCorrection) return corrected;
    const taken = new Set<string>();
    for (const [index, token] of tokens.entries()) {
      if (this.invertedIndex.has(token)) continue;
      const budget = correctionBudget(token.length);
      if (budget === 0) continue;
      const firstChar = token[0]!;
      const candidates: Array<{ token: string; df: number }> = [];
      for (const candidate of this.findPrefixMatches(firstChar)) {
        if (Math.abs(candidate.length - token.length) > budget) continue;
        const postings = this.invertedIndex.get(candidate);
        if (postings) candidates.push({ token: candidate, df: postings.length });
      }
      const pick = chooseCorrection(token, candidates, budget);
      if (pick !== null && !taken.has(pick) && !tokens.includes(pick)) {
        taken.add(pick);
        corrected.set(index, pick);
      }
    }
    return corrected;
  }

  /**
   * Rewrite the query with its typo corrections applied, leaving the rest of
   * the sentence intact for intent matching.
   */
  private correctQueryText(
    query: string,
    queryTokens: readonly string[],
    corrections: ReadonlyMap<number, string>,
  ): string {
    if (corrections.size === 0) return query;
    let text = query;
    for (const [index, pick] of corrections) {
      const typed = queryTokens[index];
      if (typed === undefined) continue;
      text = text.replace(new RegExp(`\\b${escapeRegexStr(typed)}\\b`, 'gi'), pick);
    }
    return text;
  }

  /**
   * If the query names a known tool and uses an invocation verb, return that
   * tool so it can be promoted to top-1. Probes the name index with the
   * query's n-grams instead of scanning every tool name.
   */
  private findExplicitToolMention(query: string): string | null {
    const lower = query.toLowerCase();
    const hasInvokeVerb = /(?:\b(?:call|use|run|invoke|execute)\b|调用|执行|使用|运行)/i.test(
      lower,
    );
    if (!hasInvokeVerb) return null;

    const wordCharIdent = /[a-z0-9_]/;
    const wordCharPlain = /[a-z0-9]/;
    const tokens = lower.split(/[^a-z0-9_]+/).filter((t) => t.length > 0);
    const maxN = Math.min(tokens.length, 5);

    let bestTool: string | null = null;
    let bestIdx = Number.POSITIVE_INFINITY;

    for (let n = 1; n <= maxN; n++) {
      for (let start = 0; start <= tokens.length - n; start++) {
        const candidate = tokens.slice(start, start + n).join('_');

        let idx = -1;
        if (this.docNameIndex.has(candidate)) {
          idx = findDelimitedIndex(lower, candidate, wordCharIdent);
          if (idx < 0 && n > 1) {
            idx = findDelimitedIndex(lower, candidate.replace(/_/g, '-'), wordCharPlain);
            if (idx < 0) {
              idx = findDelimitedIndex(lower, candidate.replace(/_/g, ' '), wordCharPlain);
            }
          }
        }
        if (idx < 0) continue;

        if (idx < bestIdx || (idx === bestIdx && candidate.length > (bestTool?.length ?? 0))) {
          bestTool = candidate;
          bestIdx = idx;
        }
      }
    }

    return bestTool;
  }

  /** Type-directed schema matching and long-query term drift penalty. */
  private applySchemaAndDriftAdjustments(
    doc: ToolDocument,
    queryTokens: string[],
    queryTokenSetSize: number,
    foldedQueryTokensForDrift: readonly string[] | null,
    queryNormalised: string,
    intentBonus: number,
    hasWorkflowImmunity = false,
  ): number {
    let multiplier = 1.0;

    let matchedParamCount = 0;
    let matchedRequiredCount = 0;
    for (const qt of queryTokens) {
      if (doc.requiredParams.has(qt)) {
        matchedRequiredCount++;
      } else if (doc.paramNames.has(qt)) {
        matchedParamCount++;
      }
    }
    if (
      this.strategyFlags.enableTypeSchema &&
      (matchedRequiredCount > 0 || matchedParamCount > 0)
    ) {
      const schemaBoost = 1.0 + matchedRequiredCount * 0.15 + matchedParamCount * 0.08;
      multiplier *= Math.min(schemaBoost, 1.4);
    }

    // Suppress term-drift penalty if candidate has contextual workflow transition immunity
    if (
      foldedQueryTokensForDrift !== null &&
      intentBonus <= 0 &&
      !hasWorkflowImmunity &&
      doc.name !== queryNormalised
    ) {
      let matchedContent = 0;
      for (const foldedToken of foldedQueryTokensForDrift) {
        if (doc.tokenSet.has(foldedToken)) matchedContent++;
      }
      // Threshold <=2 (not <=1): a candidate covering 2 of N>=4 query tokens
      // is usually on-topic too — the common failure is a name-token match on
      // one verb ("hook") dragging in unrelated hook-named tools while the
      // true match covers the full query at scene weight. Measured
      // (30-case holdout, 2026-11-14): <=1 -> 65.8 MRR, <=2 -> 79.9 with 10
      // cases improved and none regressed; <=3 -> 78.6 (worse, one regressed).
      // Stem modes shift the matchedContent distribution upward (folded
      // variants match more tokens), so the threshold is env-tunable for the
      // stem scan; the default keeps the measured <=2 behaviour.
      const driftThreshold = this.stemDriftThreshold;
      if (matchedContent <= driftThreshold) {
        multiplier *= Math.max(0.1, matchedContent / queryTokenSetSize);
      }
    }

    return multiplier;
  }

  private buildFoldedDriftTokens(queryTokenSet: ReadonlySet<string>): readonly string[] | null {
    if (!this.strategyFlags.enableOutOfDomainGating || queryTokenSet.size < 4) return null;
    return [...queryTokenSet].map((qt) => foldTokenSetWithMode(qt, this.stemMode));
  }

  /** Exact-name, coverage/precision, domain, category, and per-tool multipliers. */
  private applyLexicalScoreAdjustments(
    scores: Float64Array,
    query: string,
    queryTokens: string[],
    intentToolBonuses: Map<string, number>,
    categoryDomainBoosts: Map<string, number>,
    workflowBoosts?: ReadonlyMap<string, number>,
  ): void {
    const queryNormalised = query.toLowerCase().replace(/[\s-]+/g, '_');
    const queryTokenSet = new Set(queryTokens);
    // Folded to the boundary plural so "processes" names the `process` domain.
    const foldedQueryTokens = foldPluralTokens(queryTokens);
    // Pre-fold queryTokenSet once before the docCount loop instead of repeating
    // foldTokenSetWithMode(qt, this.stemMode) inside the per-document loop.
    const foldedQueryTokensForDrift = this.buildFoldedDriftTokens(queryTokenSet);

    for (let i = 0; i < this.docCount; i++) {
      const doc = this.docs[i]!;
      const intentBonus = intentToolBonuses.get(doc.name) ?? 0;
      if (scores[i]! <= 0 && intentBonus <= 0) continue;

      if (doc.name === queryNormalised) {
        scores[i]! *= SEARCH_EXACT_NAME_MATCH_MULTIPLIER;
        continue;
      }

      // A word that names the whole domain (`browser`, `network`) is shared by
      // every tool in it, so it says nothing about which one the user meant:
      // counting it let `browser_attach` borrow "browser" from the query and
      // outrank `page_set_viewport` on the mobile-emulation query.
      const domainWords = this.domainWords(doc.domain);
      let matchedCount = 0;
      for (const qt of queryTokens) {
        if (domainWords.has(qt)) continue;
        if (doc.nameTokenSet.has(qt)) matchedCount++;
      }
      if (matchedCount > 0 && doc.nameTokenCount > 0 && queryTokenSet.size > 0) {
        const coverage = matchedCount / doc.nameTokenCount;
        const precision = matchedCount / queryTokenSet.size;
        scores[i]! *= 1 + SEARCH_COVERAGE_PRECISION_FACTOR * coverage * precision;
      }

      const hasWorkflowImmunity = workflowBoosts !== undefined && workflowBoosts.has(doc.name);
      scores[i]! *= this.applySchemaAndDriftAdjustments(
        doc,
        queryTokens,
        queryTokenSet.size,
        foldedQueryTokensForDrift,
        queryNormalised,
        intentBonus,
        hasWorkflowImmunity,
      );

      if (matchesDomainName(this.domainWords(doc.domain), foldedQueryTokens)) {
        scores[i]! *= SEARCH_DOMAIN_MENTION_MULTIPLIER;
      }

      const domainMultiplier = doc.domain ? (this.domainScoreMultipliers?.get(doc.domain) ?? 1) : 1;
      if (domainMultiplier !== 1) scores[i]! *= domainMultiplier;

      if (doc.domain && categoryDomainBoosts.size > 0) {
        const categoryBoost = categoryDomainBoosts.get(doc.domain);
        if (categoryBoost !== undefined && categoryBoost > 1) scores[i]! *= categoryBoost;
      }

      const toolMultiplier = this.toolScoreMultipliers?.get(doc.name) ?? 1;
      if (toolMultiplier !== 1) scores[i]! *= toolMultiplier;
    }
  }

  /** Lift an explicitly named tool above everything else. */
  private promoteExplicitMention(scores: Float64Array, explicitToolMention: string | null): void {
    // Guarded here, not at the call site: the cached-replay path re-applies the
    // promotion from the pre-adjust snapshot, so one guard covers both.
    if (!this.strategyFlags.enableExplicitMention) return;
    if (!explicitToolMention) return;
    const explicitIdx = this.docNameIndex.get(explicitToolMention);
    if (explicitIdx === undefined) return;
    let maxScore = 0;
    for (let i = 0; i < this.docCount; i++) {
      if (scores[i]! > maxScore) maxScore = scores[i]!;
    }
    scores[explicitIdx]! += Math.max(1, maxScore + 1);
  }

  /**
   * Out-of-domain vocabulary specificity check:
   * If a multi-word query (>= 4 unique content words) has fewer than 30% of its content words
   * anywhere in the tool catalog, and neither an intent rule, a category profile,
   * nor an explicit tool mention applies, reject early to eliminate false-positive hallucinations.
   */
  private shouldRejectOutOfDomain(contentTokens: string[], query: string): boolean {
    // CJK characters arrive as one token each and never appear in the English
    // catalog, so they counted as "unknown vocabulary" for every Chinese query:
    // a 4-character query was rejected outright even when its alias-derived
    // English tokens (syscall, breakpoint, ...) matched tools exactly. The gate
    // asks whether the query speaks the catalog's language, so judge it on the
    // non-CJK tokens only.
    const uniqueContentTokens = [...new Set(contentTokens)].filter(
      (token) => !CJK_CHAR_TOKEN.test(token),
    );
    if (uniqueContentTokens.length < 4 || this.isExactNameQuery(query)) {
      return false;
    }
    const intentBonuses = this.intentBoost.resolveIntentToolBonuses(query);
    const catBoosts = this.bm25Scorer.detectQueryCategoryBoosts(query);
    if (
      intentBonuses.size > 0 ||
      catBoosts.size > 0 ||
      this.findExplicitToolMention(query) !== null
    ) {
      return false;
    }
    let inVocab = 0;
    let unknownCount = 0;
    for (const ct of uniqueContentTokens) {
      if (this.invertedIndex.has(ct)) {
        inVocab++;
      } else {
        const alt = QueryNormalizer.inflectWord(ct);
        if (alt && this.invertedIndex.has(alt)) {
          inVocab++;
        } else {
          unknownCount++;
        }
      }
    }
    return inVocab / uniqueContentTokens.length < 0.3 || unknownCount >= 4;
  }

  /**
   * Post-projection companion to the vocabulary gate.
   *
   * The early gate only sees the query; this one sees what actually won. It is
   * for queries whose object is mostly unknown but whose generic task verb
   * still matches a tool name ("summarize this PDF" -> `tls_keylog_summarize`).
   * Reject only when the query is at least one-third unknown AND the top hit
   * has no capability match (name, domain, parameter, or a capability synonym)
   * and no three independent non-generic query terms. Measured on 86
   * frontier/holdout positives (max 25% unknown) and 8 negatives (min 33%
   * unknown); the 3-token floor protects short typo queries such as
   * "nagivate page" and "capture everything".
   */
  private shouldRejectWeakOutOfDomainMatch(
    query: string,
    contentTokens: readonly string[],
    results: readonly ToolSearchResult[],
    intentToolBonuses: ReadonlyMap<string, number> | undefined,
    explicitToolMention: string | null,
  ): boolean {
    if (!this.strategyFlags.enableOutOfDomainGating || results.length === 0) return false;
    if (explicitToolMention || this.isExactNameQuery(query)) return false;
    if (intentToolBonuses && intentToolBonuses.size > 0) return false;

    const uniqueContentTokens = [...new Set(contentTokens)].filter(
      (token) => !CJK_CHAR_TOKEN.test(token),
    );
    if (uniqueContentTokens.length < 3) return false;
    if (this.countUnknownTokens(uniqueContentTokens) / uniqueContentTokens.length <= 0.3) {
      return false;
    }

    const top = results[0]!;
    const docIndex = this.docNameIndex.get(top.name);
    const doc = docIndex === undefined ? undefined : this.docs[docIndex];
    if (!doc) return true;
    if (this.hasCapabilityMatch(doc, uniqueContentTokens)) return false;
    return this.countDescriptionMatches(doc, uniqueContentTokens) < 3;
  }

  /** Unknown content tokens, with the same inflection fallback the early gate uses. */
  private countUnknownTokens(tokens: readonly string[]): number {
    let unknown = 0;
    for (const token of tokens) {
      if (this.invertedIndex.has(token)) continue;
      const inflected = QueryNormalizer.inflectWord(token);
      if (!inflected || !this.invertedIndex.has(inflected)) unknown++;
    }
    return unknown;
  }

  private isGenericTaskToken(token: string): boolean {
    const folded = foldTokenSetWithMode(token, this.stemMode);
    return GENERIC_TASK_TOKENS.has(token) || GENERIC_TASK_TOKENS.has(folded);
  }

  private hasCapabilityMatch(doc: ToolDocument, uniqueContentTokens: readonly string[]): boolean {
    // Synonyms are part of the engine's lexical vocabulary: "plugins" is an
    // unknown surface form but expands to `extension`, which names the hit.
    // They only establish a capability match; the unknown ratio stays raw so a
    // synonym cloud cannot mask an out-of-domain object. Generic verbs are not
    // expanded: "next" -> "step" must not rescue `debugger_step`.
    const expandableTokens = uniqueContentTokens.filter((token) => !this.isGenericTaskToken(token));
    const capabilityTokens = new Set([
      ...uniqueContentTokens,
      ...(expandableTokens.length > 0
        ? this.bm25Scorer.tokenise(expandableTokens.join(' '), { expandSynonyms: true })
        : []),
    ]);
    for (const token of capabilityTokens) {
      const folded = foldTokenSetWithMode(token, this.stemMode);
      if (!doc.tokenSet.has(folded) || this.isGenericTaskToken(token)) continue;
      // The capability must belong to THIS hit, not merely exist somewhere in
      // the catalog: `snapshot_create` matching the query word "request" does
      // not make it a request tool.
      if (doc.nameTokenSet.has(token) || doc.nameTokenSet.has(folded)) return true;
      if (this.domainWords(doc.domain).has(token) || this.domainWords(doc.domain).has(folded)) {
        return true;
      }
      if (doc.paramNames.has(token) || doc.paramNames.has(folded)) return true;
    }
    return false;
  }

  /**
   * Sparse catalogs may carry no schema and no capability word in the name
   * (the curated fixture's sourcemap_lookup is one): three independent
   * non-generic query terms in the document are enough evidence. Two are not
   * — "create a GitHub pull request" matches `git` + `request` on
   * snapshot_create and must still be rejected.
   */
  private countDescriptionMatches(doc: ToolDocument, tokens: readonly string[]): number {
    let matches = 0;
    for (const token of tokens) {
      const folded = foldTokenSetWithMode(token, this.stemMode);
      if (!doc.tokenSet.has(folded) || this.isGenericTaskToken(token)) continue;
      matches++;
    }
    return matches;
  }

  private scoreLexicalQueryTokens(
    queryTokens: readonly string[],
    scores: Float64Array,
    weight = 1,
  ): void {
    for (const qToken of queryTokens) {
      this.scoreToken(qToken, scores, weight);
      if (qToken.length >= 3) {
        const prefixMatches = this.findPrefixMatches(qToken);
        for (const indexToken of prefixMatches) {
          if (indexToken !== qToken) {
            const postings = this.invertedIndex.get(indexToken);
            if (postings) {
              this.scorePostings(
                postings,
                this.docCount,
                scores,
                SEARCH_PREFIX_MATCH_MULTIPLIER * weight,
              );
            }
          }
        }
      }
    }
  }

  private executeQuickPathSearch(
    query: string,
    queryTokens: string[],
    topK: number,
    activeToolNames?: ReadonlySet<string>,
    visibleDomains?: ReadonlySet<string>,
    profile?: ToolProfile,
    searchId?: string,
  ): {
    quickResults: ToolSearchResult[];
    preAdjust: Array<[number, number]>;
    quickLatencyMs: number;
  } {
    const quickStartMs = performance.now();
    const scores = this.quickPathSearch(query, queryTokens);
    const preAdjust = capturePositiveScores(scores);
    const { results: quickResults } = this.projectScores(
      scores,
      'quick',
      query,
      topK,
      activeToolNames,
      visibleDomains,
      profile,
      null,
    );
    this.qualityTracker.recordSearch(
      query,
      quickResults.map((r) => r.name),
      quickResults.map((r) => r.score),
      performance.now() - quickStartMs,
      { id: searchId },
    );
    const quickLatencyMs = Math.round(performance.now() - quickStartMs);
    return { quickResults, preAdjust, quickLatencyMs };
  }

  async search(
    query: string,
    topK = 10,
    activeToolNames?: ReadonlySet<string>,
    visibleDomains?: ReadonlySet<string>,
    profile?: ToolProfile,
  ): Promise<ToolSearchResult[]> {
    const searchStartTime = performance.now();
    const searchId = randomUUID();

    // ── search.query telemetry span ──
    const instrumentation = getGlobalInstrumentation();
    // The session that issued the search: same key and same resolution as
    // tool.execute's, which is what makes "searched -> adopted -> succeeded"
    // expressible per SESSION rather than only per query id. Null in tests and
    // in any path with no request scope — an absent attribute is honest,
    // `session.id: "undefined"` would poison the column.
    const requestSessionId = getToolRequestContext()?.sessionId;
    // Every `search_queries_total` datapoint carries the same redacted text as
    // the span: the counter is what lands in the D1 `metrics` table at volume
    // (~65k rows over the production window so far, vs 214 span rows — the
    // span stream is sampled by quota, the counter is not), so without it the
    // query corpus a reranker could be trained on simply does not exist. The
    // worker folds non-standard attrs into `extra_json` at ingest, so this
    // costs bytes per row and zero extra rows. Paired with `search_latency_ms`
    // by full-attrs hash, so the attribute MUST also ride the latency half.
    const queryText = redactQueryText(query);
    const queryAttrs = {
      'search.query_text': queryText,
      'search.id': searchId,
      ...(requestSessionId ? { 'session.id': requestSessionId } : {}),
    };
    const telemetrySpan = instrumentation.startSpan(SpanNames.searchQuery, {
      'search.query_text': queryText,
      'search.query_length': query.length,
      'search.top_k': topK,
      'search.id': searchId,
      ...(requestSessionId ? { 'session.id': requestSessionId } : {}),
    });
    const stages = createStageTimings();

    try {
      // Cache lookup BEFORE tokenization, filtering, and typo correction:
      // entries are only written after passing every deterministic query gate,
      // so a hit on the same engine skips tokenization, Float64Array replay,
      // and ReRanker when the projection signature matches.
      const activeToolFingerprint =
        this.strategyFlags.enableWorkflowTransitions && activeToolNames && activeToolNames.size > 0
          ? [...activeToolNames].toSorted().join(',')
          : '';
      const cacheKey = buildSearchCacheKey({
        query,
        extensionEtag: this.extensionEtag,
        stemMode: this.stemMode,
        activeToolFingerprint,
      });
      const cached = this.queryCache.get(cacheKey);
      stages.mark('cache_lookup');
      if (cached) {
        const results = this.replayCached(
          cached,
          query,
          topK,
          activeToolNames,
          visibleDomains,
          profile,
        );
        telemetrySpan.end({
          'search.cache_hit': true,
          'search.result_count': results.length,
          'search.latency_ms': Math.round(performance.now() - searchStartTime),
          ...(results.length > 0
            ? {
                'search.topk': results
                  .slice(0, SEARCH_TOPK_ATTR_LIMIT)
                  .map((result) => result.name)
                  .join(','),
              }
            : {}),
          ...stages.attrs(),
        });
        instrumentation.emitMetric(MetricNames.searchQueriesTotal, 1, 'counter', {
          outcome: 'cache_hit',
          ...queryAttrs,
        });
        return results;
      }

      // Tokenise without synonyms first, filter stop words, then keep only the most informative.
      const rawTokens = this.bm25Scorer.tokenise(query);
      const contentTokens = QueryNormalizer.filterQueryStopwords(rawTokens);
      stages.mark('tokenize');
      if (contentTokens.length === 0) {
        telemetrySpan.end({ 'search.result_count': 0, ...stages.attrs() });
        instrumentation.emitMetric(MetricNames.searchQueriesTotal, 1, 'counter', {
          outcome: 'empty_query',
          ...queryAttrs,
        });
        return [];
      }

      // Degenerate-probe gate: a pure-stopword query (e.g. "a") survives the
      // filter only through the keep-original-tokens fallback, and any query
      // whose content-token count sits below the configured minimum carries too
      // little retrievable intent to rank meaningfully. Quick-path (exact
      // tool-name) queries are exempt.
      if (
        SEARCH_MIN_CONTENT_TOKENS > 0 &&
        !this.isExactNameQuery(query) &&
        contentTokens.length < SEARCH_MIN_CONTENT_TOKENS
      ) {
        telemetrySpan.end({ 'search.result_count': 0, ...stages.attrs() });
        instrumentation.emitMetric(MetricNames.searchQueriesTotal, 1, 'counter', {
          outcome: 'degenerate_probe',
          ...queryAttrs,
        });
        return [];
      }

      if (
        this.strategyFlags.enableOutOfDomainGating &&
        this.shouldRejectOutOfDomain(contentTokens, query)
      ) {
        const latencyMs = performance.now() - searchStartTime;
        telemetrySpan.end({
          'search.result_count': 0,
          'search.latency_ms': Math.round(latencyMs),
          ...stages.attrs(),
        });
        instrumentation.emitMetric(MetricNames.searchQueriesTotal, 1, 'counter', {
          outcome: 'out_of_domain_vocab_rejection',
          ...queryAttrs,
        });
        return [];
      }

      const queryTokens = this.distillQueryTokens(contentTokens);
      // A word the catalog does not contain contributes nothing, so a typo lets
      // the remaining words decide the ranking on their own. Corrections are a
      // guess about what the user meant, so they are scored at a discount and
      // stay out of `queryTokens` (which drives the name-coverage bonus).
      const corrections = this.correctUnknownQueryTokens(queryTokens);
      const correctedTokens = [...corrections.values()];
      if (queryTokens.length === 0) {
        telemetrySpan.end({ 'search.result_count': 0, ...stages.attrs() });
        instrumentation.emitMetric(MetricNames.searchQueriesTotal, 1, 'counter', {
          outcome: 'empty_query',
          ...queryAttrs,
        });
        return [];
      }
      stages.mark('filters');

      // Exact tool names skip RRF and the full scoring pipeline. A single
      // token does not: intent and affinity still have to run.
      if (SEARCH_SELF_RAG_ENABLED && this.isExactNameQuery(query)) {
        const { quickResults, preAdjust, quickLatencyMs } = this.executeQuickPathSearch(
          query,
          queryTokens,
          topK,
          activeToolNames,
          visibleDomains,
          profile,
          searchId,
        );
        stages.mark('quick_path');
        telemetrySpan.end({
          'search.quick_path': true,
          'search.result_count': quickResults.length,
          'search.latency_ms': quickLatencyMs,
          ...(quickResults.length > 0
            ? {
                'search.topk': quickResults
                  .slice(0, SEARCH_TOPK_ATTR_LIMIT)
                  .map((result) => result.name)
                  .join(','),
              }
            : {}),
          ...stages.attrs(),
        });
        instrumentation.emitMetric(MetricNames.searchQueriesTotal, 1, 'counter', {
          outcome: 'quick_path',
          ...queryAttrs,
        });
        instrumentation.emitMetric(MetricNames.searchLatencyMs, quickLatencyMs, 'histogram', {
          outcome: 'quick_path',
          // Fold pairing is a full-attrs hash: the latency half must mirror
          // queryAttrs or the counter pairs with nothing and one search
          // becomes two rows.
          ...queryAttrs,
        });
        this.writeCache(cacheKey, 'quick', preAdjust, undefined, contentTokens, {
          topK,
          profile,
          visibleDomains,
          activeToolNames,
          results: quickResults,
        });
        return quickResults;
      }

      // Shorthand and abbreviation token set for selective expansion on long queries
      const explicitToolMention = this.findExplicitToolMention(query);
      // Intent rules see the words the user meant, not the ones they typed:
      // "nagivate page" must reach the same rule as "navigate page". The query
      // string is rewritten in place rather than rebuilt from tokens, because
      // the rules are written against sentence words (`who called`) that
      // distillation drops.
      const intentToolBonuses = mergeIntentToolBonuses(
        this.intentBoost.resolveIntentToolBonuses(query),
        this.intentBoost.resolveIntentToolBonuses(
          this.correctQueryText(query, queryTokens, corrections),
        ),
      );
      stages.mark('intent');
      return this.runFullSearchPipeline({
        cacheKey,
        query,
        contentTokens,
        queryTokens,
        correctedTokens,
        topK,
        activeToolNames,
        visibleDomains,
        profile,
        explicitToolMention,
        intentToolBonuses,
        searchStartTime,
        telemetrySpan,
        searchId,
        queryAttrs,
        stages,
      });
    } catch (error) {
      // Never leak the span on a pipeline failure (fusion / re-rank / tracker).
      telemetrySpan.end({ 'search.result_count': 0, ...stages.attrs() });
      throw error;
    }
  }

  /**
   * Full scoring pipeline: selective synonym expansion -> BM25 + RRF fusion ->
   * lexical adjustments -> graph expansion -> projection -> calibration floor
   * -> quality tracking. Extracted from {@link search} so the orchestrator
   * stays under the complexity gate; pure code motion, no behavior change.
   */
  // ── Full-search pipeline: declarative stage array (see FullSearchPipeline.ts) ──
  //
  // Built once per engine instance; each entry closes over `this` and delegates
  // to a private stage method. The runner (runFullSearchStages) walks it in
  // order, closes every stage's mark window and centralises gate telemetry.
  private readonly fullSearchPipeline: readonly FullSearchStage[] = [
    { name: 'synonyms', mark: 'always', run: (state) => this.stageSynonyms(state) },
    { name: 'bm25', mark: 'always', run: (state) => this.stageBm25(state) },
    { name: 'fusion', mark: 'always', run: (state) => this.stageFusion(state) },
    { name: 'relevance_gate', mark: 'never', run: (state) => this.stageRelevanceGate(state) },
    { name: 'boosts', mark: 'always', run: (state) => this.stageBoosts(state) },
    { name: 'expansion', mark: 'always', run: (state) => this.stageExpansion(state) },
    { name: 'workflow_boost', mark: 'always', run: (state) => this.stageWorkflowBoost(state) },
    { name: 'project', mark: 'always', run: (state) => this.stageProject(state) },
    { name: 'weak_match_floor', mark: 'fire', run: (state) => this.stageWeakMatchGate(state) },
    { name: 'confidence_floor', mark: 'always', run: (state) => this.stageConfidenceGate(state) },
    { name: 'cache_write', mark: 'always', run: (state) => this.stageCacheWrite(state) },
    { name: 'quality', mark: 'never', run: (state) => this.stageQuality(state) },
  ];

  /**
   * Full retrieval path: synonyms -> bm25 -> fusion -> relevance gate ->
   * boosts -> graph expansion -> workflow boosts -> projection ->
   * weak-match / confidence gates -> cache write -> quality tracking.
   * The stage bodies live in the private `stage*` methods below; this method
   * only builds the per-search state and runs the declarative stage array.
   */
  private async runFullSearchPipeline(args: {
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
    queryAttrs: Record<string, string>;
    stages: StageTimings;
  }): Promise<ToolSearchResult[]> {
    const state = createFullSearchState(args, this.docCount);
    return runFullSearchStages(this.fullSearchPipeline, state);
  }

  private stageSynonyms(state: FullSearchPipelineState): FullSearchStageResult {
    let expansionTokens: string[] = [];
    if (this.strategyFlags.enableSynonyms) {
      const tokensToExpand =
        state.contentTokens.length >= 4
          ? state.queryTokens.filter((t) => ALWAYS_EXPAND_TOKENS.has(t.toLowerCase()))
          : state.queryTokens;

      if (tokensToExpand.length > 0) {
        const seen = new Set(state.queryTokens);
        expansionTokens = this.bm25Scorer
          .tokenise(tokensToExpand.join(' '), { expandSynonyms: true })
          .filter((t) => {
            if (seen.has(t)) return false;
            seen.add(t);
            return true;
          });
      }
    }
    state.expansionTokens = expansionTokens;
    return null;
  }

  private stageBm25(state: FullSearchPipelineState): FullSearchStageResult {
    // Corrections are inferred, not typed: they are scored at a discount and
    // stay out of `queryTokens`, which drives the name-coverage bonus.
    // (Computed inside the bm25 mark window, exactly as in the original layout.)
    if (this.strategyFlags.enableSynonyms) {
      state.correctedExpansions = this.inflectTokens(state.correctedTokens, state.queryTokens);
    }

    const scores = state.scores;
    this.scoreLexicalQueryTokens(state.queryTokens, scores);
    this.scoreLexicalQueryTokens(state.expansionTokens, scores);
    this.scoreLexicalQueryTokens(state.correctedTokens, scores, SEARCH_TYPO_CORRECTION_WEIGHT);
    this.scoreLexicalQueryTokens(state.correctedExpansions, scores, SEARCH_TYPO_CORRECTION_WEIGHT);
    return null;
  }

  private stageFusion(state: FullSearchPipelineState): FullSearchStageResult {
    // ── RRF fusion (rank-normalises BM25 onto the boost magnitude scale) ──
    const { topBm25Score, hasSignal } = this.fusion.apply(state.scores);
    state.topBm25Score = topBm25Score;
    state.hasSignal = hasSignal;
    return null;
  }

  private stageRelevanceGate(state: FullSearchPipelineState): FullSearchStageResult {
    // ── Relevance Confidence Gate ──
    if (
      !state.hasSignal &&
      state.intentToolBonuses.size === 0 &&
      state.explicitToolMention === null
    ) {
      return 'no_match_relevance_gate';
    }
    return null;
  }

  private stageBoosts(state: FullSearchPipelineState): FullSearchStageResult {
    // ── Session workflow transition boost (Industrial Swing/ItemCF inspired) ──
    state.workflowBoosts =
      this.strategyFlags.enableWorkflowTransitions &&
      state.activeToolNames &&
      state.activeToolNames.size > 0
        ? WorkflowTransitionGraph.getTransitionBoosts(state.activeToolNames)
        : undefined;

    // ── Query category adaptive domain weights (§4.1.3 task-type encoding) ──
    const categoryDomainBoosts = this.bm25Scorer.detectQueryCategoryBoosts(state.query);
    this.applyLexicalScoreAdjustments(
      state.scores,
      state.query,
      state.queryTokens,
      state.intentToolBonuses,
      categoryDomainBoosts,
      state.workflowBoosts,
    );

    // Applied BEFORE graph expansion so intent-targeted tools contribute
    // to affinity / domain-hub expansion, preventing zero-score dead zone.
    this.applyIntentBonusBand(state.scores, state.intentToolBonuses);
    return null;
  }

  private stageExpansion(state: FullSearchPipelineState): FullSearchStageResult {
    // ── Graph expansion: affinity + domain hub (§4.1.4) ──
    this.applyGraphExpansion(state.scores);
    return null;
  }

  private stageWorkflowBoost(state: FullSearchPipelineState): FullSearchStageResult {
    // ── Apply contextual workflow boosts to scoring vector ──
    const workflowBoosts = state.workflowBoosts;
    if (workflowBoosts && workflowBoosts.size > 0) {
      const scores = state.scores;
      for (let i = 0; i < this.docCount; i++) {
        if (scores[i]! > 0) {
          const boost = workflowBoosts.get(this.docs[i]!.name);
          if (boost !== undefined) scores[i]! *= boost;
        }
      }
    }
    return null;
  }

  private stageProject(state: FullSearchPipelineState): FullSearchStageResult {
    state.preAdjust = capturePositiveScores(state.scores);
    const { results, headRetrievalScore } = this.projectScores(
      state.scores,
      'full',
      state.query,
      state.topK,
      state.activeToolNames,
      state.visibleDomains,
      state.profile,
      state.explicitToolMention,
      state.intentToolBonuses,
    );
    state.results = results;
    state.headRetrievalScore = headRetrievalScore;
    return null;
  }

  private stageWeakMatchGate(state: FullSearchPipelineState): FullSearchStageResult {
    // A generic task verb can still match a tool name while the query's object
    // is absent from the catalog. Reject only when the top hit has no
    // capability-name match; see shouldRejectWeakOutOfDomainMatch.
    if (
      this.shouldRejectWeakOutOfDomainMatch(
        state.query,
        state.contentTokens,
        state.results,
        state.intentToolBonuses,
        state.explicitToolMention,
      )
    ) {
      return 'out_of_domain_weak_match';
    }
    return null;
  }

  private stageConfidenceGate(state: FullSearchPipelineState): FullSearchStageResult {
    // Calibrated Relevance Confidence Floor (Platt / Sigmoid calibrated):
    // If no explicit tool was mentioned, no intent rules fired,
    // and the top candidate fails the query-length adaptive confidence floor,
    // treat as out-of-domain noise and reject.
    if (
      this.strategyFlags.enableScoreCalibration &&
      state.explicitToolMention === null &&
      state.intentToolBonuses.size === 0 &&
      state.results.length > 0 &&
      !ScoreCalibrator.isConfidentMatch(state.headRetrievalScore, state.contentTokens.length)
    ) {
      return 'below_confidence_floor';
    }
    return null;
  }

  private stageCacheWrite(state: FullSearchPipelineState): FullSearchStageResult {
    this.writeCache(
      state.cacheKey,
      'full',
      state.preAdjust,
      state.intentToolBonuses,
      state.contentTokens,
      {
        topK: state.topK,
        profile: state.profile,
        visibleDomains: state.visibleDomains,
        activeToolNames: state.activeToolNames,
        results: state.results,
      },
    );
    return null;
  }

  private stageQuality(state: FullSearchPipelineState): FullSearchStageResult {
    // ── Search quality tracking ──
    const results = state.results;
    const latencyMs = performance.now() - state.searchStartTime;
    state.telemetrySpan.end({
      'search.quick_path': false,
      'search.result_count': results.length,
      'search.latency_ms': Math.round(latencyMs),
      ...(state.topBm25Score > 0
        ? { 'search.bm25_top_score': Math.round(state.topBm25Score * 1000) / 1000 }
        : {}),
      ...(results.length > 0
        ? {
            'search.topk': results
              .slice(0, SEARCH_TOPK_ATTR_LIMIT)
              .map((result) => result.name)
              .join(','),
          }
        : {}),
      ...state.stages.attrs(),
    });
    const instrumentation = getGlobalInstrumentation();
    instrumentation.emitMetric(MetricNames.searchQueriesTotal, 1, 'counter', {
      outcome: 'full_path_lexical',
      ...state.queryAttrs,
    });
    instrumentation.emitMetric(MetricNames.searchLatencyMs, Math.round(latencyMs), 'histogram', {
      outcome: 'full_path_lexical',
      // Fold pairing is a full-attrs hash — mirror the counter exactly.
      ...state.queryAttrs,
    });
    this.qualityTracker.recordSearch(
      state.query,
      results.map((r) => r.name),
      results.map((r) => r.score),
      latencyMs,
      { bm25TopScore: state.topBm25Score, id: state.searchId },
    );
    return null;
  }

  private replayCached(
    entry: CachedSearchEntry,
    query: string,
    topK: number,
    activeToolNames: ReadonlySet<string> | undefined,
    visibleDomains: ReadonlySet<string> | undefined,
    profile: ToolProfile | undefined,
  ): ToolSearchResult[] {
    const sessionFocused = Boolean(activeToolNames && activeToolNames.size > 0);
    const recencyInactive = this.recencyTracker.size === 0 || SEARCH_RECENCY_MAX_BOOST <= 0;
    if (
      recencyInactive &&
      entry.projected &&
      entry.projected.topK === topK &&
      entry.projected.profile === profile &&
      entry.projected.sessionFocused === sessionFocused &&
      setsEqual(entry.projected.visibleDomains, visibleDomains)
    ) {
      return entry.projected.results.map((item) => ({
        ...item,
        isActive: activeToolNames ? activeToolNames.has(item.name) : false,
      }));
    }

    const scores = materializeScores(entry.preAdjust, this.docCount);
    const explicit = entry.kind === 'full' ? this.findExplicitToolMention(query) : null;
    const intentToolBonuses = entry.intentBonuses ? new Map(entry.intentBonuses) : undefined;
    const { results } = this.projectScores(
      scores,
      entry.kind,
      query,
      topK,
      activeToolNames,
      visibleDomains,
      profile,
      explicit,
      intentToolBonuses,
    );
    const contentTokens =
      entry.contentTokens ?? QueryNormalizer.filterQueryStopwords(this.bm25Scorer.tokenise(query));
    if (
      this.shouldRejectWeakOutOfDomainMatch(
        query,
        contentTokens,
        results,
        intentToolBonuses,
        explicit,
      )
    ) {
      return [];
    }
    if (recencyInactive) {
      entry.projected = {
        topK,
        profile,
        visibleDomains: visibleDomains ? new Set(visibleDomains) : undefined,
        sessionFocused,
        results: results.map((item) => ({ ...item })),
      };
    }
    return results;
  }

  private projectScores(
    scores: Float64Array,
    kind: 'quick' | 'full',
    query: string,
    topK: number,
    activeToolNames: ReadonlySet<string> | undefined,
    visibleDomains: ReadonlySet<string> | undefined,
    profile: ToolProfile | undefined,
    explicitToolMention: string | null,
    intentToolBonuses?: ReadonlyMap<string, number>,
  ): ProjectedSearchResults {
    if (kind === 'full') this.applyRecencyBoost(scores);
    this.applyTierPenalty(scores, visibleDomains, profile);
    if (kind === 'full') this.promoteExplicitMention(scores, explicitToolMention);
    const ranked = this.resultProjector.collect(scores, activeToolNames, topK);
    if (kind === 'quick') {
      // Quick-path results are already in retrieval-score order (no rerank).
      // A short candidate list already fits the budget: there is no tail to
      // cut, and dropping its last hits would hide affinity/hub neighbors the
      // expansion stage deliberately surfaced.
      const results =
        ranked.length < topK
          ? ranked
          : trimRankedResults(ranked, (result) => result.score, {
              ratio: SEARCH_RESULT_SCORE_RATIO,
              keepAtLeast: SEARCH_RESULT_MIN_COUNT,
              cliffGap: SEARCH_RESULT_CLIFF_GAP,
              cliffTailRatio: SEARCH_RESULT_CLIFF_TAIL_RATIO,
            });
      const topScore = results[0]?.score ?? 0;
      if (topScore <= 0) return { results, headRetrievalScore: 0 };
      // No blended score exists without the re-rank stage; top-normalise so the
      // public score keeps the same [0,1] contract and relative ordering.
      return {
        results: results.map((result) => ({
          ...result,
          score: Math.round((result.score / topScore) * 10000) / 10000,
        })),
        headRetrievalScore: topScore,
      };
    }

    // Preserve the retrieval score of the ranked head: the calibrated
    // confidence gate is trained on the raw retrieval scale, not the [0,1]
    // blended score that ships in the response.
    const retrievalScores = new Map(ranked.map((result) => [result.name, result.score] as const));
    const reRanked = this.resultProjector.rerank(query, ranked, activeToolNames);
    // The pin is part of the bonus mechanism. With the band switched off, an
    // ablation run must not see a rule-shaped reorder either; routed tools keep
    // their rerank positions.
    const intentPinning = this.strategyFlags.enableIntentBonusBands && intentToolBonuses;
    const pinned = intentPinning ? pinIntentRoutedResults(reRanked, intentPinning) : reRanked;

    const protectedNames = new Set<string>();
    if (explicitToolMention) protectedNames.add(explicitToolMention);
    if (intentPinning) {
      for (const [name, bonus] of intentPinning) {
        if (bonus > 0) protectedNames.add(name);
      }
    }
    const results = enforceNonIncreasingScores(
      ranked.length < topK
        ? pinned
        : trimRankedResults(pinned, (result) => result.score, {
            ratio: SEARCH_RESULT_SCORE_RATIO,
            keepAtLeast: SEARCH_RESULT_MIN_COUNT,
            protectedNames,
            cliffGap: SEARCH_RESULT_CLIFF_GAP,
            cliffTailRatio: SEARCH_RESULT_CLIFF_TAIL_RATIO,
          }),
    );
    const head = results[0];
    return {
      results,
      headRetrievalScore: head ? (retrievalScores.get(head.name) ?? 0) : 0,
    };
  }
  private writeCache(
    cacheKey: string,
    kind: 'quick' | 'full',
    preAdjust: Array<[number, number]>,
    intentBonuses?: ReadonlyMap<string, number>,
    contentTokens?: readonly string[],
    projection?: {
      topK: number;
      profile: ToolProfile | undefined;
      visibleDomains: ReadonlySet<string> | undefined;
      activeToolNames: ReadonlySet<string> | undefined;
      results: readonly ToolSearchResult[];
    },
  ): void {
    const recencyInactive = this.recencyTracker.size === 0 || SEARCH_RECENCY_MAX_BOOST <= 0;
    this.queryCache.set(cacheKey, {
      kind,
      preAdjust,
      ...(intentBonuses && intentBonuses.size > 0 ? { intentBonuses: [...intentBonuses] } : {}),
      ...(contentTokens ? { contentTokens } : {}),
      ...(recencyInactive && projection
        ? {
            projected: {
              topK: projection.topK,
              profile: projection.profile,
              visibleDomains: projection.visibleDomains
                ? new Set(projection.visibleDomains)
                : undefined,
              sessionFocused: Boolean(
                projection.activeToolNames && projection.activeToolNames.size > 0,
              ),
              results: projection.results.map((item) => ({ ...item })),
            },
          }
        : {}),
    });
  }
  /** Exact tool-name queries are the only rank-preserving skip of RRF. */
  private isExactNameQuery(rawQuery: string): boolean {
    const normalised = rawQuery.toLowerCase().replace(/[\s-]+/g, '_');
    return this.docNameIndex.has(normalised);
  }

  /** BM25 + exact-name multiplier. Tier is applied later so a cache hit can replay a different profile. */
  private quickPathSearch(query: string, queryTokens: string[]): Float64Array {
    const scores = new Float64Array(this.docCount);

    for (const qToken of queryTokens) {
      this.scoreToken(qToken, scores);
      if (qToken.length >= 3) {
        const prefixMatches = this.findPrefixMatches(qToken);
        for (const indexToken of prefixMatches) {
          if (indexToken !== qToken) {
            const postings = this.invertedIndex.get(indexToken);
            if (postings) {
              this.scorePostings(postings, this.docCount, scores, SEARCH_PREFIX_MATCH_MULTIPLIER);
            }
          }
        }
      }
    }

    const queryNormalised = query.toLowerCase().replace(/[\s-]+/g, '_');
    if (this.docNameIndex.has(queryNormalised)) {
      const idx = this.docNameIndex.get(queryNormalised)!;
      scores[idx]! *= SEARCH_EXACT_NAME_MATCH_MULTIPLIER;
    }

    return scores;
  }

  /**
   * Apply recency / frequency boost: tools invoked within the configured
   * window receive a log-scaled bonus proportional to how recent the hit
   * was. Helps surface user-preferred tools for repeat queries without
   * overwhelming the lexical signals.
   */
  private applyRecencyBoost(scores: Float64Array): void {
    if (SEARCH_RECENCY_MAX_BOOST <= 0 || this.recencyTracker.size === 0) {
      return;
    }
    const windowMs = SEARCH_RECENCY_WINDOW_MS;
    if (windowMs <= 0) return;
    const now = Date.now();
    const base = SEARCH_RECENCY_MAX_BOOST;

    for (const [name, lastUsedMs] of this.recencyTracker) {
      const age = now - lastUsedMs;
      if (age < 0 || age > windowMs) continue;
      const docIdx = this.docNameIndex.get(name);
      if (docIdx === undefined) continue;
      if (scores[docIdx]! <= 0) continue;
      const freshness = 1 - age / windowMs; // 1 = just used, 0 = at window edge
      const multiplier = 1 + base * freshness;
      scores[docIdx]! *= multiplier;
    }
  }

  /**
   * Downweight tools whose domain is not visible under the caller's profile
   * tier. The penalty is a soft multiplier in [0, 1]; 1 disables the feature.
   * Tools without a resolved domain are left untouched.
   *
   * When visibleDomains is empty (search tier with no base domains), we still
   * apply the penalty but clamp scores to a small epsilon so results remain
   * discoverable — the search → auto-activate pipeline requires results to exist.
   */
  private applyTierPenalty(
    scores: Float64Array,
    visibleDomains: ReadonlySet<string> | undefined,
    profile?: ToolProfile,
  ): void {
    const penalty = profile
      ? profile === 'full'
        ? SEARCH_TIER_PENALTY_FULL
        : profile === 'workflow'
          ? SEARCH_TIER_PENALTY_WORKFLOW
          : SEARCH_TIER_PENALTY_SEARCH
      : SEARCH_TIER_PENALTY;
    if (penalty >= 1 || penalty <= 0) return;

    const hasVisibleDomains = visibleDomains && visibleDomains.size > 0;

    for (let i = 0; i < this.docCount; i++) {
      if (scores[i]! <= 0) continue;
      const domain = this.docs[i]!.domain;
      if (!domain) continue;
      // If no visible domains (search tier), all domains are "out of tier"
      const isOutOfTier = hasVisibleDomains ? !visibleDomains.has(domain) : true;
      if (isOutOfTier) {
        // Penalty is multiplicative on positive scores (line 741 already
        // skipped ≤0 entries); 0 < score × penalty ≤ score for any valid
        // penalty in (0, 1), so scores never need a lower-bound clamp.
        scores[i]! *= penalty;
      }
    }
  }

  getDomainSummary(): Array<{ domain: string | null; count: number; tools: string[] }> {
    const domainMap = new Map<string | null, string[]>();
    for (const doc of this.docs) {
      const list = domainMap.get(doc.domain) ?? [];
      list.push(doc.name);
      domainMap.set(doc.domain, list);
    }
    return Array.from(domainMap.entries())
      .map(([domain, tools]) => ({ domain, count: tools.length, tools }))
      .toSorted((a, b) => b.count - a.count);
  }

  private scoreToken(token: string, scores: Float64Array, weight = 1): void {
    const postings = this.invertedIndex.get(token);
    if (!postings) return;
    this.scorePostings(postings, this.docCount, scores, weight);
  }

  /**
   * Binary-search the sorted key array to find all tokens starting with `prefix`.
   * O(log V + P) where P = number of prefix matches, instead of O(V) full scan.
   */
  private findPrefixMatches(prefix: string): string[] {
    const keys = this.sortedKeys;
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (keys[mid]! < prefix) lo = mid + 1;
      else hi = mid;
    }
    const matches: string[] = [];
    while (lo < keys.length && keys[lo]!.startsWith(prefix)) {
      matches.push(keys[lo]!);
      lo++;
    }
    return matches;
  }

  private scorePostings(
    postings: { docIndex: number; tf: number; weight: number }[],
    _N: number,
    scores: Float64Array,
    multiplier: number,
  ): void {
    // Ablation switch: postings are the only source of BM25 terms (direct and
    // prefix), on both the quick and the full path, so one guard removes the
    // lexical core without touching the multipliers.
    if (!this.strategyFlags.enableBm25) return;
    const df = postings.length;
    const idf = this.idfLookupTable[df] ?? 0;
    const k1 = SEARCH_BM25_K1;
    const k1Plus1 = k1 + 1;

    for (const { docIndex, tf, weight } of postings) {
      const norm = this.docNormTable[docIndex]!;
      const tfNorm = (tf * k1Plus1) / (tf + k1 * norm);
      scores[docIndex]! += idf * tfNorm * weight * multiplier;
    }
  }

  /** Dense path removed; kept as a no-op for callers. */
  /**
   * Record feedback from a tool call.
   *
   * - Records the invocation timestamp for the recency / frequency boost.
   *
   * @param toolName The tool that was invoked
   * @param _lastQuery Reserved for call-site compatibility; no query state is
   *   retained after feedback learning was removed.
   */
  // fallow-ignore-next-line unused-class-member
  recordToolCallFeedback(toolName: string, _lastQuery: string): void {
    // Move-to-end ensures LRU ordering via Map insertion-order semantics.
    this.recencyTracker.delete(toolName);
    this.recencyTracker.set(toolName, Date.now());
    while (this.recencyTracker.size > SEARCH_RECENCY_TRACKER_MAX) {
      const oldest = this.recencyTracker.keys().next().value;
      if (oldest === undefined) break;
      this.recencyTracker.delete(oldest);
    }
  }

  /**
   * Associate a tool call with the most recent search quality record.
   * Called from MCPServer when a tool is invoked after a search.
   */
  associateLastSearch(toolName: string, ok?: boolean): void {
    // Metric emission (search_feedback_used) lives inside the tracker's
    // associateLastSearch — the production execution path calls the tracker
    // directly, so the engine wrapper must not be the only emission point.
    this.qualityTracker.associateLastSearch(toolName, ok);
  }

  /**
   * Return current search quality metrics.
   */
  getSearchQualityMetrics(): import('./SearchQualityTracker').SearchQualityMetrics {
    return this.qualityTracker.computeMetrics();
  }

  getSearchQualityTracker(): import('./SearchQualityTracker').SearchQualityTracker {
    return this.qualityTracker;
  }
  /**
   * Apply curated intent bonuses as a final ranking band.
   * Any tool with an explicit routing bonus should outrank non-bonus matches,
   * and higher bonus tiers should outrank lower ones while preserving
   * relevance order within the same tier.
   */
  private applyIntentBonusBand(
    scores: Float64Array,
    intentToolBonuses: ReadonlyMap<string, number>,
  ): void {
    if (!this.strategyFlags.enableIntentBonusBands) return;
    applyIntentBonusBandToScores(scores, this.docCount, this.docNameIndex, intentToolBonuses);
  }

  /**
   * Build prefix-group affinity graph (§4.1.4 dependency hull).
   * Tools sharing a name prefix (e.g. legacy "breakpoint_set"/"breakpoint_list"
   * or unified families such as "memory_*")
   * form an affinity group with mutual edges.
   */
  private applyGraphExpansion(scores: Float64Array): void {
    applyGraphExpansionToScores({
      scores,
      docs: this.docs,
      affinityGraph: this.affinityGraph,
    });
  }

  /**
   * Lazily build and cache the cryptographic Merkle tree on first commitment or
   * witness request so first-search cold latency pays zero SHA-256 overhead.
   */
  private getMerkleTree(): ToolMerkleTree {
    if (!this.merkleTree) {
      this.merkleTree = new ToolMerkleTree(this.catalogDescriptors);
    }
    return this.merkleTree;
  }

  /**
   * Succinct cryptographic state commitment (Merkle Root) over the indexed tools catalog.
   * Inspired by Mina's state commitment model. Enables O(1) state verification.
   */
  getStateRoot(): string {
    return this.getMerkleTree().root;
  }

  /**
   * Snapshot of the canonical descriptors committed to by {@link getStateRoot}.
   * Used by the rebuild path to explain what changed between two catalogs.
   */
  getCatalogSnapshot(): readonly CatalogToolDescriptor[] {
    return this.catalogDescriptors;
  }

  /**
   * Generate an O(log N) membership witness for a tool against the current index state root.
   */
  getToolWitness(toolName: string): ToolStateWitness | null {
    return this.getMerkleTree().getWitness(toolName);
  }
}

function setsEqual(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined,
): boolean {
  const sizeA = a?.size ?? 0;
  const sizeB = b?.size ?? 0;
  if (sizeA !== sizeB) return false;
  if (sizeA === 0) return true;
  for (const item of a!) {
    if (!b!.has(item)) return false;
  }
  return true;
}
