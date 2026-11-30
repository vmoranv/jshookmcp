import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MCPServerContext } from '@server/MCPServer.context';

const state = vi.hoisted(() => ({
  routeToolRequest: vi.fn(),
  describeTool: vi.fn(),
  buildCallToolCommand: vi.fn(
    (name: string, _schema: unknown) => `call_tool({ name: "${name}", args: {} })`,
  ),
  activateToolNames: vi.fn(),
  getSearchEngine: vi.fn(() => ({ kind: 'engine' })),
}));

vi.mock('@server/domains/shared/response', () => ({
  asTextResponse: (text: string) => ({
    content: [{ type: 'text', text }],
  }),
}));

vi.mock('@server/ToolRouter', () => ({
  routeToolRequest: state.routeToolRequest,
  describeTool: state.describeTool,
  buildCallToolCommand: state.buildCallToolCommand,
}));

vi.mock('@server/MCPServer.search.handlers.activate', () => ({
  activateToolNames: state.activateToolNames,
}));

vi.mock('@server/MCPServer.search.helpers', () => ({
  getSearchEngine: state.getSearchEngine,
}));

vi.mock('@src/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@src/constants')>()),
  SEARCH_WARM_MAX_TOOLS_PER_QUERY: 12,
}));

import { handleDescribeTool, handleRouteTool } from '@server/MCPServer.search.handlers.route';

function createCtx(overrides: Record<string, unknown> = {}): MCPServerContext {
  // Handlers only touch activation state; the rest of the context is unused.
  return {
    enabledDomains: new Set<string>(),
    activatedToolNames: new Set<string>(),
    warmedToolNames: new Set<string>(),
    ...overrides,
  } as unknown as MCPServerContext;
}

function parseResponse(response: {
  content: ReadonlyArray<{ type: string; text?: string }>;
}): Record<string, unknown> {
  const block = response.content[0];
  if (!block || block.type !== 'text' || typeof block.text !== 'string') {
    throw new Error('expected a text tool response');
  }
  return JSON.parse(block.text) as Record<string, unknown>;
}

