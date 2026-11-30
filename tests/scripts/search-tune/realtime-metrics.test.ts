/**
 * Realtime scoring policy (scripts/search-tune/realtime-metrics.ts).
 *
 * The recorded tool is a weak label: a query that names two actions is
 * satisfied by any sibling in the same domain, so the three blocks measure
 * different claims and must not be collapsed into one another.
 */
import { describe, expect, it } from 'vitest';
import {
  isMultiIntentQuery,
  summarizeRealtime,
} from '../../../scripts/search-tune/realtime-metrics';
import type { RealtimeCaseInput } from '../../../scripts/search-tune/realtime-metrics';

const CASES: RealtimeCaseInput[] = [
  { id: 'a', query: 'list running processes', gold: 'process_list' },
  { id: 'b', query: 'attach chrome then navigate then evaluate javascript', gold: 'page_evaluate' },
  { id: 'c', query: 'capture network requests', gold: 'network_get_requests' },
];

const DOMAINS: Record<string, string> = {
  process_list: 'process',
  process_find: 'process',
  frida_list_processes: 'binary-instrument',
  page_evaluate: 'browser',
  page_navigate: 'browser',
  browser_attach: 'browser',
  network_get_requests: 'network',
  network_replay_request: 'network',
  network_intercept: 'network',
};

const domainOf = (name: string): string | undefined => DOMAINS[name];

const ranked = (names: string[]) => names.map((name) => ({ name }));

describe('isMultiIntentQuery', () => {
  it('requires both length and distinct verbs', () => {
    expect(isMultiIntentQuery('attach chrome then navigate then evaluate javascript')).toBe(true);
    // Two verbs, too short to be a workflow.
    expect(isMultiIntentQuery('click then type')).toBe(false);
    // Long, but one action.
    expect(isMultiIntentQuery('capture every network request body the page sent')).toBe(false);
    // One verb repeated is one intent.
    expect(isMultiIntentQuery('click the submit button on the confirmation dialog')).toBe(false);
  });
});

describe('summarizeRealtime', () => {
  const rankedByCaseId = new Map([
    // Sibling in the same domain only: a family hit, a strict miss.
    ['a', ranked(['frida_list_processes', 'process_find', 'process_list'])],
    // Recorded tool outside the top-3: the workflow query never resolves.
    ['b', ranked(['browser_attach', 'page_navigate'])],
    ['c', ranked(['network_replay_request', 'network_intercept', 'network_get_requests'])],
  ]);

  it('scores family by domain and strict by tool', () => {
    const summary = summarizeRealtime(CASES, rankedByCaseId, domainOf);
    expect(summary.cases).toBe(3);
    expect(summary.multiIntent).toBe(1);
    // Case a's top-1 is a Frida tool (cross-domain); b and c are same-domain.
    expect(summary.family.hitAt1).toBeCloseTo(2 / 3, 6);
    expect(summary.family.hitAt3).toBe(1);
    // Cases a and c land the recorded tool at #3; b never surfaces it.
    expect(summary.strict.hitAt3).toBeCloseTo(2 / 3, 6);
    expect(summary.strict.mrrAt3).toBeCloseTo(2 / 9, 6);
  });

  it('excludes multi-intent queries from the strict single-intent block', () => {
    const summary = summarizeRealtime(CASES, rankedByCaseId, domainOf);
    // Case b (three actions) leaves both denominators: its #3 tool is not
    // evidence that one query had one answer.
    expect(summary.strictSingleIntent.cases).toBe(2);
    expect(summary.strictSingleIntent.hitAt3).toBe(1);
    expect(summary.strictSingleIntent.mrrAt3).toBeCloseTo(1 / 3, 6);
  });

  it('treats a missing ranking as a miss at every rank', () => {
    const summary = summarizeRealtime([CASES[0]!], new Map([['a', ranked([])]]), domainOf);
    expect(summary.family).toEqual({ cases: 1, hitAt1: 0, hitAt3: 0, mrrAt3: 0 });
  });
});
