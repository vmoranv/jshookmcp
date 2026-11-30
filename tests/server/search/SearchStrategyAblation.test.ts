/**
 * Stage switches that exist only so the ablation harness can neutralise a
 * mechanism. Each one must change exactly its own stage and nothing else —
 * otherwise the recorded contribution is a mixture and the table lies.
 *
 * Asserted per switch: enabled -> the stage has an effect, disabled -> the
 * effect is gone.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_SEARCH_CONFIG } from '../../../src/config/search-defaults';
import type { SearchConfig } from '../../../src/types/config';
import { initRegistry } from '@server/registry';
import { ScoreCalibrator } from '@server/search/ScoreCalibrator';
import { ToolSearchEngine } from '@server/search/ToolSearchEngineImpl';
import {
  buildSearchQualityFixture,
  type SearchQualityFixture,
} from './fixtures/search-quality.fixture';

function engineWith(
  fixture: SearchQualityFixture,
  overrides?: Partial<SearchConfig>,
): ToolSearchEngine {
  return new ToolSearchEngine([...fixture.tools], fixture.domainByToolName, undefined, undefined, {
    ...DEFAULT_SEARCH_CONFIG,
    ...overrides,
  });
}

async function scores(
  engine: ToolSearchEngine,
  query: string,
): Promise<ReadonlyMap<string, number>> {
  const results = await engine.search(query, 10);
  return new Map(results.map((result) => [result.name, result.retrievalScore ?? result.score]));
}

describe('search strategy ablation switches', () => {
  let fixture: SearchQualityFixture;

  beforeAll(async () => {
    await initRegistry();
    fixture = buildSearchQualityFixture();
  });

  it('enableBm25=false removes every lexical hit on the full path', async () => {
    const query = 'deobfuscate javascript bundle';
    const enabled = await scores(engineWith(fixture), query);
    const disabled = await scores(engineWith(fixture, { enableBm25: false }), query);

    expect(enabled.size).toBeGreaterThan(0);
    // Nothing survives: without term postings there is no lexical signal left.
    expect(disabled.size).toBe(0);
  });

  it('enableBm25=false also removes prefix postings on the quick path', async () => {
    // A single-token exact-name query takes the quick path, which reaches the
    // postings table through its own prefix loop.
    const enabled = await scores(engineWith(fixture), 'page_click');
    const disabled = await scores(engineWith(fixture, { enableBm25: false }), 'page_click');

    expect(enabled.get('page_click')).toBeGreaterThan(1);
    // No residual signal of any kind remains.
    expect(disabled.get('page_click') ?? 0).toBe(0);
  });

  it('enableExplicitMention=false removes the lift but not the lexical score', async () => {
    const query = 'use tab_workflow to script tabs';
    const enabled = await scores(engineWith(fixture), query);
    const disabled = await scores(engineWith(fixture, { enableExplicitMention: false }), query);

    const withLift = enabled.get('tab_workflow') ?? 0;
    const withoutLift = disabled.get('tab_workflow') ?? 0;
    // The lift is max(1, maxScore + 1) on top of the lexical score.
    expect(withLift - withoutLift).toBeGreaterThanOrEqual(1);
    // Other tools are untouched: the switch is not a global score change.
    expect(disabled.get('workflow_suggest')).toBeCloseTo(enabled.get('workflow_suggest') ?? -1, 6);
  });

  it('enableOutOfDomainGating=false removes the term-drift down-weight', async () => {
    const query = 'browser kumquat xylophone zephyr quokka';
    const enabled = await scores(engineWith(fixture), query);
    const disabled = await scores(engineWith(fixture, { enableOutOfDomainGating: false }), query);

    const gated = enabled.get('browser_attach') ?? 0;
    const ungated = disabled.get('browser_attach') ?? 0;
    expect(gated).toBeGreaterThan(0);
    expect(ungated).toBeGreaterThan(gated * 2);
  });

  it('enableScoreCalibration=false never perturbs a confident query', async () => {
    // The floor compares the top score against a calibrated 0.25 posterior. On
    // this corpus every top score is far above the crossover, so the gate never
    // fires and the switch must be a no-op — that is why the ablation records a
    // contribution of 0, and the next assertion pins the crossover so a future
    // recalibration that moves it fails here instead of silently changing the
    // recorded number.
    const query = 'harvest xhr payload quarterly revenue';
    const enabled = await scores(engineWith(fixture), query);
    const disabled = await scores(engineWith(fixture, { enableScoreCalibration: false }), query);

    expect(disabled.size).toBeGreaterThan(0);
    expect([...disabled.entries()]).toEqual([...enabled.entries()]);
  });

  it('pins the confidence-floor crossover relative to real top scores', () => {
    expect(ScoreCalibrator.isConfidentMatch(2.6, 9)).toBe(false);
    expect(ScoreCalibrator.isConfidentMatch(6.79, 9)).toBe(true);
  });

  it('enableIntentBonusBands=false suppresses the band even when rules match', async () => {
    const rules = [
      {
        pattern: '\\bclick\\b',
        boosts: [{ tool: 'dom_query', bonus: 3 }],
      },
    ];
    const query = 'element click';

    const banded = await scores(engineWith(fixture, { intentToolBoostRules: rules }), query);
    const ablated = await scores(
      engineWith(fixture, { intentToolBoostRules: rules, enableIntentBonusBands: false }),
      query,
    );

    const band = (banded.get('dom_query') ?? 0) - (ablated.get('dom_query') ?? 0);
    expect(band).toBeGreaterThan(0);
    // Only the rule's tool is lifted; the rest of the ranking is identical.
    expect(banded.get('page_click')).toBeCloseTo(ablated.get('page_click') ?? -1, 6);
  });

  it('enableIntentBonusBands=false also disables the post-rerank pin', async () => {
    // Two-token query: the term-drift penalty (>=4 tokens) cannot fire, so the
    // rules' only remaining lever is the pin. Two routed tools are needed for
    // the pin to do anything (it only orders routed results against the rest);
    // both are lexically relevant, so they stay in the candidate list even with
    // the band switched off.
    const rules = [
      {
        pattern: '\\bclick\\b',
        boosts: [
          { tool: 'dom_query', bonus: 3 },
          { tool: 'page_click', bonus: 2 },
        ],
      },
    ];
    const query = 'element click';
    const disabled = { enableIntentBonusBands: false } as const;

    const withRules = await engineWith(fixture, {
      ...disabled,
      intentToolBoostRules: rules,
    }).search(query, 10);
    const withoutRules = await engineWith(fixture, {
      ...disabled,
      intentToolBoostRules: [],
    }).search(query, 10);

    expect(withRules.map((result) => result.name)).toEqual(
      withoutRules.map((result) => result.name),
    );
  });
});
