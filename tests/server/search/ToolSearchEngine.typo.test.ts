/**
 * Typo tolerance at the engine seam.
 *
 * The unit tests cover the distance/selection maths; this file covers the wiring
 * that matters to a user: a misspelled word must not silently drop the tool it
 * named, and switching the strategy off must restore the exact prior behaviour
 * (that toggle is what the ablation harness and any future A/B relies on).
 */
import { describe, expect, it } from 'vitest';
import type { Tool } from '@modelcontextprotocol/server';

import { DEFAULT_SEARCH_CONFIG } from '../../../src/config/search-defaults';
import { ToolSearchEngine } from '../../../src/server/search/ToolSearchEngineImpl';

function makeTool(name: string, description: string): Tool {
  return { name, description, inputSchema: { type: 'object', properties: {} } };
}

const CATALOG: Tool[] = [
  makeTool('page_navigate', 'Navigate the browser to a URL.'),
  makeTool('page_screenshot', 'Capture a page or element screenshot.'),
  makeTool('memory_guard_pages', 'Find memory regions with PAGE_GUARD protection.'),
];

function makeEngine(overrides: { enableTypoCorrection?: boolean } = {}): ToolSearchEngine {
  const domains = new Map(CATALOG.map((tool) => [tool.name, 'browser']));
  return new ToolSearchEngine([...CATALOG], domains, undefined, undefined, {
    ...DEFAULT_SEARCH_CONFIG,
    ...overrides,
  });
}

describe('search typo tolerance', () => {
  it('recovers a transposed tool verb the catalog never contains', async () => {
    const engine = makeEngine();
    const results = await engine.search('nagivate', 3, new Set<string>());
    expect(results[0]?.name).toBe('page_navigate');
  });

  it('returns nothing for the same query when correction is off', async () => {
    // Proof the recovery above is the correction, not a coincidental match:
    // `nagivate` has no postings, so without it the query carries no signal.
    const engine = makeEngine({ enableTypoCorrection: false });
    const results = await engine.search('nagivate', 3, new Set<string>());
    expect(results).toHaveLength(0);
  });

  it('does not correct words the catalog already contains', async () => {
    const engine = makeEngine();
    const results = await engine.search('page_screenshot', 3, new Set<string>());
    expect(results[0]?.name).toBe('page_screenshot');
  });
});
