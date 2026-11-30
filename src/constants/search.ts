/**
 * Search engine tuning: BM25, RRF, synonyms, affinity, predictive boosting, and reranking.
 * Prefixes: SEARCH_*, PREDICTIVE_*, RERANK_*
 */

import { int, float, bool, csv, autoInt, cpuCount } from './helpers.js';

/* ================================================================== */
/*  Search ranking — workflow domain                                   */
/* ================================================================== */

/**
 * Search ranking controls for workflow-domain tools.
 * `SEARCH_WORKFLOW_BOOST_TIERS` accepts comma-separated tiers, default: workflow,full
 * `SEARCH_WORKFLOW_DOMAIN_BOOST_MULTIPLIER` default: 1.5
 */
export const SEARCH_WORKFLOW_BOOST_TIERS = new Set(
  csv('SEARCH_WORKFLOW_BOOST_TIERS', ['workflow', 'full']),
);
export const SEARCH_WORKFLOW_DOMAIN_BOOST_MULTIPLIER = float(
  'SEARCH_WORKFLOW_DOMAIN_BOOST_MULTIPLIER',
  2.4,
);

/**
 * Per-tool score multipliers applied by the search engine while building
 * ToolSearchEngine. Extension/plugin tools receive a flat boost so they
 * surface alongside built-ins; `run_extension_workflow` and
 * `list_extension_workflows` get an additional boost only while workflow
 * runtimes are active at runtime.
 */
export const SEARCH_EXTENSION_TOOL_BOOST_MULTIPLIER = float(
  'SEARCH_EXTENSION_TOOL_BOOST_MULTIPLIER',
  1.12,
);
export const SEARCH_WORKFLOW_TOOL_BOOST_MULTIPLIER = float(
  'SEARCH_WORKFLOW_TOOL_BOOST_MULTIPLIER',
  1.35,
);
export const SEARCH_WORKFLOW_LIST_TOOL_BOOST_MULTIPLIER = float(
  'SEARCH_WORKFLOW_LIST_TOOL_BOOST_MULTIPLIER',
  1.25,
);

/**
 * Default for `search_tools`'s implicit activation. Off: a search is a read.
 *
 * Eager activation made a "what tools exist?" probe rewrite `tools/list` and
 * invalidate the host's prompt cache mid-session. `auto_activate: true` on a
 * request, or this flag in the environment, restores the old behaviour.
 */
export const SEARCH_AUTO_ACTIVATE_DOMAINS = bool('SEARCH_AUTO_ACTIVATE_DOMAINS', false);

/**
 * `auto_activate` warms the hits whose score is at least this fraction of the
 * top hit's score, capped at SEARCH_WARM_MAX_TOOLS_PER_QUERY. Domain-wide
 * expansion is deliberately absent: one hit used to spend the whole activation
 * budget on catalog-order siblings and then evict the hit that triggered it
 * (measured: top-1 survived 17% of queries, expectation coverage 0.20 vs 0.86
 * for rank-thresholded warming at 1/9 the tool count).
 */
export const SEARCH_WARM_SCORE_RATIO = float('SEARCH_WARM_SCORE_RATIO', 0.35);
export const SEARCH_WARM_MAX_TOOLS_PER_QUERY = int('SEARCH_WARM_MAX_TOOLS_PER_QUERY', 12);

/**
 * Process-wide cap on `warmedToolNames`. Warming costs memory and widens the
 * reachable set that workflow-transition ranking reads, so it is an LRU set,
 * not an append-only log: the oldest warm entry loses its router handler.
 */
export const SEARCH_WARM_SET_CAPACITY = int('SEARCH_WARM_SET_CAPACITY', 128);

/* ================================================================== */
/*  GraphBoost-inspired search enhancements                            */
/* ================================================================== */

/**
 * GraphBoost-inspired search enhancements (see GraphBoost paper §4).
 *
 * SEARCH_AFFINITY_BOOST_FACTOR: bonus applied to prefix-group neighbors of
 * top search results. Mirrors §4.1.4 dependency hull expansion.
 *
 * SEARCH_AFFINITY_TOP_N: how many top results contribute affinity boosts.
 *
 * SEARCH_DOMAIN_HUB_THRESHOLD: if ≥ this many top-10 results share a domain,
 * other tools in that domain receive a coherence boost.
 *
 * SEARCH_QUERY_CACHE_CAPACITY: LRU cache size for search results.
 * Mirrors §4.3 CSAPC cross-session caching. Raised to 500 to match the
 * 431+ tool catalog size and reduce warm-cache miss rate.
 */
