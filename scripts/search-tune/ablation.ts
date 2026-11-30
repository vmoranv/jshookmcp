/**
 * The 18 scoring mechanisms of the Search engine, grouped into 9 groups.
 *
 * Every descriptor carries a concrete neutraliser (`env` or `searchConfig`):
 * a mechanism without one cannot be measured, and an unmeasurable row is
 * indistinguishable from a zero once published. Env-based neutralisation must
 * be applied before the constants module loads, so runners spawn a child
 * process rather than mutating process.env in place.
 */

import type { SearchEvalCase } from '../../tests/server/search/fixtures/search-quality.fixture';
import type { SearchConfig } from '../../src/types/config';
import { WorkflowTransitionGraph } from '../../src/server/search/WorkflowTransitionGraph';

export const MECHANISM_GROUPS = [
  'index',
  'lexical',
  'query',
  'fusion',
  'rerank',
  'intent',
  'graph',
  'state',
  'calibration',
] as const;

export type MechanismGroup = (typeof MECHANISM_GROUPS)[number];

export interface MechanismDescriptor {
  readonly id: string;
  readonly group: MechanismGroup;
  readonly label: string;
  /**
   * The mechanism only exists while the session has active tools, so an
   * ablation measured on a stateless session would report a structural zero.
   * Runners must evaluate with a synthetic active set (see `activeState`).
   */
  readonly requiresActiveSession?: boolean;
  /** Constants-module env overrides; require a child process to take effect. */
  readonly env?: Readonly<Record<string, string>>;
  /** SearchConfig overrides applied at engine construction. */
  readonly searchConfig?: Partial<SearchConfig>;
  /**
   * Config that must hold in BOTH arms. A mechanism that only exists once it is
   * configured (intent rules) would otherwise measure the absence of config
   * rather than the absence of the stage.
   */
  readonly referenceSearchConfig?: Partial<SearchConfig>;
  readonly note?: string;
  /**
   * Why this mechanism could not fire on the current corpus/config. Only
   * meaningful for rows that measured exactly zero with every case tied: that is
   * a coverage gap, and the gap is what has to be closed before any verdict.
   */
  readonly inertHint?: string;
}

/**
 * Intent rules used only by the intent-bands ablation.
 *
 * The shipped default has no rules, so the band has nothing to do; measuring
 * the stage therefore requires a rule set in both arms. These map a workflow
 * keyword to the tool it implies — the same shape a user would author, not a
 * copy of any case's label.
 */
const PROBE_INTENT_RULES: SearchConfig['intentToolBoostRules'] = [
  { pattern: '\\bmemory\\b', boosts: [{ tool: 'memory_scan', bonus: 3 }] },
  { pattern: '\\bhook(s|ed)?\\b', boosts: [{ tool: 'manage_hooks', bonus: 3 }] },
  {
    pattern: '\\b(interceptor|intercept)\\b',
    boosts: [{ tool: 'console_inject_fetch_interceptor', bonus: 3 }],
  },
  { pattern: '\\bworkflow\\b', boosts: [{ tool: 'run_extension_workflow', bonus: 3 }] },
  { pattern: '\\bcertificate\\b', boosts: [{ tool: 'tls_parse_certificate', bonus: 3 }] },
  { pattern: '\\bsyscalls?\\b', boosts: [{ tool: 'syscall_capture_events', bonus: 3 }] },
];

