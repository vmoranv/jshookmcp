/**
 * Ranked warm/registration selection shared by `search_tools` and `route_tool`.
 *
 * Both surfaces used to expand every hit to its whole domain; the budget then
 * admitted catalog-order siblings and evicted the hit that triggered the call
 * (measured on 766 labelled queries: search top-1 survived 17% of queries, and
 * route dropped at least one of its own recommendations on 53% of tasks).
 *
 * Selection is per tool, in rank order. The score floor is relative to the
 * first candidate so it is comparable across queries; `scoreRatio: 0` keeps
 * every ranked candidate, which is what `route_tool` wants — its list is
 * already curated and capped by `maxRecommendations`.
 */
export interface RankedWarmCandidate {
  readonly name: string;
  readonly score: number;
  readonly isActive: boolean;
}

export interface RankedWarmOptions {
  /** Relative floor vs the top candidate's score. 0 keeps every candidate. */
  readonly scoreRatio: number;
  /** Hard cap for one request. */
  readonly limit: number;
}

export function selectRankedWarmTargets(
  candidates: ReadonlyArray<RankedWarmCandidate>,
  options: RankedWarmOptions,
): string[] {
  const topScore = candidates[0]?.score ?? 0;
  if (topScore <= 0 || options.limit <= 0) return [];
  const floor = topScore * options.scoreRatio;
  const selected: string[] = [];
  for (const candidate of candidates) {
    if (selected.length >= options.limit) break;
    if (candidate.isActive || candidate.score <= 0 || candidate.score < floor) continue;
    selected.push(candidate.name);
  }
  return selected;
}