export const SEARCH_AFFINITY_BOOST_FACTOR = float('SEARCH_AFFINITY_BOOST_FACTOR', 0.38);
export const SEARCH_AFFINITY_TOP_N = int('SEARCH_AFFINITY_TOP_N', 9);
export const SEARCH_DOMAIN_HUB_THRESHOLD = int('SEARCH_DOMAIN_HUB_THRESHOLD', 5);
export const SEARCH_QUERY_CACHE_CAPACITY = int('SEARCH_QUERY_CACHE_CAPACITY', 500);

/**
 * Minimum content-token count a full-path query must carry after stopword
 * filtering. Queries below the minimum (including pure-stopword probes like
 * "a", which survive filtering only via the "keep original tokens" fallback)
 * return no results instead of flowing into BM25 ranking noise.
 * 0 disables the gate. Quick-path (exact tool-name) queries are exempt — they
 * are validated by isExactNameQuery before this gate would run.
 */
export const SEARCH_MIN_CONTENT_TOKENS = int('SEARCH_MIN_CONTENT_TOKENS', 1);

/* ================================================================== */
/*  Result shaping: adaptive hit-list length                           */
/* ================================================================== */

/**
 * `top_k` is a budget, not a quota. A query that matches one tool strongly
 * rarely has 10 useful answers; returning the whole budget buries the tail of
 * weak lexical matches and hides ranking regressions behind `result_count`.
 *
 * A hit survives when its blended re-rank score is at least this fraction of
 * the best blended score in the same query. The score is per-query normalised,
 * so the floor is comparable across short and long queries. The first
 * SEARCH_RESULT_MIN_COUNT hits always stay: a spiky distribution should not
 * collapse the answer to a single tool.
 *
 * Lowered from 0.35 to 0.20 (2026-11-30). 0.35 cut genuine second-tier hits:
 * on the 61-case real-catalog split objective 0.907 -> 0.910, on the 25-case
 * holdout 0.919 -> 0.929, and on the 109-case curated set 0.966 -> 0.968.
 * Average returned hits rose 4.5 -> 6.7 (split), 4.1 -> 6.6 (holdout), and
 * 3.8 -> 5.6 (curated) — still well below the 10-tool budget. 0.50 was
 * measured worse on every split.
 *
 * 0 disables trimming. Quick-path (exact tool name) results use the same
 * relative floor over their retrieval scores.
 */
export const SEARCH_RESULT_SCORE_RATIO = float('SEARCH_RESULT_SCORE_RATIO', 0.2);
export const SEARCH_RESULT_MIN_COUNT = int('SEARCH_RESULT_MIN_COUNT', 3);

/**
 * Dynamic top-k cliff: cut after the first adjacent pair whose blended score
 * drop is at least this fraction of the top score, provided at least
 * SEARCH_RESULT_MIN_COUNT hits remain. A large gap marks the boundary between
 * the genuine answer set and the long tail, so the cut adapts per query
 * instead of trusting `top_k` alone.
 *
 * 0 disables cliff detection. Protected routed/explicit tools below the cliff
 * still survive, matching the relative-floor rule.
 *
 * SEARCH_RESULT_CLIFF_TAIL_RATIO restricts cuts to the weak tail: the hit
 * after the gap must be at most this fraction of the top score. 1 disables the
 * restriction (a large gap anywhere after the minimum can cut).
 *
 * Measured 2026-11-30 with 0.30 / 0.35: objective unchanged on the 61-case
 * split (0.9105), 25-case holdout (0.9285), and 109-case curated set (0.9684);
 * average returned hits fell 6.67 -> 6.46, 6.64 -> 6.32, 6.01 -> 5.92 with no
 * additional relevant tool dropped. With the tail guard at 1.0 the curated
 * set loses one relevant tool and objective falls to 0.9679; 0.30/0.35 is the
 * conservative cut that only removes weak tails.
 */
export const SEARCH_RESULT_CLIFF_GAP = float('SEARCH_RESULT_CLIFF_GAP', 0.3);
export const SEARCH_RESULT_CLIFF_TAIL_RATIO = float('SEARCH_RESULT_CLIFF_TAIL_RATIO', 0.35);

/* ================================================================== */
/*  Semantic search: synonym expansion, RRF                            */
/* ================================================================== */

