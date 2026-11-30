import {
  SEARCH_AFFINITY_BASE_WEIGHT,
  SEARCH_AFFINITY_BOOST_FACTOR,
  SEARCH_AFFINITY_TOP_N,
  SEARCH_DOMAIN_HUB_BOOST_MULTIPLIER,
  SEARCH_DOMAIN_HUB_THRESHOLD,
  SEARCH_RRF_BM25_BLEND,
  SEARCH_RRF_RESCALE_FACTOR,
} from '@src/constants';

export interface ToolSearchDocumentSnapshot {
  name: string;
  domain: string | null;
}

/**
 * Per-search stage clock.
 *
 * WHY ATTRIBUTES AND NOT CHILD SPANS: the pipeline already emits ONE
 * `search.query` span. A child span per stage would multiply span rows, and the
 * ingress caps an install at 8,000 rows/day (`MAX_ROWS_PER_INSTALL_PER_DAY`), so
 * a per-stage fan-out is a quota problem rather than a modelling question. The
 * numbers fit in `attrs_json` on the span that already exists.
 *
 * `mark()` closes the stage that began at the previous mark, so stages MUST be
 * marked in execution order. `attrs()` is read once at the end and also reports
 * `search.stage.unaccounted_ms` (elapsed minus the sum of the marks) — that
 * attribute is what makes an uninstrumented stage visible instead of silently
 * absent.
 */
export interface StageTimings {
  mark(stage: string): void;
  attrs(): Record<string, number>;
}

const STAGE_ATTR_PREFIX = 'search.stage.';

/** Hundredths of a millisecond: the interesting stages are sub-millisecond. */
function roundStageMs(value: number): number {
  return Math.round(value * 100) / 100;
}

export function createStageTimings(): StageTimings {
  const startedAt = performance.now();
  let lastAt = startedAt;
  let accounted = 0;
  const marks: Record<string, number> = {};

  return {
    mark(stage: string): void {
      const now = performance.now();
      const delta = roundStageMs(now - lastAt);
      marks[`${STAGE_ATTR_PREFIX}${stage}_ms`] = delta;
      accounted += delta;
      lastAt = now;
    },
    attrs(): Record<string, number> {
      const elapsed = roundStageMs(performance.now() - startedAt);
      return {
        ...marks,
        [`${STAGE_ATTR_PREFIX}unaccounted_ms`]: Math.max(0, roundStageMs(elapsed - accounted)),
      };
    },
  };
}

export interface AffinityEdge {
  docIndex: number;
  weight: number;
}

export function findDelimitedIndex(haystack: string, needle: string, wordChar: RegExp): number {
  if (!needle) return -1;

  let idx = haystack.indexOf(needle);
  while (idx >= 0) {
    const before = idx > 0 ? haystack[idx - 1]! : null;
    const after = idx + needle.length < haystack.length ? haystack[idx + needle.length]! : null;
    const beforeOk = before === null || !wordChar.test(before);
    const afterOk = after === null || !wordChar.test(after);
    if (beforeOk && afterOk) {
      return idx;
    }
    idx = haystack.indexOf(needle, idx + 1);
  }

  return -1;
}

export function buildAffinityGraph(
  docs: readonly ToolSearchDocumentSnapshot[],
): ReadonlyMap<number, ReadonlyArray<AffinityEdge>> {
  const graph = new Map<number, AffinityEdge[]>();
  const prefixGroups = new Map<string, number[]>();

  for (let i = 0; i < docs.length; i++) {
    const name = docs[i]!.name;
    const underscoreIdx = name.indexOf('_');
    if (underscoreIdx <= 0) continue;

    const prefix = name.slice(0, underscoreIdx);
    const group = prefixGroups.get(prefix) ?? [];
    group.push(i);
    prefixGroups.set(prefix, group);
  }

  for (const [, members] of prefixGroups) {
    if (members.length < 2 || members.length > 15) {
      continue;
    }

    const affinityWeight = SEARCH_AFFINITY_BASE_WEIGHT / Math.sqrt(members.length);
    for (const src of members) {
      const edges: AffinityEdge[] = graph.get(src) ?? [];
      for (const dst of members) {
        if (dst !== src) {
          edges.push({ docIndex: dst, weight: affinityWeight });
        }
      }
      graph.set(src, edges);
    }
  }

  return graph;
}

export function rankByScores(scores: Float64Array): Map<number, number> {
  const entries: Array<{ idx: number; score: number }> = [];
  for (let i = 0; i < scores.length; i++) {
    if (scores[i]! > 0) {
      entries.push({ idx: i, score: scores[i]! });
    }
  }

  entries.sort((a, b) => b.score - a.score);
  const ranked = new Map<number, number>();
  for (let rank = 0; rank < entries.length; rank++) {
    ranked.set(entries[rank]!.idx, rank);
  }

  return ranked;
}

export function blendRrfIntoScores(scores: Float64Array, rrfScores: Float64Array): void {
  for (let i = 0; i < scores.length; i++) {
    const rrfScore = rrfScores[i]!;
    if (rrfScore <= 0) {
      continue;
    }

    const bm25Original = scores[i]!;
    const rrfRescaled = rrfScore * SEARCH_RRF_RESCALE_FACTOR;
    const blend = SEARCH_RRF_BM25_BLEND;
    // Additive fusion: BM25 provides lexical relevance baseline,
    // RRF contributes multi-signal consensus. Neither signal is discarded.
    scores[i] = bm25Original + rrfRescaled * blend;
  }
}