describe('MCPServer.search.handlers.route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.getSearchEngine.mockReturnValue({ kind: 'engine' });
    state.activateToolNames.mockResolvedValue({
      activated: [],
      alreadyActive: [],
      notFound: [],
      totalActive: 0,
    });
  });

  it('rejects invalid route_tool requests', async () => {
    const ctx = createCtx();

    expect(parseResponse(await handleRouteTool(ctx, {}))).toEqual({
      success: false,
      error: 'task must be a non-empty string',
    });
  });

  it('passes through route results when autoActivate is disabled', async () => {
    const ctx = createCtx();
    state.routeToolRequest.mockResolvedValueOnce({
      recommendations: [],
      nextActions: [{ step: 1, action: 'call', command: 'page_navigate', description: 'Call it' }],
    });

    const response = parseResponse(
      await handleRouteTool(ctx, {
        task: 'navigate to a page',
        context: { autoActivate: false },
      }),
    );

    expect(response).toEqual({
      recommendations: [],
      nextActions: [{ step: 1, action: 'call', command: 'page_navigate', description: 'Call it' }],
    });
    expect(state.routeToolRequest).toHaveBeenCalledOnce();
    expect(state.activateToolNames).not.toHaveBeenCalled();
  });

  it('does not auto-activate when autoActivate is not explicitly true', async () => {
    const ctx = createCtx();
    state.routeToolRequest.mockResolvedValueOnce({
      recommendations: [
        { name: 'page_navigate', domain: 'browser', isActive: false },
        { name: 'network_get_requests', domain: 'network', isActive: false },
      ],
      nextActions: [],
    });

    const response = parseResponse(await handleRouteTool(ctx, { task: 'inspect requests' }));

    // autoActivate defaults to false — no tool activation should occur
    expect(state.activateToolNames).not.toHaveBeenCalled();
    expect(state.routeToolRequest).toHaveBeenCalledOnce();
    expect(response.autoActivated).toBeUndefined();
  });

  it('does not auto-activate tools when autoActivate is not explicit', async () => {
    const ctx = createCtx({
      enabledDomains: new Set(['browser']),
    });
    state.routeToolRequest.mockResolvedValueOnce({
      recommendations: [
        { name: 'page_navigate', domain: 'browser', isActive: false },
        { name: 'custom_tool', domain: null, isActive: false },
      ],
      nextActions: [],
    });

    const response = parseResponse(await handleRouteTool(ctx, { task: 'use custom helper' }));

    // autoActivate defaults to false — no activation should occur
    expect(state.activateToolNames).not.toHaveBeenCalled();
    expect(state.routeToolRequest).toHaveBeenCalledOnce();
    expect(response.autoActivated).toBeUndefined();
  });

  it('returns the original route response when warming fails', async () => {
    const ctx = createCtx();
    state.routeToolRequest.mockResolvedValueOnce({
      recommendations: [{ name: 'page_navigate', domain: 'browser', isActive: false, score: 10 }],
      nextActions: [],
    });
    state.activateToolNames.mockRejectedValueOnce(new Error('activate failed'));

    const response = parseResponse(
      await handleRouteTool(ctx, { task: 'navigate', context: { autoActivate: true } }),
    );

    expect(state.routeToolRequest).toHaveBeenCalledOnce();
    expect(state.activateToolNames).toHaveBeenCalledOnce();
    expect(response.autoActivated).toBeUndefined();
    expect(response).toEqual({
      recommendations: [
        {
          name: 'page_navigate',
          domain: 'browser',
          isActive: false,
          score: 10,
          callCommand: 'call_tool({ name: "page_navigate", args: {} })',
        },
      ],
      nextActions: [],
    });
  });

  it('warms every recommendation per tool and never expands to a domain', async () => {
    const ctx = createCtx();
    const recommendations = [
      { name: 'page_navigate', domain: 'browser', isActive: false, score: 20 },
      { name: 'page_evaluate', domain: 'browser', isActive: false, score: 12 },
      { name: 'network_get_requests', domain: 'network', isActive: true, score: 8 },
    ];
    state.routeToolRequest
      .mockResolvedValueOnce({ recommendations, nextActions: [] })
      .mockResolvedValueOnce({ recommendations, nextActions: [] });
    state.activateToolNames.mockImplementation(
      async (target: { warmedToolNames: Set<string> }, names: string[]) => {
        for (const name of names) target.warmedToolNames.add(name);
        return { activated: names, alreadyActive: [], notFound: [], totalActive: names.length };
      },
    );

    const response = parseResponse(
      await handleRouteTool(ctx, { task: 'drive the page', context: { autoActivate: true } }),
    );

    // Rank order, inactive only, no score floor: route's list is already curated.
    expect(state.activateToolNames).toHaveBeenCalledWith(ctx, ['page_navigate', 'page_evaluate']);
    expect(state.routeToolRequest).toHaveBeenCalledTimes(2);
    expect(response.autoActivated).toBe(true);
    expect(response.activatedNames).toEqual(['page_navigate', 'page_evaluate']);
    expect(response.callToolHint).toContain('warmed');
  });

  it('rejects invalid describe_tool requests', async () => {
    const ctx = createCtx();

    expect(parseResponse(await handleDescribeTool(ctx, {}))).toEqual({
      success: false,
      error: 'name must be a non-empty string',
    });
  });

  it('returns not found when describe_tool cannot resolve a tool', async () => {
    const ctx = createCtx();
    state.describeTool.mockReturnValueOnce(undefined);

    expect(parseResponse(await handleDescribeTool(ctx, { name: 'missing_tool' }))).toEqual({
      success: false,
      error: 'Tool not found: missing_tool',
    });
  });

  it('returns tool details from describe_tool', async () => {
    const ctx = createCtx();
    state.describeTool.mockReturnValueOnce({
      name: 'page_navigate',
      description: 'Navigate page',
      inputSchema: { type: 'object', properties: {} },
    });

    expect(parseResponse(await handleDescribeTool(ctx, { name: 'page_navigate' }))).toEqual({
      success: true,
      tool: {
        name: 'page_navigate',
        description: 'Navigate page',
        inputSchema: { type: 'object', properties: {} },
      },
    });
  });

  describe('context defensive parsing', () => {
    it('accepts context as a JSON stringified object and passes parsed value to routeToolRequest', async () => {
      const ctx = createCtx();
      state.routeToolRequest.mockResolvedValueOnce({
        recommendations: [],
        nextActions: [],
      });

      await handleRouteTool(ctx, {
        task: 'navigate to a page',
        context: '{"preferredDomain":"network","autoActivate":true,"maxRecommendations":5}',
      });

      // Verify the stringified context was parsed and passed correctly
      expect(state.routeToolRequest).toHaveBeenCalledWith(
        {
          task: 'navigate to a page',
          context: { preferredDomain: 'network', autoActivate: true, maxRecommendations: 5 },
        },
        ctx,
        expect.any(Object),
      );
    });

    it('still accepts context as a plain object', async () => {
      const ctx = createCtx();
      state.routeToolRequest.mockResolvedValueOnce({
        recommendations: [],
        nextActions: [],
      });

      await handleRouteTool(ctx, {
        task: 'navigate to a page',
        context: { preferredDomain: 'browser', autoActivate: true },
      });

      expect(state.routeToolRequest).toHaveBeenCalledWith(
        {
          task: 'navigate to a page',
          context: { preferredDomain: 'browser', autoActivate: true },
        },
        ctx,
        expect.any(Object),
      );
    });

    it('ignores malformed JSON in context string', async () => {
      const ctx = createCtx();
      state.routeToolRequest.mockResolvedValueOnce({
        recommendations: [],
        nextActions: [],
      });

      await handleRouteTool(ctx, {
        task: 'navigate to a page',
        context: 'not-json-at-all',
      });

      // String stays as-is (not a valid JSON object)
      expect(state.routeToolRequest).toHaveBeenCalledWith(
        { task: 'navigate to a page', context: 'not-json-at-all' },
        ctx,
        expect.any(Object),
      );
    });

    it('ignores JSON array in context string', async () => {
      const ctx = createCtx();
      state.routeToolRequest.mockResolvedValueOnce({
        recommendations: [],
        nextActions: [],
      });

      await handleRouteTool(ctx, {
        task: 'navigate to a page',
        context: '[1, 2, 3]',
      });

      // JSON array is not a plain object — stays as-is
      expect(state.routeToolRequest).toHaveBeenCalledWith(
        { task: 'navigate to a page', context: '[1, 2, 3]' },
        ctx,
        expect.any(Object),
      );
    });
  });
});