/**
 * Semantic search enhancements (synonym expansion, RRF fusion).
 *
 * SEARCH_RRF_K: smoothing constant for Reciprocal Rank Fusion (standard: 60).
 * SEARCH_RRF_RESCALE_FACTOR: multiplier that maps RRF scores into the BM25
 *   magnitude range so downstream boosts (affinity, domain hub) stay comparable.
 * SEARCH_RRF_BM25_BLEND: blend weight between the preserved BM25 score and
 *   the rescaled RRF score when they coexist for the same doc. Lowered from
 *   0.39 to 0.25 (2026-11-30): with the scene-expanded index, BM25 ranking is
 *   the stronger signal. On the 61-case tuning split objective 0.888 -> 0.897;
 *   the 25-case holdout and curated set are unchanged. The floor is 0.25: at
 *   0.20 and below the CJK alias query in CjkQueryRetrieval returns nothing
 *   because the rescaled RRF term no longer lifts it past the confidence floor.
 * SEARCH_SYNONYM_EXPANSION_LIMIT: max synonym tokens added per original query term.
 * SEARCH_PARAM_TOKEN_WEIGHT: weight for tool parameter name tokens in the index.
 */
export const SEARCH_RRF_K = int('SEARCH_RRF_K', 18);
export const SEARCH_RRF_RESCALE_FACTOR = float('SEARCH_RRF_RESCALE_FACTOR', 2100);
export const SEARCH_RRF_BM25_BLEND = float('SEARCH_RRF_BM25_BLEND', 0.25);
export const SEARCH_SYNONYM_EXPANSION_LIMIT = int('SEARCH_SYNONYM_EXPANSION_LIMIT', 2);
export const SEARCH_PARAM_TOKEN_WEIGHT = float('SEARCH_PARAM_TOKEN_WEIGHT', 1.1);

/**
 * Token field weights for the BM25 inverted index. Relative ordering is
 * significant: name tokens rank above domain tokens, which rank above
 * description tokens. Parameter-name and scene keywords have their own
 * weights (SEARCH_PARAM_TOKEN_WEIGHT / SEARCH_SCENE_KEYWORD_WEIGHT). All
 * weights are enforced as floors (Math.max) during index construction.
 *
 * @env SEARCH_NAME_TOKEN_WEIGHT
 * @default 3
 */
export const SEARCH_NAME_TOKEN_WEIGHT = float('SEARCH_NAME_TOKEN_WEIGHT', 3);
/**
 * @env SEARCH_DOMAIN_TOKEN_WEIGHT
 * @default 2
 */
export const SEARCH_DOMAIN_TOKEN_WEIGHT = float('SEARCH_DOMAIN_TOKEN_WEIGHT', 2);
/**
 * @env SEARCH_DESC_TOKEN_WEIGHT
 * @default 1
 */
export const SEARCH_DESC_TOKEN_WEIGHT = float('SEARCH_DESC_TOKEN_WEIGHT', 1);

/**
 * Generic technology scene keywords — indexed per-tool with this weight
 * in the BM25 inverted index. Keywords describe abstract technical
 * capabilities ("parameter extraction", "bytecode tracing") without
 * vendor or brand references, so the search engine can surface tools
 * for domain-specific workflows it hasn't seen before.
 *
 * Raised from 0.8 to 2.0 (2026-11-30) after treating the scene phrases as the
 * build-time document expansion they are: on the 61-case real-catalog split
 * objective went 0.856 -> 0.886 (MRR 0.864 -> 0.892, P@1 0.787 -> 0.820), and
 * on a separately written 25-case holdout 0.896 -> 0.919 (P@1 0.840 -> 0.880).
 * The curated fixture has no scene keywords, so it is unchanged. The weight
 * now sits at the domain-token level, above description tokens, because a
 * scene phrase is a curated paraphrase while a description is free prose.
 */
export const SEARCH_SCENE_KEYWORD_WEIGHT = float('SEARCH_SCENE_KEYWORD_WEIGHT', 2);

/* ================================================================== */
/*  BM25 scoring parameters                                            */
/* ================================================================== */

/**
 * BM25 scoring parameters.
 *
 * SEARCH_BM25_K1: term frequency saturation (1.2-2.0 typical; higher = more tf weight).
 * SEARCH_BM25_B: length normalization factor (0..1; 0.75 is the textbook default).
 *   The previous hardcoded value of 0.3 under-penalized long descriptions,
 *   allowing verbose tools to crowd the top results.
 */
export const SEARCH_BM25_K1 = float('SEARCH_BM25_K1', 1);
export const SEARCH_BM25_B = float('SEARCH_BM25_B', 0.75);

/* ================================================================== */
/*  Dense vector search (embeddings)                                   */
/* ================================================================== */

/* ================================================================== */
/*  Profile tier-aware ranking                                         */
/* ================================================================== */

/**
 * Profile tier-aware ranking: tools whose domain is not visible under the
 * caller's active tier (search ⊂ workflow ⊂ full) are not filtered out but
 * downweighted by this multiplier (0..1). Setting to 1 disables the penalty.
 */
