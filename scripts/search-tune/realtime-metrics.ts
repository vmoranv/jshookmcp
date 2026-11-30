/**
 * Scoring for the realtime (recorded-usage) corpus.
 *
 * The curated corpora carry judged expectations; a recorded query carries only
 * "the tool this user ended up using". Two things follow, and both are policy,
 * not math:
 *
 *   1. The label is not ground truth. Long queries ask for a whole workflow
 *      ("attach, navigate, then evaluate") and the recorded tool is whichever
 *      step the user needed first. Treating a sibling in the same domain as a
 *      miss punishes queries that no single answer could satisfy.
 *   2. A domain hit is a weak claim. It says the family was right, not that the
 *      tool was. So the family score is reported as the headline and the strict
 *      score is kept beside it — never instead of it.
 *
 * The middle ground implemented here: `family` counts any tool from the gold
 * tool's domain as relevant at rank ≤ 3 (what the user needed was "a frida
 * tool"), `strict` keeps the exact-tool measurement, and queries that name two
 * or more distinct actions are tagged `multiIntent` and excluded from the
 * strict top-1 figure — they are measured, just not as if one tool were the
 * answer.
 */

import { ACTION_VERBS } from '../../src/server/search/ActionCoverage';

const MIN_MULTI_INTENT_WORDS = 6;
const MIN_MULTI_INTENT_VERBS = 2;

/** Lower-cased word tokens; CJK text stays one token per character run. */
function words(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter((word) => word.length > 0);
}

/**
 * A query asks for more than one action, so no single tool answers it.
 * Deliberately conservative: a long query with one verb is still a single
 * intent ("capture and inspect network requests made by the page ... need to
 * see request headers"), and it must keep counting against the strict figure.
 */
export function isMultiIntentQuery(query: string): boolean {
  const tokens = words(query);
  if (tokens.length < MIN_MULTI_INTENT_WORDS) return false;
  const verbs = new Set<string>();
  for (const token of tokens) {
    if (ACTION_VERBS.has(token)) verbs.add(token);
  }
  return verbs.size >= MIN_MULTI_INTENT_VERBS;
}

export interface RankedTool {
  readonly name: string;
}

export interface RealtimeCaseInput {
  readonly id: string;
  readonly query: string;
  readonly gold: string;
}

export interface RateBlock {
  readonly cases: number;
  readonly hitAt1: number;
  readonly hitAt3: number;
  readonly mrrAt3: number;
}

export interface RealtimeSummary {
  readonly cases: number;
  readonly multiIntent: number;
  /** Any tool from the gold tool's domain, at rank <= 3. */
  readonly family: RateBlock;
  /** The exact recorded tool. */
  readonly strict: RateBlock;
  /** Exact tool, single-intent queries only — the honest top-1 figure. */
  readonly strictSingleIntent: RateBlock;
}

function rate(
  rows: ReadonlyArray<{
    readonly ranked: readonly RankedTool[];
    readonly relevantAt: (rank: number, name: string) => boolean;
  }>,
): RateBlock {
  let hitAt1 = 0;
  let hitAt3 = 0;
  let mrr = 0;
  for (const row of rows) {
    let first = 0;
    for (let i = 0; i < Math.min(3, row.ranked.length); i++) {
      if (row.relevantAt(i + 1, row.ranked[i]!.name)) {
        first = i + 1;
        break;
      }
    }
    if (first === 1) hitAt1++;
    if (first > 0) {
      hitAt3++;
      mrr += 1 / first;
    }
  }
  const n = Math.max(1, rows.length);
  return {
    cases: rows.length,
    hitAt1: hitAt1 / n,
    hitAt3: hitAt3 / n,
    mrrAt3: mrr / n,
  };
}

/**
 * @param domainOf tool name → domain id; unknown names make the family test
 *   fall back to exact matching, so a renamed tool cannot inflate the score.
 */
export function summarizeRealtime(
  cases: readonly RealtimeCaseInput[],
  rankedByCaseId: ReadonlyMap<string, readonly RankedTool[]>,
  domainOf: (toolName: string) => string | undefined,
): RealtimeSummary {
  const rows = cases.map((testCase) => ({
    testCase,
    ranked: rankedByCaseId.get(testCase.id) ?? [],
  }));
  const familyRows = rows.map(({ testCase, ranked }) => ({
    ranked,
    relevantAt: (_rank: number, name: string) => {
      if (name === testCase.gold) return true;
      const goldDomain = domainOf(testCase.gold);
      return goldDomain !== undefined && domainOf(name) === goldDomain;
    },
  }));
  const strictRows = rows.map(({ testCase, ranked }) => ({
    ranked,
    relevantAt: (_rank: number, name: string) => name === testCase.gold,
  }));
  const singleIntentStrict = rows
    .filter(({ testCase }) => !isMultiIntentQuery(testCase.query))
    .map(({ testCase, ranked }) => ({
      ranked,
      relevantAt: (_rank: number, name: string) => name === testCase.gold,
    }));
  return {
    cases: rows.length,
    multiIntent: rows.length - singleIntentStrict.length,
    family: rate(familyRows),
    strict: rate(strictRows),
    strictSingleIntent: rate(singleIntentStrict),
  };
}
