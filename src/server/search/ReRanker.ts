import { QueryNormalizer } from './QueryNormalizer';

export interface ReRankResult {
  toolName: string;
  originalRank: number;
  reRankedScore: number;
}

export interface ReRankOptions {
  topK?: number;
  /** Whether to apply Maximal Marginal Relevance (MMR) category diversification (default: true). */
  enableMMR?: boolean;
  /** Trade-off between relevance and diversity (0 to 1, default: 0.85). */
  diversityLambda?: number;
  /** Soft quota on maximum tools from the same domain in the top-K selection (default: 2). */
  maxPerDomain?: number;
}

export interface ReRankInput {
  toolName: string;
  score: number;
  domain: string;
  description: string;
}

export interface ToolMetadata {
  name: string;
  domain: string;
  description: string;
}

interface ReRankWeights {
  queryToolNameMatch: number;
  descriptionKeywordOverlap: number;
  domainRelevance: number;
  intentAlignment: number;
}

/**
 * ReRank blend weights between the upstream retrieval score (BM25 + RRF +
 * graph/tier boosts) and the local lexical-similarity reRank score.
 *
 * Both components are normalised to [0, 1] before blending (see reRank), so
 * the upstream absolute-scale score — which can reach tens after RRF + graph
 * expansion — no longer dominates or is dominated by the 0–1 lexical score.
 * 0.6 / 0.4 keeps retrieval relevance as the primary signal while letting
 * name-match / keyword-overlap break ties and reorder near-misses.
 */
const RETRIEVAL_WEIGHT = 0.6;
const LEXICAL_WEIGHT = 0.4;

const DEFAULT_WEIGHTS: Readonly<ReRankWeights> = {
  queryToolNameMatch: 0.35,
  descriptionKeywordOverlap: 0.25,
  domainRelevance: 0.2,
  intentAlignment: 0.2,
};

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[_-]/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0)
    .map((t) => QueryNormalizer.stemRerankToken(t));
}

interface CandidateTokenSets {
  readonly name: ReadonlySet<string>;
  readonly description: ReadonlySet<string>;
  /** Union of name + description tokens: the MMR redundancy feature. */
  readonly combined: ReadonlySet<string>;
}

/**
 * Tokenise a candidate ONCE for the whole re-rank pass.
 *
 * MMR compares every candidate against every already-selected one, so
 * tokenising inside the similarity call made an O(k²) pass do 2·k² regex +
 * stem jobs over full descriptions. That quadratic tokenisation dominated
 * large-topK searches; materialising the sets once per candidate keeps the
 * Jaccard values (and therefore the ranking) identical at O(k) tokenisation.
 */
interface CachedCandidateEntry {
  readonly description: string;
  readonly lowerDescription: string;
  readonly tokens: CandidateTokenSets;
}

/** Upper bound on lazily cached candidate token entries inside a ReRanker instance. */
const MAX_CACHED_CANDIDATES = 2048;

function buildTokenSetsFromArrays(
  nameTokens: readonly string[],
  descTokens: readonly string[],
): CandidateTokenSets {
  const name = new Set(nameTokens);
  const description = new Set(descTokens);
  const combined = new Set<string>(name);
  for (const token of description) combined.add(token);
  return { name, description, combined };
}

function buildCandidateTokenSets(toolName: string, description: string): CandidateTokenSets {
  return buildTokenSetsFromArrays(tokenize(toolName), tokenize(description));
}

function computeDescriptionOverlap(
  queryTokenSet: ReadonlySet<string>,
  descTokens: ReadonlySet<string>,
): number {
  if (queryTokenSet.size === 0) return 0;
  let overlapCount = 0;
  for (const dt of descTokens) {
    if (queryTokenSet.has(dt)) {
      overlapCount++;
    }
  }
  return Math.min(1, overlapCount / queryTokenSet.size);
}

/** Jaccard overlap of the two candidates' combined token sets. */
function computeCandidateSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of b) {
    if (a.has(token)) intersection++;
  }
  const unionSize = a.size + b.size - intersection;
  return unionSize > 0 ? Math.min(1, intersection / unionSize) : 0;
}

interface ScoredCandidate {
  result: ReRankInput;
  originalRank: number;
  reRankScore: number;
  tokens: CandidateTokenSets;
}

