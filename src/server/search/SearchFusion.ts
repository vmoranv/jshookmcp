/**
 * RRF fusion stage for tool search.
 *
 * Normalises the BM25 ranking into reciprocal-rank form and blends it back onto
 * the raw scores so downstream boosts stay on one magnitude scale. Search is
 * lexical-only: no dense-vector signal, model, or feedback weight
 * participates here.
 */
import { SEARCH_RRF_K } from '@src/constants';

import { blendRrfIntoScores, rankByScores } from './ToolSearchEngine.helpers';

interface NamedDocument {
  name: string;
}

export interface SearchFusionDeps {
  readonly docs: readonly NamedDocument[];
}

export interface SearchFusionResult {
  topBm25Score: number;
  hasSignal: boolean;
}

export class SearchFusion {
  private readonly deps: SearchFusionDeps;

  constructor(deps: SearchFusionDeps) {
    this.deps = deps;
  }

  apply(scores: Float64Array): SearchFusionResult {
    const k = SEARCH_RRF_K;
    const docCount = this.deps.docs.length;

    const bm25Ranked = rankByScores(scores);
    const topBm25Idx =
      bm25Ranked.size > 0
        ? [...bm25Ranked.entries()].find(([, rank]) => rank === 0)?.[0]
        : undefined;
    const topBm25Score = topBm25Idx !== undefined ? scores[topBm25Idx]! : 0;
    const hasSignal = topBm25Score > 0;

    if (hasSignal) {
      const fusedRrfScores = new Float64Array(docCount);
      for (const [docIdx, bm25Rank] of bm25Ranked) {
        fusedRrfScores[docIdx] = 1 / (k + bm25Rank);
      }
      blendRrfIntoScores(scores, fusedRrfScores);
    }

    return { topBm25Score, hasSignal };
  }
}
