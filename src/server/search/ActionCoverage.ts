/**
 * Action coverage for workflow-shaped queries.
 *
 * A recorded query that names several operations ("switch browser tab, select
 * a page index, list tabs") does not have one right answer: the user needs a
 * tutorial's worth of steps. The lexical stack answers it with three tools for
 * whichever step scored best — measured on the 33-case realtime corpus, only
 * 44% of the named actions appear anywhere in the top-3.
 *
 * This step keeps rank 1 (the best single answer, measured: registry P@1 1.000
 * and realtime strict hit@1 unchanged) and fills the remaining head slots with
 * the best-scoring tool for each *distinct* action verb the query names, taken
 * in query order. Measured: realtime strict hit@3 63.6% → 69.7%, verb coverage
 * in the top-3 44% → 67%, registry metrics unchanged.
 *
 * Rejected alternatives, measured on the same corpora:
 *   - prepending the verb tools (rank 1 included): registry hit@1 −1.8pp;
 *   - reordering the head by summed name-token IDF: registry hit@1 −22pp.
 */

/**
 * Imperative verbs that name a distinct operation in this catalog.
 *
 * Words that are a noun in most tool names and queries are excluded on
 * purpose: `submit`, `report`, `trace`, `log`, `mock`, `diff`, `dump`, `patch`,
 * `scan`, `search`, `step`, `take`, `record`, `play` and `request` all appear
 * as the object of another verb ("click the submit button", "capture every
 * network request body"), and counting them turned one task into a workflow.
 * A tool still matches a trimmed word through its name (`page_submit_form`),
 * because matching is against the query, not the catalog.
 */
export const ACTION_VERBS: ReadonlySet<string> = new Set([
  'analyze',
  'apply',
  'attach',
  'block',
  'build',
  'call',
  'capture',
  'clear',
  'click',
  'close',
  'compare',
  'connect',
  'craft',
  'create',
  'debug',
  'decode',
  'delete',
  'deploy',
  'detach',
  'detect',
  'disable',
  'disconnect',
  'discover',
  'dispatch',
  'enable',
  'encode',
  'enumerate',
  'evaluate',
  'execute',
  'export',
  'extract',
  'fetch',
  'find',
  'finish',
  'flush',
  'focus',
  'get',
  'grab',
  'hook',
  'import',
  'init',
  'inject',
  'inspect',
  'install',
  'intercept',
  'launch',
  'list',
  'load',
  'monitor',
  'navigate',
  'open',
  'parse',
  'pause',
  'press',
  'read',
  'reload',
  'remove',
  'replay',
  'reset',
  'resolve',
  'resume',
  'run',
  'save',
  'scrape',
  'select',
  'send',
  'set',
  'show',
  'sniff',
  'spawn',
  'start',
  'stop',
  'switch',
  'trigger',
  'type',
  'uninstall',
  'update',
  'upload',
  'wait',
  'watch',
  'write',
]);

/**
 * Query length below which a query is one request, not a workflow.
 *
 * "click then type" names two verbs but one task; the shipped multi-intent
 * policy in `scripts/search-tune/realtime-metrics.ts` draws the same line at
 * six words, and the two must agree or the metric and the behaviour describe
 * different populations.
 */
const WORKFLOW_MIN_WORDS = 6;

/** Distinct actions a query has to name before the head is filled. */
const WORKFLOW_MIN_VERBS = 2;

/** Word tokens, lowercased; CJK runs stay whole and never match ACTION_VERBS. */
function words(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((token) => token.length > 0);
}

/** Tool-name components (`browser_select_tab` → browser, select, tab). */
function nameParts(toolName: string): string[] {
  return toolName.toLowerCase().split(/[_-]/);
}

/** Distinct action verbs named by the query, in the order they appear. */
export function extractActionVerbs(query: string): string[] {
  const verbs: string[] = [];
  for (const word of words(query)) {
    if (ACTION_VERBS.has(word) && !verbs.includes(word)) verbs.push(word);
  }
  return verbs;
}

/**
 * Keep `results[0]` and fill the next `head` slots with one tool per unclaimed
 * action verb. Returns the input array unchanged when the query is not
 * workflow-shaped or when nothing better can be promoted.
 */
export function promoteActionCoverage<T extends { name: string }>(
  results: readonly T[],
  query: string,
  head = 3,
): T[] {
  if (results.length <= 1 || head <= 1) return [...results];
  const tokens = words(query);
  if (tokens.length < WORKFLOW_MIN_WORDS) return [...results];
  const verbs = extractActionVerbs(query);
  if (verbs.length < WORKFLOW_MIN_VERBS) return [...results];

  const top = results[0]!;
  const promoted: T[] = [top];
  const used = new Set<string>([top.name]);
  const claimed = new Set(nameParts(top.name).filter((part) => verbs.includes(part)));

  for (const verb of verbs) {
    if (promoted.length >= head) break;
    if (claimed.has(verb)) continue;
    const candidate = results.find(
      (result) => !used.has(result.name) && nameParts(result.name).includes(verb),
    );
    if (candidate === undefined) continue;
    promoted.push(candidate);
    used.add(candidate.name);
    claimed.add(verb);
  }
  // One promotion is not coverage: a workflow query with a single claimed
  // action would just shuffle the head for no gain.
  if (promoted.length < 2) return [...results];
  return [...promoted, ...results.filter((result) => !used.has(result.name))];
}
