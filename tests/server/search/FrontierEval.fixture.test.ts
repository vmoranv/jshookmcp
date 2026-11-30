import { beforeAll, describe, expect, it } from 'vitest';
import { initRegistry } from '@server/registry/index';
import { loadSearchCatalog } from '@server/registry/SearchCatalog';
import { ToolSearchEngine } from '@server/search/ToolSearchEngineImpl';
import {
  FRONTIER_EVAL_CASES,
  FRONTIER_HOLDOUT_CASES,
  FRONTIER_NEGATIVE_QUERIES,
} from './fixtures/frontier-eval.fixture';

describe('frontier evaluation fixture', () => {
  let toolNames: ReadonlySet<string>;

  beforeAll(async () => {
    await initRegistry();
    const catalog = await loadSearchCatalog();
    toolNames = new Set(catalog.toolByName.keys());
  });

  it('labels only real registry tools and keeps ids unique', () => {
    const ids = new Set<string>();
    for (const testCase of [...FRONTIER_EVAL_CASES, ...FRONTIER_HOLDOUT_CASES]) {
      expect(ids.has(testCase.id), `duplicate case id: ${testCase.id}`).toBe(false);
      ids.add(testCase.id);
      expect(testCase.topK, `${testCase.id} topK`).toBeGreaterThan(0);
      expect(
        testCase.expectations.some((expectation) => expectation.gain >= 2),
        `${testCase.id} has no relevant expectation`,
      ).toBe(true);
      for (const expectation of testCase.expectations) {
        expect(toolNames.has(expectation.tool), `${testCase.id}: ${expectation.tool}`).toBe(true);
      }
      if (testCase.idealTool !== undefined) {
        expect(
          toolNames.has(testCase.idealTool),
          `${testCase.id}: ideal ${testCase.idealTool}`,
        ).toBe(true);
      }
    }
  });

  it('ranks the build-time scene expansion for a phrased wasm conversion', async () => {
    const catalog = await loadSearchCatalog();
    const engine = new ToolSearchEngine(
      [...catalog.toolByName.values()],
      catalog.domainByToolName,
      undefined,
      undefined,
      undefined,
      catalog.sceneKeywordsByToolName,
    );
    const results = await engine.search('turn a WebAssembly binary into C code', 5);
    expect(results[0]?.name).toBe('wasm_to_c');
  });

  it('keeps negative queries unique and non-empty', () => {
    expect(new Set(FRONTIER_NEGATIVE_QUERIES).size).toBe(FRONTIER_NEGATIVE_QUERIES.length);
    for (const query of FRONTIER_NEGATIVE_QUERIES) {
      expect(query.trim().length).toBeGreaterThan(0);
    }
  });
});