export const SEARCH_TIER_PENALTY = float('SEARCH_TIER_PENALTY', 0.35);

/** Per-profile tier penalty overrides. When set, these take precedence over SEARCH_TIER_PENALTY. */
export const SEARCH_TIER_PENALTY_SEARCH = float('SEARCH_TIER_PENALTY_SEARCH', 0.4);
export const SEARCH_TIER_PENALTY_WORKFLOW = float('SEARCH_TIER_PENALTY_WORKFLOW', 0.6);
export const SEARCH_TIER_PENALTY_FULL = float('SEARCH_TIER_PENALTY_FULL', 0.6);

/* ================================================================== */
/*  Recency & frequency boost                                          */
/* ================================================================== */

/**
 * Recency / frequency boost: tools invoked within SEARCH_RECENCY_WINDOW_MS
 * receive a log-scaled boost up to SEARCH_RECENCY_MAX_BOOST. Helps user-
 * preferred tools naturally surface.
 *
 * SEARCH_RECENCY_TRACKER_MAX caps the tracker map size to bound memory in
 * long sessions; evicted entries are the oldest insertions (LRU).
 */
export const SEARCH_RECENCY_WINDOW_MS = int('SEARCH_RECENCY_WINDOW_MS', 30 * 60_000);
export const SEARCH_RECENCY_MAX_BOOST = float('SEARCH_RECENCY_MAX_BOOST', 0.1);
export const SEARCH_RECENCY_TRACKER_MAX = int('SEARCH_RECENCY_TRACKER_MAX', 200);

/* ================================================================== */
/*  Fine-grained scoring knobs                                         */
/* ================================================================== */

/**
 * Additional fine-grained scoring knobs. These used to be hardcoded; moving
 * them to env lets downstream deployments tune ranking behaviour without
 * rebuilding.
 *
 *   SEARCH_EXACT_NAME_MATCH_MULTIPLIER — score multiplier when the query
 *       normalises to an exact tool name.
 *   SEARCH_DOMAIN_HUB_BOOST_MULTIPLIER — score multiplier applied to tools
 *       whose domain shows up ≥ SEARCH_DOMAIN_HUB_THRESHOLD times in the
 *       top-10.
 *   SEARCH_AFFINITY_BASE_WEIGHT — baseline edge weight used when building
 *       the prefix-group affinity graph (decayed by √|group|).
 *   SEARCH_COVERAGE_PRECISION_FACTOR — amplitude of the coverage × precision
 *       bonus applied when query tokens overlap a tool's name tokens.
 *   SEARCH_PREFIX_MATCH_MULTIPLIER — multiplier applied to BM25 postings
 *       reached via prefix expansion (non-exact tokens).
 */
export const SEARCH_EXACT_NAME_MATCH_MULTIPLIER = float('SEARCH_EXACT_NAME_MATCH_MULTIPLIER', 3.2);
export const SEARCH_DOMAIN_HUB_BOOST_MULTIPLIER = float('SEARCH_DOMAIN_HUB_BOOST_MULTIPLIER', 1.04);
export const SEARCH_AFFINITY_BASE_WEIGHT = float('SEARCH_AFFINITY_BASE_WEIGHT', 0.5);
export const SEARCH_COVERAGE_PRECISION_FACTOR = float('SEARCH_COVERAGE_PRECISION_FACTOR', 0.94);
/**
 * Multiplier for tools whose *domain* the query names outright.
 *
 * The coverage bonus deliberately ignores a domain word on the doc's own name
 * (every `browser_*` tool would otherwise borrow "browser"), which left the
 * opposite case unserved: a query that says "proxy" or "process" ranks tools
 * from an unrelated domain first. Naming a domain is evidence about the whole
 * family, so it is scored once, at the family level.
 */
export const SEARCH_DOMAIN_MENTION_MULTIPLIER = float('SEARCH_DOMAIN_MENTION_MULTIPLIER', 1.35);
export const SEARCH_PREFIX_MATCH_MULTIPLIER = float('SEARCH_PREFIX_MATCH_MULTIPLIER', 0.84);

/**
 * Weight of a typo-corrected query token.
 *
 * WHY full weight: an out-of-vocabulary token scores nothing, so the correction
 * is the only way the word the user meant can compete at all. The discounted
 * 0.7 was introduced after correcting `interceptor` to `intercept` pulled
 * `network_intercept` above `console_inject_fetch_interceptor`; re-measured on
 * the 109-case corpus at full weight, that case is unchanged (RR 0.5 either way)
 * while "nagivate page" gains — the surrounding words, not the weight, were
 * deciding that regression.
 */