export const SEARCH_MECHANISMS: readonly MechanismDescriptor[] = [
  {
    id: 'field-weights',
    group: 'index',
    label: 'field weighting (name/domain/description/params/scene)',
    env: {
      SEARCH_NAME_TOKEN_WEIGHT: '1',
      SEARCH_DOMAIN_TOKEN_WEIGHT: '1',
      SEARCH_DESC_TOKEN_WEIGHT: '1',
      SEARCH_PARAM_TOKEN_WEIGHT: '1',
      SEARCH_SCENE_KEYWORD_WEIGHT: '1',
    },
    note:
      'Weights are float multipliers stamped on postings, not token repeats, so 1 is an exact ' +
      'neutral value. 1 (not "any equal c") is required: RRF and intent bands add ABSOLUTE ' +
      'magnitudes to the score, so rescaling BM25 would move those ratios too. Residual ' +
      'name preference survives in SEARCH_EXACT_NAME_MATCH_MULTIPLIER, the name-coverage ' +
      'bonus and ReRanker queryToolNameMatch — this ablates the postings weighting only.',
  },
  {
    id: 'bm25-core',
    group: 'lexical',
    label: 'BM25 lexical scorer',
    searchConfig: { enableBm25: false },
    note:
      'Guards scorePostings, so direct and prefix terms both vanish on the quick and full ' +
      'paths. Expect a floor, not a zero: multipliers, boosts and rerank still run, so ' +
      'queries whose only lexical hit was a term now return fewer or no rows.',
  },
  {
    id: 'exact-prefix',
    group: 'lexical',
    label: 'exact-name and prefix multipliers',
    env: {
      SEARCH_EXACT_NAME_MATCH_MULTIPLIER: '1',
      SEARCH_PREFIX_MATCH_MULTIPLIER: '1',
    },
  },
  {
    id: 'coverage',
    group: 'lexical',
    label: 'coverage precision factor',
    env: { SEARCH_COVERAGE_PRECISION_FACTOR: '0' },
  },
  {
    id: 'synonym-expansion',
    group: 'query',
    label: 'synonym expansion',
    env: { SEARCH_SYNONYM_EXPANSION_LIMIT: '0' },
  },
  {
    id: 'cjk-aliases',
    group: 'query',
    label: 'CJK query aliases',
    searchConfig: { cjkQueryAliases: [] },
  },
  {
    id: 'explicit-mention',
    group: 'query',
    label: 'explicit tool-name promotion',
    searchConfig: { enableExplicitMention: false },
    note:
      'Additive lift (>= 1), so disabling it can remove a named tool from the result set ' +
      'entirely when that tool had no other positive score.',
  },
  {
    id: 'out-of-domain-gate',
    group: 'query',
    label: 'out-of-domain vocabulary rejection',
    searchConfig: { enableOutOfDomainGating: false },
    note:
      'One flag covers two behaviours: the hard rejection (result set -> []) and the ' +
      'multi-token term-drift down-weight (scores only). The recorded delta is their sum, ' +
      'inseparably; sibling rejection paths (empty content tokens, degenerate probe, ' +
      'confidence floor) stay active, so this is a partial neutralisation.',
  },
  {
    id: 'rrf-fusion',
    group: 'fusion',
    label: 'RRF score fusion',
    env: { SEARCH_RRF_BM25_BLEND: '0' },
    note:
      'The blend is ADDITIVE (scores += rrf * SEARCH_RRF_RESCALE_FACTOR * blend), so blend 0 ' +
      'is a bit-identical no-op rather than a reshuffle — the earlier "range tops at 0.8" ' +
      'note confused the tuning grid bound with a functional limit.',
  },
  {
    id: 'rule-rerank',
    group: 'rerank',
    label: 'rule-based lexical re-rank multipliers',
    env: {
      RERANK_MAINTENANCE_PENALTY: '1',
      RERANK_STATELESS_INTERACTIVE_PENALTY: '1',
      RERANK_STATELESS_CORE_PENALTY: '1',
      RERANK_STATELESS_COMPUTE_BOOST: '1',
      RERANK_STATELESS_SPECIFIC_TOOL_BOOST: '1',
      RERANK_BROWSER_LAUNCH_BOOST: '1',
      RERANK_BROWSER_ATTACH_BOOST: '1',
      RERANK_NETWORK_MONITOR_BOOST: '1',
      RERANK_NETWORK_GET_REQUESTS_BOOST: '1',
    },
    note: 'Neutralises multipliers; MMR ordering may still move results.',
  },
  {
    id: 'intent-bands',
    group: 'intent',
    label: 'intent bonus bands',
    searchConfig: { enableIntentBonusBands: false },
    referenceSearchConfig: { intentToolBoostRules: PROBE_INTENT_RULES },
    note:
      'Shipped defaults carry an empty intentToolBoostRules list, so the expected contribution ' +
      'here is exactly 0 with every case tied: that is a fact about the shipped configuration, ' +
      'not about the code. The switch is independent of rule presence (clearing the rules would ' +
      'also make the confidence-floor gate fire for every non-explicit query, which is a ' +
      'different experiment); a unit test with rules configured proves the switch suppresses ' +
      'the band.',
    inertHint: 'intentToolBoostRules ships empty, so no band can be applied.',
  },
  {
    id: 'category-profiles',
    group: 'intent',
    label: 'query-category domain boosts',
    searchConfig: { queryCategoryProfiles: [] },
  },
  {
    id: 'affinity-hub',
    group: 'graph',
    label: 'affinity graph and domain-hub expansion',
    env: {
      SEARCH_AFFINITY_BOOST_FACTOR: '0',
      SEARCH_AFFINITY_BASE_WEIGHT: '0',
      SEARCH_DOMAIN_HUB_BOOST_MULTIPLIER: '1',
      SEARCH_DOMAIN_HUB_THRESHOLD: '8',
    },
  },
  {
    id: 'workflow-transition',
    group: 'graph',
    label: 'workflow transition boosts',
    searchConfig: { enableWorkflowTransitions: false },
    requiresActiveSession: true,
    note:
      'Neutral value is boolean false, not 0. The state the prior acts on is built from ' +
      'WorkflowTransitionGraph.getPredecessorTools(gold tool), i.e. the session the graph ' +
      'itself declares plausible; absolute scores are therefore optimistic and only the ' +
      'paired delta is meaningful.',
  },
  {
    id: 'tier-penalty',
    group: 'state',
    label: 'profile tier penalty',
    env: {
      SEARCH_TIER_PENALTY: '1',
      SEARCH_TIER_PENALTY_SEARCH: '1',
      SEARCH_TIER_PENALTY_WORKFLOW: '1',
      SEARCH_TIER_PENALTY_FULL: '1',
    },
  },
  {
    id: 'recency',
    group: 'state',
    label: 'recency boost',
    env: { SEARCH_RECENCY_MAX_BOOST: '0' },
  },
  {
    id: 'confidence-floor',
    group: 'calibration',
    label: 'calibrated confidence floor',
    searchConfig: { enableScoreCalibration: false },
    note:
      'Pure rejection, so disabling it changes the result SET (queries the floor rejected ' +
      'return rows again), not just ordering. The threshold stays a module constant; the ' +
      'switch removes the gate.',
  },
];

