/**
 * Deterministic tune/frozen split for search evaluation.
 *
 * `holdout.ts` splits *randomly* (seeded, stratified by tag) so a candidate can
 * be tuned on one slice and checked on the other within a single run. That is a
 * generalisation check, not a governance boundary: `optimize.ts` re-draws the
 * split every run, so a case that was holdout yesterday can be evolve today.
 *
 * This module draws the other kind of boundary — the frozen set is assigned by
 * hashing the *case id*, never by position. Consequences:
 *
 *   1. Adding a case never moves an existing one. A frozen case stays frozen
 *      for every future run, so a threshold calibrated on it stays honest.
 *   2. `optimize.ts` can exclude the frozen ids without ever seeing their
 *      content mattering: selection never touches them.
 *   3. The gate can be recomputed on a machine that never ran the optimizer.
 *
 * Pure: no I/O, no env reads, no global state.
 */

import { createHash } from 'node:crypto';

import type { SearchEvalCase } from '../../tests/server/search/fixtures/search-quality.fixture';

/** Salt versioning the hash. Changing it reshuffles every case — bump deliberately. */
export const FROZEN_SPLIT_SALT = 'search-frozen-v1';

/** Fraction of cases routed to `frozen`. Held-out, so keep it a minority. */
export const FROZEN_RATIO_DEFAULT = 0.3;

export interface FrozenSplitOptions {
  /** Fraction of cases that must land in `frozen`; clamped to (0, 1). */
  readonly frozenRatio?: number;
  /** Hash salt; defaults to {@link FROZEN_SPLIT_SALT}. */
  readonly salt?: string;
}

export interface FrozenSplit {
  /** Cases the optimizer MAY tune on. */
  readonly tune: readonly SearchEvalCase[];
  /** Cases the optimizer must never read; only gates are computed here. */
  readonly frozen: readonly SearchEvalCase[];
  readonly frozenRatio: number;
  readonly salt: string;
  /** Frozen ids in input order — stable inputs give stable output. */
  readonly frozenIds: readonly string[];
}

/**
 * Map a case id to a [0, 1) bucket. Uniform under the hash, so a threshold on
 * this number selects an unbiased subset while staying a pure function of the
 * id — the property a positional split cannot offer.
 */
export function caseHashBucket(id: string, salt: string = FROZEN_SPLIT_SALT): number {
  const digest = createHash('sha256').update(`${salt}\u0000${id}`).digest();
  return digest.readUInt32BE(0) / 0x1_0000_0000;
}

export function isFrozenCase(id: string, options: FrozenSplitOptions = {}): boolean {
  const ratio = clampRatio(options.frozenRatio ?? FROZEN_RATIO_DEFAULT);
  return caseHashBucket(id, options.salt ?? FROZEN_SPLIT_SALT) < ratio;
}

/**
 * Partition cases by hashed id.
 *
 * Guarantees, in order of precedence:
 *   1. Every case lands in exactly one slice.
 *   2. With two or more cases both slices are non-empty — an empty frozen slice
 *      would make every gate vacuously pass, and an empty tune slice would
 *      make the optimizer's score meaningless.
 *   3. Slice sizes track `frozenRatio` as closely as hashing allows; the
 *      non-empty correction above can move exactly one case.
 *   4. Input order never influences membership.
 */
export function splitTuneFrozen(
  cases: readonly SearchEvalCase[],
  options: FrozenSplitOptions = {},
): FrozenSplit {
  const ratio = clampRatio(options.frozenRatio ?? FROZEN_RATIO_DEFAULT);
  const salt = options.salt ?? FROZEN_SPLIT_SALT;

  const buckets = new Map<string, number>();
  for (const testCase of cases) {
    buckets.set(testCase.id, caseHashBucket(testCase.id, salt));
  }

  let frozen = cases.filter((testCase) => buckets.get(testCase.id)! < ratio);
  let tune = cases.filter((testCase) => buckets.get(testCase.id)! >= ratio);

  if (cases.length >= 2 && frozen.length === 0) {
    // No hash landed under the threshold: free the highest-bucket case rather
    // than shipping an empty frozen slice, which would pass every gate.
    const promote = byBucket(buckets, cases, 'desc')[0]!;
    frozen = [promote];
    tune = cases.filter((testCase) => testCase.id !== promote.id);
  } else if (cases.length >= 2 && tune.length === 0) {
    const release = byBucket(buckets, cases, 'asc')[0]!;
    tune = [release];
    frozen = cases.filter((testCase) => testCase.id !== release.id);
  }

  return {
    tune,
    frozen,
    frozenRatio: ratio,
    salt,
    frozenIds: frozen.map((testCase) => testCase.id),
  };
}

/** Provenance record for baseline artifacts: shapes only, never case content. */
export interface FrozenSplitProvenance {
  readonly salt: string;
  readonly frozenRatio: number;
  readonly tune: number;
  readonly frozen: number;
  readonly frozenIds: readonly string[];
}

export function describeFrozenSplit(split: FrozenSplit): FrozenSplitProvenance {
  return {
    salt: split.salt,
    frozenRatio: split.frozenRatio,
    tune: split.tune.length,
    frozen: split.frozen.length,
    frozenIds: split.frozenIds,
  };
}

function byBucket(
  buckets: ReadonlyMap<string, number>,
  cases: readonly SearchEvalCase[],
  direction: 'asc' | 'desc',
): SearchEvalCase[] {
  const sign = direction === 'asc' ? 1 : -1;
  return [...cases].toSorted(
    (a, b) => sign * (buckets.get(a.id)! - buckets.get(b.id)!) || a.id.localeCompare(b.id),
  );
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return FROZEN_RATIO_DEFAULT;
  return Math.min(0.9, Math.max(0.1, value));
}