export class ReRanker {
  private readonly weights: Readonly<ReRankWeights>;
  private readonly domainKeywords: Map<string, Set<string>>;
  /** How many tool names contain each token; the basis of the name-match weight. */
  private readonly nameTokenDf = new Map<string, number>();
  /** Domain ids: a word that names a whole family cannot pick a tool out of it. */
  private readonly domainNames = new Set<string>();
  private nameDocCount = 0;
  /** Lazily cached candidate token sets populated on first reRank() hit per tool. */
  private readonly cachedCandidates = new Map<string, CachedCandidateEntry>();
  /** Flattened `domainKeywords`, built once on first use. */
  private allIntentKeywords: ReadonlySet<string> | null = null;

  constructor(weights?: Partial<ReRankWeights>) {
    this.weights = weights ? { ...DEFAULT_WEIGHTS, ...weights } : DEFAULT_WEIGHTS;
    this.domainKeywords = new Map();
  }

  buildFromTools(tools: ReadonlyArray<ToolMetadata>): void {
    const domainTokens = new Map<string, Map<string, number>>();

    for (const tool of tools) {
      if (!tool.domain) continue;
      for (const part of tokenize(tool.domain)) this.domainNames.add(part);
      let tokenFreq = domainTokens.get(tool.domain);
      if (!tokenFreq) {
        tokenFreq = new Map();
        domainTokens.set(tool.domain, tokenFreq);
      }

      const nameTokens = tokenize(tool.name);
      for (const t of nameTokens) {
        tokenFreq.set(t, (tokenFreq.get(t) ?? 0) + 1);
        this.nameTokenDf.set(t, (this.nameTokenDf.get(t) ?? 0) + 1);
      }

      const descTokens = tokenize(tool.description);
      for (const t of descTokens) {
        if (t.length >= 3) {
          tokenFreq.set(t, (tokenFreq.get(t) ?? 0) + 1);
        }
      }
    }

    this.nameDocCount = tools.length;

    for (const [domain, tokenFreq] of domainTokens) {
      const sorted = [...tokenFreq.entries()].toSorted((a, b) => b[1] - a[1]).slice(0, 15);
      this.domainKeywords.set(domain, new Set(sorted.map(([t]) => t)));
    }
    // domainKeywords changed, so the flattened set must be rebuilt.
    this.allIntentKeywords = null;
  }

  private diversifyWithMMR(
    candidates: ScoredCandidate[],
    k: number,
    targetDomains: ReadonlySet<string>,
    lambda = 0.9,
    maxPerDomain = 3,
  ): ScoredCandidate[] {
    if (candidates.length <= 1) return candidates;

    const remaining = candidates.toSorted((a, b) => b.reRankScore - a.reRankScore);
    const selected: ScoredCandidate[] = [];
    const domainCounts = new Map<string, number>();

    // Step 1: Top-1 candidate is always preserved (protects top-1 precision)
    const top1 = remaining.shift()!;
    selected.push(top1);
    if (top1.result.domain) {
      domainCounts.set(top1.result.domain, 1);
    }

    // Step 2: Iteratively select the next candidate that maximizes MMR
    while (selected.length < k && remaining.length > 0) {
      let bestIdx = 0;
      let bestMmrScore = -Infinity;

      for (let i = 0; i < remaining.length; i++) {
        const candidate = remaining[i]!;

        // Max functional similarity to any already-selected item
        let maxSim = 0;
        for (const s of selected) {
          const sim = computeCandidateSimilarity(candidate.tokens.combined, s.tokens.combined);
          if (sim > maxSim) maxSim = sim;
        }

        // Standard MMR formulation: lambda * Relevance - (1 - lambda) * MaxSimilarity
        let mmrScore = lambda * candidate.reRankScore - (1 - lambda) * maxSim;

        // Apply domain slot limit only to non-target domains
        const domain = candidate.result.domain;
        if (domain && !targetDomains.has(domain)) {
          const currentCount = domainCounts.get(domain) ?? 0;
          if (currentCount >= maxPerDomain) {
            mmrScore -= 0.15 * (currentCount - maxPerDomain + 1);
          }
        }

        if (mmrScore > bestMmrScore) {
          bestMmrScore = mmrScore;
          bestIdx = i;
        }
      }

      const [chosen] = remaining.splice(bestIdx, 1);
      if (chosen) {
        selected.push(chosen);
        if (chosen.result.domain) {
          domainCounts.set(chosen.result.domain, (domainCounts.get(chosen.result.domain) ?? 0) + 1);
        }
      }
    }

    return selected;
  }

