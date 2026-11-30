import { describe, expect, it } from 'vitest';

import {
  MECHANISM_GROUPS,
  SEARCH_MECHANISMS,
  activeStateForCases,
  mechanismsByGroup,
  validateMechanisms,
} from '../../../scripts/search-tune/ablation';
import type { SearchEvalCase } from '../../server/search/fixtures/search-quality.fixture';

describe('mechanism registry', () => {
  it('holds exactly the 17 mechanisms with unique ids', () => {
    expect(SEARCH_MECHANISMS).toHaveLength(17);
    expect(new Set(SEARCH_MECHANISMS.map((mechanism) => mechanism.id)).size).toBe(17);
  });

  it('covers every group at least once', () => {
    const covered = new Set(SEARCH_MECHANISMS.map((mechanism) => mechanism.group));
    for (const group of MECHANISM_GROUPS) {
      expect(covered.has(group)).toBe(true);
      expect(mechanismsByGroup(group).length).toBeGreaterThan(0);
    }
  });

  it('passes structural validation', () => {
    expect(validateMechanisms()).toEqual([]);
  });

  it('gives every mechanism a concrete neutraliser', () => {
    // An unmeasurable row is indistinguishable from a zero once published, so a
    // mechanism may not exist without one.
    const withoutNeutraliser = SEARCH_MECHANISMS.filter(
      (mechanism) => !mechanism.env && !mechanism.searchConfig,
    );
    expect(withoutNeutraliser.map((mechanism) => mechanism.id)).toEqual([]);
  });

  it('neutralises the six stage switches through searchConfig', () => {
    const byId = new Map(SEARCH_MECHANISMS.map((m) => [m.id, m]));
    const expected: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ['bm25-core', { enableBm25: false }],
      ['explicit-mention', { enableExplicitMention: false }],
      ['out-of-domain-gate', { enableOutOfDomainGating: false }],
      ['intent-bands', { enableIntentBonusBands: false }],
      ['confidence-floor', { enableScoreCalibration: false }],
    ];
    for (const [id, config] of expected) {
      expect(byId.get(id)?.searchConfig, id).toEqual(config);
    }
    // Field weights neutralise exactly at 1, not at "any equal value": the RRF
    // and intent stages add absolute magnitudes to the score.
    expect(byId.get('field-weights')?.env).toEqual({
      SEARCH_NAME_TOKEN_WEIGHT: '1',
      SEARCH_DOMAIN_TOKEN_WEIGHT: '1',
      SEARCH_DESC_TOKEN_WEIGHT: '1',
      SEARCH_PARAM_TOKEN_WEIGHT: '1',
      SEARCH_SCENE_KEYWORD_WEIGHT: '1',
    });
    // Additive blend, so 0 is a bit-identical no-op rather than a reshuffle.
    expect(byId.get('rrf-fusion')?.env).toEqual({ SEARCH_RRF_BM25_BLEND: '0' });
  });

  it('neutralises the transition prior through searchConfig, with an active session', () => {
    const transition = SEARCH_MECHANISMS.find((m) => m.id === 'workflow-transition');
    expect(transition?.searchConfig).toEqual({ enableWorkflowTransitions: false });
    // Without an active session the prior cannot fire at all; a runner that
    // skipped the state would publish a structural zero as a measurement.
    expect(transition?.requiresActiveSession).toBe(true);
    expect(SEARCH_MECHANISMS.filter((m) => m.requiresActiveSession).map((m) => m.id)).toEqual([
      'workflow-transition',
    ]);
  });

  it('never relies on a shared neutraliser key across mechanisms', () => {
    // Two mechanisms driven by the same key would be one experiment published
    // twice; the catalogue must stay one-key-per-mechanism.
    const keys = SEARCH_MECHANISMS.flatMap((mechanism) => [
      ...Object.keys(mechanism.env ?? {}),
      ...Object.keys(mechanism.searchConfig ?? {}),
    ]);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('activeStateForCases', () => {
  function makeCase(
    id: string,
    expectations: readonly { tool: string; gain: 3 | 2 | 1 }[],
  ): SearchEvalCase {
    return { id, title: id, query: id, topK: 10, expectations, tags: [] };
  }

  it('derives the state from declared predecessors of relevant tools', () => {
    const state = activeStateForCases([
      makeCase('click', [{ tool: 'page_click', gain: 3 }]),
      makeCase('requests', [{ tool: 'network_get_requests', gain: 3 }]),
    ]);

    expect(state).toEqual({
      click: ['page_navigate'],
      requests: ['network_intercept', 'network_monitor'],
    });
  });

  it('ignores expectations below the gain-2 relevance cut', () => {
    const state = activeStateForCases([makeCase('weak', [{ tool: 'page_click', gain: 1 }])]);
    expect(state).toEqual({});
  });

  it('omits cases whose tools are not transition targets', () => {
    const state = activeStateForCases([
      makeCase('decode', [{ tool: 'binary_decode', gain: 3 }]),
      makeCase('click', [{ tool: 'page_click', gain: 2 }]),
    ]);
    expect(Object.keys(state)).toEqual(['click']);
  });

  it('merges predecessors of every relevant tool and sorts them', () => {
    const state = activeStateForCases([
      makeCase('both', [
        { tool: 'network_get_requests', gain: 3 },
        { tool: 'page_click', gain: 3 },
      ]),
    ]);
    expect(state.both).toEqual(['network_intercept', 'network_monitor', 'page_navigate']);
  });
});
