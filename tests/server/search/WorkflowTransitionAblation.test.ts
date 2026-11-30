/**
 * The transition prior must be switchable at engine construction, otherwise the
 * `workflow-transition` mechanism can only be reported as `not-possible`.
 *
 * These cases pin both halves of that contract: the flag removes the boost when
 * a session state exists, and it changes nothing when no state exists (so an
 * ablating run cannot be accused of perturbing unrelated rankings).
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_SEARCH_CONFIG } from '../../../src/config/search-defaults';
import { initRegistry } from '@server/registry';
import { ToolSearchEngine } from '@server/search/ToolSearchEngineImpl';
import {
  buildSearchQualityFixture,
  type SearchQualityFixture,
} from './fixtures/search-quality.fixture';

const DISABLED_CONFIG = { ...DEFAULT_SEARCH_CONFIG, enableWorkflowTransitions: false };

function buildEngines(fixture: SearchQualityFixture): {
  enabled: ToolSearchEngine;
  disabled: ToolSearchEngine;
} {
  const enabled = new ToolSearchEngine([...fixture.tools], fixture.domainByToolName);
  const disabled = new ToolSearchEngine(
    [...fixture.tools],
    fixture.domainByToolName,
    undefined,
    undefined,
    DISABLED_CONFIG,
  );
  return { enabled, disabled };
}

async function scoreOf(
  engine: ToolSearchEngine,
  query: string,
  tool: string,
  active?: ReadonlySet<string>,
): Promise<number> {
  const results = await engine.search(query, 10, active);
  return results.find((result) => result.name === tool)?.retrievalScore ?? 0;
}

describe('workflow transition ablation', () => {
  let fixture: SearchQualityFixture;

  beforeAll(async () => {
    await initRegistry();
    fixture = buildSearchQualityFixture();
  });

  it('boosts a declared follower while the prior is enabled', async () => {
    const { enabled, disabled } = buildEngines(fixture);
    const active = new Set(['page_navigate']);

    const withPrior = await scoreOf(enabled, 'click element', 'page_click', active);
    const withoutPrior = await scoreOf(disabled, 'click element', 'page_click', active);

    expect(withPrior).toBeGreaterThan(withoutPrior);
  });

  it('leaves ranking untouched when the session has no active tools', async () => {
    // The mechanism's contribution is structurally zero without a state; an
    // ablation that reported otherwise would be measuring something else.
    const { enabled, disabled } = buildEngines(fixture);

    const withPrior = await scoreOf(enabled, 'click element', 'page_click');
    const withoutPrior = await scoreOf(disabled, 'click element', 'page_click');

    expect(withPrior).toBeCloseTo(withoutPrior, 10);
  });

  it('drops boosts from tools outside the graph instead of shifting all scores', async () => {
    const { enabled, disabled } = buildEngines(fixture);
    // `binary_decode` is not a transition source: no tool may be boosted.
    const active = new Set(['binary_decode']);

    const withPrior = await scoreOf(enabled, 'click element', 'page_click', active);
    const withoutPrior = await scoreOf(disabled, 'click element', 'page_click', active);

    expect(withPrior).toBeCloseTo(withoutPrior, 10);
  });
});
