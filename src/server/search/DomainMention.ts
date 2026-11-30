/**
 * "Did the query name this tool's domain?"
 *
 * Kept as a predicate rather than inline engine code so the rule can be tested
 * without a corpus: the boost it gates is only meaningful when compared across
 * corpora, but the decision itself is one line of set logic.
 */
import { foldTokenSetWithMode } from './QueryNormalizer';

/** Query tokens folded to the boundary plural (`processes` → `process`). */
export function foldPluralTokens(tokens: Iterable<string>): ReadonlySet<string> {
  const folded = new Set<string>();
  for (const token of tokens) folded.add(foldTokenSetWithMode(token, 'plural'));
  return folded;
}

/**
 * True when a domain word appears in the query.
 *
 * `domainParts` are the name's components (`binary-instrument` → binary,
 * instrument); both sides are plural-folded so `processes` names the `process`
 * domain.
 */
export function matchesDomainName(
  domainParts: Iterable<string>,
  foldedQueryTokens: ReadonlySet<string>,
): boolean {
  for (const part of domainParts) {
    if (foldedQueryTokens.has(foldTokenSetWithMode(part, 'plural'))) return true;
  }
  return false;
}