  reRank(
    query: string,
    results: ReRankInput[],
    topKOrOptions?: number | ReRankOptions,
  ): ReRankResult[] {
    if (results.length === 0) return [];

    const options: ReRankOptions =
      typeof topKOrOptions === 'number' ? { topK: topKOrOptions } : (topKOrOptions ?? {});

    const k = options.topK ?? results.length;
    const enableMMR = options.enableMMR ?? true;
    const lambda = options.diversityLambda ?? 0.9;
    const maxPerDomain = options.maxPerDomain ?? 3;
    const queryTokens = tokenize(query);
    const queryTokenSet = new Set(queryTokens);

    const targetDomains = this.inferTargetDomain(queryTokenSet);
    // Compute per-query intent tokens and name-match weights ONCE per query
    // (no WeakMap churn and no per-candidate Set/Math.log recomputation).
    const queryIntentTokens =
      queryTokens.length > 0 && this.domainKeywords.size > 0
        ? this.queryIntentTokensFor(queryTokens)
        : [];
    const {
      tokens: weightedTokens,
      weights: tokenWeights,
      totalWeight,
    } = this.prepareNameMatchWeights(queryTokenSet);

    // Min-max normalise the upstream retrieval scores so the blend with the
    // [0,1] lexical reRank score is dimensionally consistent.
    let minScore = Infinity;
    let maxScore = -Infinity;
    for (const r of results) {
      if (r.score < minScore) minScore = r.score;
      if (r.score > maxScore) maxScore = r.score;
    }
    const scoreRange = maxScore - minScore;

    const components: Array<{
      result: ReRankInput;
      originalRank: number;
      normalizedRetrieval: number;
      lexicalScore: number;
      tokens: CandidateTokenSets;
    }> = [];

    let minLexical = Infinity;
    let maxLexical = -Infinity;

    for (let i = 0; i < results.length; i++) {
      const r = results[i]!;
      const candidateEntry = this.getCandidateEntry(r.toolName, r.description);
      const tokens = candidateEntry.tokens;
      const lowerDesc = candidateEntry.lowerDescription;

      const nameMatch = this.computeNameMatchFromWeights(
        weightedTokens,
        tokenWeights,
        totalWeight,
        tokens.name,
      );

      const descriptionOverlap = computeDescriptionOverlap(queryTokenSet, tokens.description);

      let domainRel = 0;
      if (targetDomains.size > 0 && r.domain) {
        domainRel = targetDomains.has(r.domain) ? 1 : 0;
      }

      const intentAlign = this.computeIntentAlignmentFast(queryIntentTokens, lowerDesc);

      const lexicalScore =
        this.weights.queryToolNameMatch * nameMatch +
        this.weights.descriptionKeywordOverlap * descriptionOverlap +
        this.weights.domainRelevance * domainRel +
        this.weights.intentAlignment * intentAlign;

      if (lexicalScore < minLexical) minLexical = lexicalScore;
      if (lexicalScore > maxLexical) maxLexical = lexicalScore;

      const normalizedRetrieval = scoreRange > 0 ? (r.score - minScore) / scoreRange : 1;
      components.push({
        result: r,
        originalRank: i,
        normalizedRetrieval,
        lexicalScore,
        tokens,
      });
    }

    // Min-max normalise the lexical component too. Coverage is bounded to
    // [0,1], but its absolute magnitude depends on how wordy the descriptions
    // happen to be and how many query tokens exist; normalising it per query
    // keeps the 0.6/0.4 blend scale-invariant without letting repeated
    // description tokens push a single candidate's similarity past 1.
    const lexicalRange = maxLexical - minLexical;
    const scored = components.map((c) => {
      const normalizedLexical = lexicalRange > 0 ? (c.lexicalScore - minLexical) / lexicalRange : 0;
      return {
        result: c.result,
        originalRank: c.originalRank,
        reRankScore: RETRIEVAL_WEIGHT * c.normalizedRetrieval + LEXICAL_WEIGHT * normalizedLexical,
        tokens: c.tokens,
      };
    });

    const ordered = enableMMR
      ? this.diversifyWithMMR(scored, k, targetDomains, lambda, maxPerDomain)
      : scored.toSorted((a, b) => b.reRankScore - a.reRankScore).slice(0, k);

    return ordered.map((s) => ({
      toolName: s.result.toolName,
      originalRank: s.originalRank,
      reRankedScore: Math.round(s.reRankScore * 10000) / 10000,
    }));
  }