export const SEARCH_TYPO_CORRECTION_WEIGHT = float('SEARCH_TYPO_CORRECTION_WEIGHT', 1);

/* ================================================================== */
/*  Self-RAG quick path                                                */
/* ================================================================== */

/**
 * Self-RAG quick path: when the query is a simple form (exact tool name or
 * single token), skip expensive signals (embedding, synonym expansion, RRF
 * fusion) and score with BM25 only. Reduces latency from ~200ms to ~5ms.
 *
 *   SEARCH_SELF_RAG_ENABLED — master toggle for the quick path.
 */
export const SEARCH_SELF_RAG_ENABLED = bool('SEARCH_SELF_RAG_ENABLED', true);

/* ================================================================== */
/*  PredictiveBooster parameters                                       */
/* ================================================================== */

/**
 * PredictiveBooster parameters.
 *   - PREDICTIVE_MAX_HISTORY: sliding-window size for recorded tool calls.
 *     Raised from 50 to match the median length of a multi-domain session.
 *   - PREDICTIVE_CONFIDENCE_THRESHOLD: minimum transition probability to
 *     emit a prediction. Slightly lowered to surface emerging patterns
 *     sooner, while higher-order weighting filters noise.
 *   - PREDICTIVE_DECAY_FACTOR: exponential decay applied to stored
 *     transition weights on each record; makes recent usage dominate.
 *   - PREDICTIVE_MAX_SECOND_ORDER_KEYS — upper bound on the second-order
 *     Markov table to keep memory usage predictable.
 */
export const PREDICTIVE_MAX_HISTORY = int('PREDICTIVE_MAX_HISTORY', 100);
export const PREDICTIVE_CONFIDENCE_THRESHOLD = float('PREDICTIVE_CONFIDENCE_THRESHOLD', 0.25);
export const PREDICTIVE_DECAY_FACTOR = float('PREDICTIVE_DECAY_FACTOR', 0.95);
export const PREDICTIVE_MAX_SECOND_ORDER_KEYS = int('PREDICTIVE_MAX_SECOND_ORDER_KEYS', 1000);

/* ================================================================== */
/*  ToolRouter reranking (context-aware)                               */
/* ================================================================== */

/**
 * ToolRouter reranking multipliers (§4.1.6 context-aware rerank).
 * Applied after search engine scoring to contextualize results based on task
 * classification (browser/network vs maintenance vs stateless compute) and
 * runtime state (page active, network enabled, captured requests).
 *
 * All are env-overridable so the tune script can optimize them.
 */
export const RERANK_MAINTENANCE_PENALTY = float('RERANK_MAINTENANCE_PENALTY', 0.43);
export const RERANK_STATELESS_INTERACTIVE_PENALTY = float(
  'RERANK_STATELESS_INTERACTIVE_PENALTY',
  0.65,
);
export const RERANK_STATELESS_CORE_PENALTY = float('RERANK_STATELESS_CORE_PENALTY', 0.15);
export const RERANK_STATELESS_COMPUTE_BOOST = float('RERANK_STATELESS_COMPUTE_BOOST', 2.2);
export const RERANK_STATELESS_SPECIFIC_TOOL_BOOST = float(
  'RERANK_STATELESS_SPECIFIC_TOOL_BOOST',
  2.25,
);
export const RERANK_BROWSER_LAUNCH_BOOST = float('RERANK_BROWSER_LAUNCH_BOOST', 1.35);
export const RERANK_BROWSER_ATTACH_BOOST = float('RERANK_BROWSER_ATTACH_BOOST', 1.55);
export const RERANK_NETWORK_MONITOR_BOOST = float('RERANK_NETWORK_MONITOR_BOOST', 1.6);
export const RERANK_NETWORK_GET_REQUESTS_BOOST = float('RERANK_NETWORK_GET_REQUESTS_BOOST', 1.55);

/* ================================================================== */
/*  Worker pool (auto-sized)                                           */
/* ================================================================== */

/**
 * Worker pool ceiling. Accepts "auto" (case-insensitive) to derive a
 * machine-tuned value: half of the available logical CPUs, bounded by
 * [WORKER_POOL_MIN_WORKERS, 8]. Defaults to 4 when auto derivation fails.
 */
export const WORKER_POOL_MAX_WORKERS = autoInt('WORKER_POOL_MAX_WORKERS', 4, () => {
  const halved = Math.floor(cpuCount() / 2);
  const minimum = int('WORKER_POOL_MIN_WORKERS', 2);
  return Math.max(minimum, Math.min(8, halved));
});