export function applyGraphExpansionToScores(options: {
  scores: Float64Array;
  docs: readonly ToolSearchDocumentSnapshot[];
  affinityGraph: ReadonlyMap<number, ReadonlyArray<AffinityEdge>>;
}): void {
  const { scores, docs, affinityGraph } = options;

  const scored: Array<{ idx: number; score: number }> = [];
  for (let i = 0; i < scores.length; i++) {
    if (scores[i]! > 0) {
      scored.push({ idx: i, score: scores[i]! });
    }
  }
  if (scored.length === 0) {
    return;
  }

  scored.sort((a, b) => b.score - a.score);

  if (affinityGraph.size > 0) {
    const limit = Math.min(SEARCH_AFFINITY_TOP_N, scored.length);
    for (let rank = 0; rank < limit; rank++) {
      const { idx, score } = scored[rank]!;
      const neighbors = affinityGraph.get(idx);
      if (!neighbors) {
        continue;
      }

      const rankDecay = 1 / (1 + rank);
      for (const { docIndex, weight } of neighbors) {
        if (scores[docIndex]! > 0) {
          scores[docIndex]! += score * weight * rankDecay * SEARCH_AFFINITY_BOOST_FACTOR;
        }
      }
    }
  }

  if (SEARCH_DOMAIN_HUB_THRESHOLD > 0 && scored.length >= SEARCH_DOMAIN_HUB_THRESHOLD) {
    const top10 = scored.slice(0, 10);
    const domainCounts = new Map<string, number>();

    for (const { idx } of top10) {
      const domain = docs[idx]!.domain;
      if (domain) {
        domainCounts.set(domain, (domainCounts.get(domain) ?? 0) + 1);
      }
    }

    for (const [domain, count] of domainCounts) {
      if (count < SEARCH_DOMAIN_HUB_THRESHOLD) {
        continue;
      }

      for (let i = 0; i < docs.length; i++) {
        if (scores[i]! > 0 && docs[i]!.domain === domain) {
          scores[i]! *= SEARCH_DOMAIN_HUB_BOOST_MULTIPLIER;
        }
      }
    }
  }
}

export interface RankedResultLike {
  readonly name: string;
}

/**
 * Cut the low-relevance tail off a ranked hit list.
 *
 * `top_k` is a budget. The blended re-rank score is per-query normalised, so a
 * relative floor is the only threshold comparable across short and long
 * queries; an absolute score floor would reject valid single-token queries and
 * leak multi-token noise. `keepAtLeast` protects spiky distributions, and
 * `protectedNames` keeps a routed/explicit tool even when its retrieval score
 * sits below the floor. Input order is preserved: MMR and intent pinning have
 * already decided it.
 */
export function trimRankedResults<T extends RankedResultLike>(
  results: readonly T[],
  scoreOf: (result: T) => number,
  options: {
    readonly ratio: number;
    readonly keepAtLeast: number;
    readonly protectedNames?: ReadonlySet<string>;
    /** Cut after the first drop >= this fraction of the top score. 0 disables. */
    readonly cliffGap?: number;
    /** Only cut when the next score is <= this fraction of the top. 1 = any. */
    readonly cliffTailRatio?: number;
  },
): T[] {
  const { ratio, keepAtLeast, protectedNames, cliffGap = 0, cliffTailRatio = 1 } = options;
  if (ratio <= 0 || results.length === 0) return [...results];

  const minimum = Math.min(results.length, Math.max(1, keepAtLeast));
  if (results.length <= minimum) return [...results];

  let topScore = 0;
  for (const result of results) {
    const score = scoreOf(result);
    if (score > topScore) topScore = score;
  }
  if (topScore <= 0) return results.slice(0, minimum);

  const floor = topScore * ratio;
  // The cliff may only shorten the list, never extend it: start scanning after
  // the protected minimum so a steep head drop cannot collapse the answer to
  // fewer than `keepAtLeast` hits.
  let cliffEnd = results.length;
  if (cliffGap > 0) {
    for (let i = minimum - 1; i < results.length - 1; i++) {
      const gap = (scoreOf(results[i]!) - scoreOf(results[i + 1]!)) / topScore;
      if (gap >= cliffGap && scoreOf(results[i + 1]!) <= topScore * cliffTailRatio) {
        cliffEnd = i + 1;
        break;
      }
    }
  }
  const kept: T[] = [];
  for (let i = 0; i < results.length; i++) {
    const result = results[i]!;
    if (
      i < minimum ||
      protectedNames?.has(result.name) ||
      (i < cliffEnd && scoreOf(result) >= floor)
    ) {
      kept.push(result);
    }
  }
  return kept;
}

/**
 * MMR picks for diversity, so a later hit's blended relevance can be slightly
 * higher than its predecessor (a coverage pick with a good lexical match). The
 * response contract is that a score never contradicts the order: cap each hit
 * at the previous one. Equal scores are intentional — they say the later hit
 * was selected for coverage, not because it scored higher.
 *
 * Applied after pinning and trimming, so those policies keep using the raw
 * blended values to decide membership.
 */
export function enforceNonIncreasingScores<T extends { readonly score: number }>(
  results: readonly T[],
): T[] {
  if (results.length <= 1) return [...results];
  let previous = Infinity;
  return results.map((result) => {
    const score = Math.min(result.score, previous);
    previous = score;
    return score === result.score ? result : { ...result, score };
  });
}
