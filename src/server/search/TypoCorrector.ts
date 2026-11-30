/**
 * Query-side correction of tokens the catalog does not contain.
 *
 * WHY THIS EXISTS
 * ---------------
 * A misspelled word contributes nothing: the token has no postings, so the
 * ranking is decided by the remaining words alone. On the 743-tool catalog
 * that is not a graceful degradation — "nagivate page" dropped `page_navigate`
 * out of the top 10 entirely and answered with `memory_guard_pages`, because
 * `page` alone (df 86/743) carried no discriminative signal. Approximate
 * matching against the catalog vocabulary is what turns the typo back into the
 * word the user meant.
 *
 * WHY DAMERAU (TRANSPOSITIONS)
 * ---------------------------
 * The most common typo is two adjacent characters swapped ("nagivate" for
 * "navigate" is a two-position swap). Plain Levenshtein charges 2 for that and
 * would need a budget large enough to also admit real words; Damerau charges 1,
 * so the budget can stay tight.
 *
 * The comparisons are bounded: once the distance exceeds the budget the scan
 * for that candidate stops, because a candidate that is already worse than the
 * best admissible answer cannot win.
 */

/** Longest edit distance worth trying for a token of this length. */
export function correctionBudget(tokenLength: number): number {
  if (tokenLength < 4) return 0;
  if (tokenLength <= 5) return 1;
  return 2;
}

/**
 * Optimal-string-alignment distance, capped at `max`.
 * Returns `max + 1` when the true distance exceeds the cap.
 */
export function boundedEditDistance(a: string, b: string, max: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const zeroRow = (): number[] => Array.from({ length: cols }, () => 0);
  let prev2: number[] = zeroRow();
  let prev: number[] = zeroRow();
  let curr: number[] = zeroRow();
  for (let j = 0; j < cols; j++) prev[j] = j;

  for (let i = 1; i < rows; i++) {
    curr[0] = i;
    let rowMin = curr[0]!;
    for (let j = 1; j < cols; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      let value = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      // Transposition of the last two characters.
      if (
        i > 1 &&
        j > 1 &&
        a.charCodeAt(i - 1) === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === b.charCodeAt(j - 1)
      ) {
        value = Math.min(value, prev2[j - 2]! + 1);
      }
      curr[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return max + 1;
    const recycled = prev2;
    prev2 = prev;
    prev = curr;
    curr = recycled;
  }
  const distance = prev[cols - 1]!;
  return distance > max ? max + 1 : distance;
}

export interface CorrectionCandidate {
  token: string;
  df: number;
}

/**
 * Pick the catalog word a misspelled token most likely meant.
 *
 * Ordering: smallest distance first; a tie goes to the more common word (a
 * higher document frequency is the safer linguistic prior for "what did the
 * user mean"); a remaining tie goes to the lexicographically first, so the
 * result never depends on candidate enumeration order.
 */
export function chooseCorrection(
  token: string,
  candidates: Iterable<CorrectionCandidate>,
  budget: number,
): string | null {
  let best: CorrectionCandidate | null = null;
  let bestDistance = budget + 1;
  for (const candidate of candidates) {
    if (candidate.token === token) continue;
    const distance = boundedEditDistance(token, candidate.token, budget);
    if (distance > budget) continue;
    if (
      best === null ||
      distance < bestDistance ||
      (distance === bestDistance && candidate.df > best.df) ||
      (distance === bestDistance && candidate.df === best.df && candidate.token < best.token)
    ) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best?.token ?? null;
}