/**
 * Session state for mechanisms that only exist while tools are active.
 *
 * The state is the declared predecessors of the case's relevant tool: the graph
 * says "if you just used X, Y becomes likely", so a query whose answer is Y is
 * exactly the query a session holding X would ask. Derived from the label, so
 * absolute scores are optimistic — the recorded delta is paired against an
 * identical-state run without the mechanism, which is what makes it an ablation
 * and not a benchmark.
 *
 * Cases with no predecessor in the graph get no entry: their prior contribution
 * is structurally zero and inventing state for them would measure noise.
 */
export function activeStateForCases(
  cases: readonly SearchEvalCase[],
): Readonly<Record<string, readonly string[]>> {
  const state: Record<string, readonly string[]> = {};
  for (const testCase of cases) {
    const active = new Set<string>();
    for (const expectation of testCase.expectations) {
      if (expectation.gain < 2) continue;
      for (const predecessor of WorkflowTransitionGraph.getPredecessorTools(expectation.tool)) {
        active.add(predecessor);
      }
    }
    if (active.size > 0) state[testCase.id] = [...active].toSorted();
  }
  return state;
}

export function getMechanism(id: string): MechanismDescriptor | undefined {
  return SEARCH_MECHANISMS.find((mechanism) => mechanism.id === id);
}

export function mechanismsByGroup(group: MechanismGroup): readonly MechanismDescriptor[] {
  return SEARCH_MECHANISMS.filter((mechanism) => mechanism.group === group);
}

/** Structural invariants; returns human-readable errors (empty = valid). */
export function validateMechanisms(
  mechanisms: readonly MechanismDescriptor[] = SEARCH_MECHANISMS,
): readonly string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  const groups = new Set<string>(MECHANISM_GROUPS);
  for (const mechanism of mechanisms) {
    if (seen.has(mechanism.id)) errors.push(`duplicate id: ${mechanism.id}`);
    seen.add(mechanism.id);
    if (!groups.has(mechanism.group))
      errors.push(`unknown group: ${mechanism.id} -> ${mechanism.group}`);
    if (!mechanism.env && !mechanism.searchConfig) {
      errors.push(`no neutraliser: ${mechanism.id}`);
    }
  }
  return errors;
}
