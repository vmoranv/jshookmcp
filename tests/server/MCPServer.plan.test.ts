/**
 * `plan` handler behaviour that the pure planner tests cannot see: argument
 * tolerance (a client may send `failure` as a JSON string), the validation
 * error shape, and the fact that every emitted step carries a runnable
 * `call_tool` command.
 *
 * The planner itself is covered by ToolPlanBuilder.test.ts against real graph
 * data; here the engine and catalog are stubbed so the assertion is about the
 * adapter, not about ranking quality.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  seeds: [] as Array<{ name: string; score: number; domain: string | null }>,
}));

vi.mock('@server/MCPServer.search.helpers', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getSearchEngine: async () => ({
      search: async () => state.seeds,
    }),
    getReachableToolNames: () => new Set<string>(),
    getVisibleDomainsForTier: () => new Set<string>(),
    getBaseTier: () => 'search',
  };
});

vi.mock('@server/registry/SearchCatalog', () => {
  const tool = (name: string) => ({
    name,
    description: `tool ${name}`,
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
  });
  const entries = [
    { tool: tool('browser_launch'), domain: 'browser' },
    { tool: tool('page_navigate'), domain: 'browser' },
    { tool: tool('page_click'), domain: 'browser' },
  ];
  return {
    loadSearchCatalog: async () => ({
      entries,
      tools: entries.map((entry) => entry.tool),
      entryByName: new Map(entries.map((entry) => [entry.tool.name, entry])),
      toolByName: new Map(entries.map((entry) => [entry.tool.name, entry.tool])),
      domainByToolName: new Map(entries.map((entry) => [entry.tool.name, entry.domain])),
      sceneKeywordsByToolName: new Map(),
    }),
  };
});

const { handlePlan } = await import('@server/MCPServer.search.handlers.plan');

type PlanBody = {
  success: boolean;
  task: string;
  steps: Array<{
    step: number;
    tool: string;
    score: number;
    reason: string;
    callCommand: string;
  }>;
  candidateCount: number;
  budget: { tools: number; tokens: number; maxTokens: number };
  replan: {
    failedTool: string;
    error: string | null;
    addedAlternatives: string[];
    addedPredecessors: string[];
  } | null;
};

function readBody(response: unknown): PlanBody {
  const content = (response as { content: Array<{ text: string }> }).content;
  return JSON.parse(content[0]!.text) as PlanBody;
}

const ctx = {} as Parameters<typeof handlePlan>[0];

beforeEach(() => {
  state.seeds = [
    { name: 'browser_launch', score: 1, domain: 'browser' },
    { name: 'page_navigate', score: 0.4, domain: 'browser' },
  ];
});

describe('handlePlan', () => {
  it('rejects an empty task with a correctable validation error', async () => {
    await expect(handlePlan(ctx, { task: '   ' })).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('returns ordered steps with executable call commands', async () => {
    const body = readBody(await handlePlan(ctx, { task: 'open a page and click' }));

    expect(body.success).toBe(true);
    expect(body.steps[0]!.tool).toBe('browser_launch');
    // Numbering is positional and dense; the count itself is the planner's call.
    expect(body.steps.map((step) => step.step)).toEqual(body.steps.map((_, index) => index + 1));
    expect(body.steps.length).toBeGreaterThan(1);
    expect(body.steps[0]!.callCommand).toContain('call_tool(');
    expect(body.steps[0]!.callCommand).toContain('browser_launch');
    expect(body.steps[0]!.score).toBe(1);
    for (const step of body.steps) {
      expect(step.score).toBeGreaterThanOrEqual(0);
      expect(step.score).toBeLessThanOrEqual(1);
    }
    expect(body.replan).toBeNull();
    expect(body.budget.tokens).toBeLessThanOrEqual(body.budget.maxTokens);
  });

  it('accepts failure as a JSON string and replans around it', async () => {
    const body = readBody(
      await handlePlan(ctx, {
        task: 'open a page and click',
        failure: JSON.stringify({ tool: 'page_navigate', error: 'ERR_CONNECTION_REFUSED' }),
      }),
    );

    expect(body.replan).toMatchObject({
      failedTool: 'page_navigate',
      error: 'ERR_CONNECTION_REFUSED',
    });
    expect(body.steps.map((step) => step.tool)).not.toContain('page_navigate');
  });

  it('ignores a malformed failure instead of failing the whole plan', async () => {
    const body = readBody(
      await handlePlan(ctx, { task: 'open a page and click', failure: 'not json' }),
    );
    expect(body.replan).toBeNull();
    expect(body.steps.length).toBeGreaterThan(0);
  });
});