  private inferTargetDomain(tokenSet: ReadonlySet<string>): Set<string> {
    const domains = new Set<string>();

    for (const [domain, keywords] of this.domainKeywords) {
      for (const kw of keywords) {
        if (tokenSet.has(kw)) {
          domains.add(domain);
          break;
        }
      }
    }

    return domains;
  }

  /**
   * Lazily tokenize and cache a candidate tool's token sets and lowercased
   * description on first reRank() appearance, avoiding eager constructor-time
   * Set allocations for tools that are never scored.
   */
  private getCandidateEntry(toolName: string, description: string): CachedCandidateEntry {
    const cached = this.cachedCandidates.get(toolName);
    if (cached !== undefined && cached.description === description) {
      return cached;
    }
    const entry: CachedCandidateEntry = {
      description,
      lowerDescription: description.toLowerCase(),
      tokens: buildCandidateTokenSets(toolName, description),
    };
    if (this.cachedCandidates.has(toolName) || this.cachedCandidates.size < MAX_CACHED_CANDIDATES) {
      this.cachedCandidates.set(toolName, entry);
    }
    return entry;
  }

  /**
   * Pre-compute per-query unique token weights once before the candidate loop
   * using flat parallel arrays (zero per-token wrapper object allocations).
   */
  private prepareNameMatchWeights(queryTokenSet: ReadonlySet<string>): {
    tokens: readonly string[];
    weights: readonly number[];
    totalWeight: number;
  } {
    if (queryTokenSet.size === 0) {
      return { tokens: [], weights: [], totalWeight: 0 };
    }
    const tokens: string[] = [];
    const weights: number[] = [];
    let totalWeight = 0;
    for (const token of queryTokenSet) {
      const weight = this.nameTokenWeight(token);
      totalWeight += weight;
      if (weight > 0) {
        tokens.push(token);
        weights.push(weight);
      }
    }
    return { tokens, weights, totalWeight };
  }

  /**
   * Share of the query's *distinctive* words that appear in the tool name.
   *
   * WHY not a character subsequence: "make the browser window look like a
   * mobile phone" shares the substring `browser` with `browser_attach`, and the
   * old LCS ratio rewarded that as a name match — even though `browser` names
   * the subsystem (85 of 743 tool names contain it) while the task is the
   * *mobile phone* part. Weighting every query token by how rare it is in the
   * catalog's names, and scoring a tool by the weight it matches, keeps the
   * uncommon words in charge. A token in no name at all still counts in the
   * denominator at full weight: it cannot be matched, so it must not inflate.
   */
  private computeNameMatchFromWeights(
    weightedTokens: readonly string[],
    tokenWeights: readonly number[],
    totalWeight: number,
    nameTokens: ReadonlySet<string>,
  ): number {
    if (totalWeight <= 0) return 0;
    let matched = 0;
    for (let i = 0; i < weightedTokens.length; i++) {
      if (nameTokens.has(weightedTokens[i]!)) {
        matched += tokenWeights[i]!;
      }
    }
    return matched / totalWeight;
  }

  private nameTokenWeight(token: string): number {
    // A domain word (`browser`, `network`, `syscall`) appears in most names of
    // its family, so matching it says which family a tool belongs to — not
    // which tool the user wants. Weight 0 keeps it out of both terms of the
    // ratio; the words that do discriminate carry the match.
    if (this.domainNames.has(token)) return 0;
    const df = this.nameTokenDf.get(token) ?? 0;
    return Math.log(1 + this.nameDocCount / (df + 1));
  }

  private computeIntentAlignmentFast(
    queryIntentTokens: readonly string[],
    lowerDesc: string,
  ): number {
    if (queryIntentTokens.length === 0) return 0;

    let matchCount = 0;
    for (const t of queryIntentTokens) {
      if (lowerDesc.includes(t)) {
        matchCount++;
      }
    }

    return matchCount / queryIntentTokens.length;
  }

  /** Query tokens that are intent keywords in any domain (computed once per reRank). */
  private queryIntentTokensFor(queryTokens: string[]): readonly string[] {
    let all = this.allIntentKeywords;
    if (!all) {
      const built = new Set<string>();
      for (const keywords of this.domainKeywords.values()) {
        for (const kw of keywords) built.add(kw);
      }
      all = built;
      this.allIntentKeywords = built;
    }

    return queryTokens.filter((t) => all.has(t));
  }
}
