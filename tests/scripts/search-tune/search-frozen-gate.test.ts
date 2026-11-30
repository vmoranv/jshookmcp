/**
 * Frozen-slice gate.
 *
 * Every other search-quality check runs on the cases the tuner also reads, so
 * it can only prove "not broken on data we optimise against". This gate scores
 * the slice `splitTuneFrozen` assigns to the evaluator — cases `optimize.ts`
 * filters out before it builds any trial — and holds it to fixed numbers.
 *
 * The thresholds are the measured values of the shipped defaults. Fixing them
 * is deliberate: an improvement that changes any of them must be re-recorded
 * here, which is what makes this a governance gate instead of a regression
 * snapshot. Floors are rounded down to three decimals so float noise cannot
 * flip a pass.
 *
 * Measured 2026-11-29 (34 frozen cases) with the seam that applies the
 * production router rerank (`rerankResultsForContext`, cold session state):
 *   MRR@10 0.9657 · nDCG@10 0.9279 · P@1 0.9412 · P@3 1.0000
 *   missAt3 = (none)
 *
 * Re-recorded twice this round, both times because the intent table improved
 * the frozen slice rather than because a threshold was inconvenient:
 * `tls-probe-endpoint` left the miss list when its routing rule landed, and the
 * sibling-precision rules (step/pause/workflow/syscall/wasm/grpc/install/
 * intercept) lifted MRR from 0.9471 to 0.9618 without adding a single miss.
 *
 * `browser-viewport` was the last miss. It was never a ranking bug in the
 * catalog: the fixture's paraphrase of `page_set_viewport` had dropped the
 * documented mobile-emulation facet, and the sampled corpus lacked
 * `page_emulate_device`. With both restored — and with domain words no longer
 * earning a name-coverage bonus — every frozen case lands a relevant tool in
 * the top 3, so the floor is now the maximum and the miss list is empty.
 *
 * The earlier recording (MRR 0.9044 · P@1 0.8529 · P@3 0.9118) came from the
 * pre-rerank pipeline, which no host ever ran. P@1 falls and P@3 rises because
 * the cold-session rerank demotes interactive page tools at rank 1 while
 * keeping them in the top 3; the gate follows the shipping pipeline.
 */
import { describe, expect, it } from 'vitest';

import { runSearchEvaluation } from '../../../scripts/search-tune/evaluation';
import type { EvaluationReport } from '../../../scripts/search-tune/evaluation';
import { splitTuneFrozen } from '../../../scripts/search-tune/frozen-split';
import {
  buildSearchQualityFixture,
  type SearchEvalCase,
} from '../../server/search/fixtures/search-quality.fixture';

const MRR_AT_10_FLOOR = 0.965;
const NDCG_AT_10_FLOOR = 0.927;
const P_AT_3_FLOOR = 1.0;
const EXPECTED_FROZEN_CASES = 34;
const EXPECTED_MISS_AT_3: string[] = [];

function missAt3(report: EvaluationReport, cases: readonly SearchEvalCase[]): string[] {
  const byId = new Map(cases.map((testCase) => [testCase.id, testCase]));
  const misses: string[] = [];
  for (const record of report.perCase ?? []) {
    const testCase = byId.get(record.id);
    if (!testCase) continue;
    const relevant = new Set(
      testCase.expectations
        .filter((expectation) => expectation.gain >= 2)
        .map((expectation) => expectation.tool),
    );
    if (!record.ranked.slice(0, 3).some((result) => relevant.has(result.name))) {
      misses.push(record.id);
    }
  }
  return misses.toSorted();
}

describe('search quality gate (frozen slice)', () => {
  const fixture = buildSearchQualityFixture();
  const split = splitTuneFrozen(fixture.cases);

  it('freezes a non-empty, disjoint slice of the fixture', () => {
    expect(split.frozen.length).toBe(EXPECTED_FROZEN_CASES);
    const tuneIds = new Set(split.tune.map((testCase) => testCase.id));
    expect(split.frozenIds.filter((id) => tuneIds.has(id))).toEqual([]);
  });

  it('holds the shipped defaults above the recorded frozen floors', async () => {
    const report = await runSearchEvaluation({
      corpus: 'fixture',
      cases: split.frozen,
      latencyRepeats: 1,
      include: { perCase: true, significance: false, ledger: false },
    });

    expect(report.status).toBe('ok');
    expect(report.corpus.caseCount).toBe(EXPECTED_FROZEN_CASES);
    expect(report.aggregate.mrrAt10).toBeGreaterThanOrEqual(MRR_AT_10_FLOOR);
    expect(report.aggregate.ndcgAt10).toBeGreaterThanOrEqual(NDCG_AT_10_FLOOR);
    expect(report.aggregate.pAt3).toBeGreaterThanOrEqual(P_AT_3_FLOOR);
    expect(missAt3(report, split.frozen)).toEqual(EXPECTED_MISS_AT_3);
  });

  it('reports the activation state it ran with', async () => {
    // Guard against a silent regression to "no active tools": the frozen floor
    // above is only comparable while the activation set stays empty.
    const report = await runSearchEvaluation({
      corpus: 'fixture',
      cases: split.frozen.slice(0, 5),
      latencyRepeats: 1,
      include: { perCase: false, significance: false, ledger: false },
    });
    expect(report.config.activeToolNames).toEqual([]);
  });
});
