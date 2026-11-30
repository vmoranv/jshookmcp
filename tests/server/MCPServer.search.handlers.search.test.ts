import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  engine: {
    search: vi.fn(),
    getSearchQualityTracker: vi.fn(() => ({
      getEnhancementSuggestions: vi.fn(() => null),
    })),
  },
  activeNames: new Set<string>(),
  getSearchEngine: vi.fn(),
  getActiveToolNames: vi.fn(),
  getReachableToolNames: vi.fn(),
  handleActivateDomain: vi.fn(),
  activateToolNames: vi.fn(),
  notifyToolListChanged: vi.fn(),
  describeTool: vi.fn(),
  generateExampleArgs: vi.fn(),
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@server/domains/shared/response', () => ({
  asTextResponse: (text: string) => ({
    content: [{ type: 'text', text }],
  }),
}));

vi.mock('@server/MCPServer.search.helpers', () => ({
  getSearchEngine: state.getSearchEngine,
  getActiveToolNames: state.getActiveToolNames,
  getReachableToolNames: state.getReachableToolNames,
  getVisibleDomainsForTier: () => new Set<string>(),
  getBaseTier: () => 'search',
}));

vi.mock('@server/MCPServer.search.handlers.domain', () => ({
  handleActivateDomain: state.handleActivateDomain,
}));

vi.mock('@server/MCPServer.search.handlers.activate', () => ({
  activateToolNames: state.activateToolNames,
  notifyToolListChanged: state.notifyToolListChanged,
}));

vi.mock('@server/ToolRouter', () => ({
  describeTool: state.describeTool,
  generateExampleArgs: state.generateExampleArgs,
}));

vi.mock('@src/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@src/constants')>()),
  // Ships as false (D1: a search is a read); explicit auto_activate: true still wins.
  SEARCH_AUTO_ACTIVATE_DOMAINS: false,
  SEARCH_WARM_SCORE_RATIO: 0.35,
  SEARCH_WARM_MAX_TOOLS_PER_QUERY: 12,
}));

vi.mock('@utils/logger', () => ({
  logger: state.logger,
}));

import { handleSearchTools } from '@server/MCPServer.search.handlers.search';
import { TEST_URLS } from '@tests/shared/test-urls';

function createCtx(overrides: Record<string, unknown> = {}) {
  return {
    enabledDomains: new Set<string>(),
    server: {
      sendToolListChanged: vi.fn(async () => undefined),
    },
    mcpLog: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn() },
    ...overrides,
  } as any;
}

function parseResponse(response: any) {
  return JSON.parse(response.content[0].text);
}

describe('MCPServer.search.handlers.search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.activeNames = new Set<string>();
    state.getSearchEngine.mockReturnValue(state.engine);
    state.getActiveToolNames.mockImplementation(() => new Set(state.activeNames));
    state.getReachableToolNames.mockImplementation(() => new Set(state.activeNames));
    state.handleActivateDomain.mockResolvedValue({
      content: [{ type: 'text', text: '{"success":true}' }],
    });
    state.activateToolNames.mockImplementation(async (ctx: any) => {
      // Simulate real notifyToolListChanged: call sendToolListChanged on the server
      if (ctx.server?.sendToolListChanged) {
        await ctx.server.sendToolListChanged();
      }
      return { activated: [], alreadyActive: [], notFound: [], totalActive: 0 };
    });
    state.describeTool.mockReturnValue({
      name: 'page_navigate',
      inputSchema: { type: 'object', properties: {} },
    });
    state.generateExampleArgs.mockReturnValue({});
  });

  it('uses the default top_k and returns direct call guidance for active top results', async () => {
    const ctx = createCtx({
      enabledDomains: new Set(['browser']),
    });
    state.activeNames = new Set(['page_navigate']);
    state.engine.search.mockReturnValue([
      {
        name: 'page_navigate',
        description: 'Navigate page',
        shortDescription: 'Navigate page',
        score: 0.9,
        retrievalScore: 10,
        domain: 'browser',
        isActive: true,
      },
    ]);

    const response = parseResponse(await handleSearchTools(ctx, { query: 'navigate' }));

    expect(response.results[0]).toMatchObject({ name: 'page_navigate', score: 0.9 });
    expect(response.results[0]).not.toHaveProperty('retrievalScore');

    expect(state.engine.search).toHaveBeenCalledWith(
      'navigate',
      10,
      new Set(['page_navigate']),
      new Set(),
      'search',
    );
    expect(response.nextActions).toEqual([
      {
        step: 1,
        action: 'call',
        command: 'page_navigate',
        exampleArgs: {},
        description:
          'Call page_navigate directly. Use describe_tool("page_navigate") only if you need the full schema.',
      },
    ]);
  });

  it('auto-activates top results when explicitly asked (auto_activate: true)', async () => {
    const ctx = createCtx({
      enabledDomains: new Set(['browser', 'network', 'workflow', 'core']),
    });
    state.engine.search.mockReturnValue([
      {
        name: 'page_navigate',
        description: 'Navigate page',
        shortDescription: 'Navigate page',
        score: 10,
        domain: 'browser',
        isActive: false,
      },
      {
        name: 'network_enable',
        description: 'Enable network',
        shortDescription: 'Enable network',
        score: 9,
        domain: 'network',
        isActive: false,
      },
      {
        name: 'network_get_requests',
        description: 'Get requests',
        shortDescription: 'Get requests',
        score: 8,
        domain: 'network',
        isActive: false,
      },
      {
        name: 'run_extension_workflow',
        description: 'Run workflow',
        shortDescription: 'Run workflow',
        score: 7,
        domain: 'workflow',
        isActive: false,
      },
    ]);
    state.describeTool.mockReturnValue({
      name: 'page_navigate',
      inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
    });
    state.generateExampleArgs.mockReturnValue({ url: TEST_URLS.root });
    // Simulate activation of page_navigate and others
    state.activateToolNames.mockImplementation(async (c: any) => {
      if (c.server?.sendToolListChanged) await c.server.sendToolListChanged();
      return {
        activated: [
          'page_navigate',
          'network_enable',
          'network_get_requests',
          'run_extension_workflow',
        ],
        alreadyActive: [],
        notFound: [],
        totalActive: 4,
      };
    });
    state.activeNames = new Set([
      'page_navigate',
      'network_enable',
      'network_get_requests',
      'run_extension_workflow',
    ]);

    const response = parseResponse(
      await handleSearchTools(ctx, { query: 'inspect', auto_activate: true }),
    );

    // After auto-activation, top result is active → direct call
    expect(response.nextActions).toEqual([
      {
        step: 1,
        action: 'call',
        command: 'page_navigate',
        exampleArgs: { url: TEST_URLS.root },
        description:
          'Call page_navigate directly. Use describe_tool("page_navigate") only if you need the full schema.',
      },
    ]);
    expect(response.autoActivated).toBe(true);
  });

  it('does not activate anything when auto_activate is omitted (search is a read)', async () => {
    const ctx = createCtx();
    state.engine.search.mockReturnValue([
      {
        name: 'page_navigate',
        description: 'Navigate page',
        shortDescription: 'Navigate page',
        score: 10,
        domain: 'browser',
        isActive: false,
      },
    ]);

    const response = parseResponse(await handleSearchTools(ctx, { query: 'inspect' }));

    expect(state.handleActivateDomain).not.toHaveBeenCalled();
    expect(state.activateToolNames).not.toHaveBeenCalled();
    expect(response.autoActivated).toBe(false);
    expect(response.mutatedToolList).toBe(false);
    expect(ctx.server.sendToolListChanged).not.toHaveBeenCalled();
    // The guidance still has to be followable: an inactive hit gets an
    // explicit activation step, not a "call it, it is ready" one.
    expect(response.nextActions[0].action).not.toBe('call');
  });

  it('respects auto_activate=false to skip auto-activation', async () => {
    const ctx = createCtx();
    state.activeNames = new Set(['browser_launch']);
    state.engine.search.mockReturnValue([
      {
        name: 'page_navigate',
        description: 'Navigate page',
        shortDescription: 'Navigate page',
        score: 10,
        domain: 'browser',
        isActive: false,
      },
      {
        name: 'network_get_requests',
        description: 'Get requests',
        shortDescription: 'Get requests',
        score: 9,
        domain: 'network',
        isActive: false,
      },
    ]);

    const response = parseResponse(
      await handleSearchTools(ctx, { query: 'inspect', top_k: 5, auto_activate: false }),
    );

    // With auto_activate=false, no domains or tools should be activated
    expect(state.handleActivateDomain).not.toHaveBeenCalled();
    expect(state.activateToolNames).not.toHaveBeenCalled();
    expect(response.autoActivated).toBeFalsy();
    expect(response.resultCount).toBe(2);
  });

  it('returns autoActivated=false when no tools were activated', async () => {
    const ctx = createCtx();
    state.engine.search.mockReturnValue([
      {
        name: 'page_navigate',
        description: 'Navigate page',
        shortDescription: 'Navigate page',
        score: 10,
        domain: 'browser',
        isActive: false,
      },
    ]);
    // Simulate activation
    state.activateToolNames.mockImplementation(async (c: any) => {
      if (c.server?.sendToolListChanged) await c.server.sendToolListChanged();
      return {
        activated: ['page_navigate'],
        alreadyActive: [],
        notFound: [],
        totalActive: 1,
      };
    });
    state.activeNames = new Set(['page_navigate']);

    const response = parseResponse(
      await handleSearchTools(ctx, { query: 'navigate', auto_activate: true }),
    );

    // autoActivated is true because page_navigate was inactive and now is active
    expect(response.autoActivated).toBe(true);
  });

  it('uses activateToolNames for tools in already-enabled domains', async () => {
    const ctx = createCtx({
      enabledDomains: new Set(['browser']),
    });
    state.engine.search.mockReturnValue([
      {
        name: 'page_navigate',
        description: 'Navigate page',
        shortDescription: 'Navigate page',
        score: 10,
        domain: 'browser',
        isActive: false,
      },
    ]);
    state.activateToolNames.mockImplementation(async (c: any) => {
      if (c.server?.sendToolListChanged) await c.server.sendToolListChanged();
      return {
        activated: ['page_navigate'],
        alreadyActive: [],
        notFound: [],
        totalActive: 1,
      };
    });
    state.activeNames = new Set(['page_navigate']);

    const response = parseResponse(
      await handleSearchTools(ctx, { query: 'navigate', auto_activate: true }),
    );

    // Domain already enabled → activate tool individually, not the domain
    expect(state.handleActivateDomain).not.toHaveBeenCalled();
    expect(state.activateToolNames).toHaveBeenCalledWith(ctx, ['page_navigate']);
    expect(response.autoActivated).toBe(true);
  });

  it('returns empty nextActions when no results are found', async () => {
    const ctx = createCtx();
    state.engine.search.mockReturnValue([]);

    const response = parseResponse(await handleSearchTools(ctx, { query: 'missing' }));

    expect(response).toEqual({
      query: 'missing',
      resultCount: 0,
      results: [],
      nextActions: [],
      mutatedToolList: false,
      autoActivated: false,
      hint:
        'For guided tool discovery with workflow detection, use route_tool instead. ' +
        'Tool definitions were NOT added to tools/list (the prompt cache stays intact). ' +
        'Invoke any result with call_tool({ name: "<tool>", args: {...} }); ' +
        'call activate_tools only when you need the schema inside tools/list.' +
        ' Few results — try distilling your query to key concepts (e.g. "hook fetch" instead of "how to intercept fetch requests").',
    });
    expect(state.describeTool).not.toHaveBeenCalled();
    expect(state.generateExampleArgs).not.toHaveBeenCalled();
  });

  it('warms ranked hits per tool and never expands to a domain', async () => {
    const ctx = createCtx({ enabledDomains: new Set<string>() });
    state.engine.search.mockReturnValue([
      {
        name: 'page_navigate',
        description: 'Navigate page',
        shortDescription: 'Navigate page',
        score: 10,
        domain: 'browser',
        isActive: false,
      },
      {
        name: 'network_enable',
        description: 'Enable network',
        shortDescription: 'Enable network',
        score: 9,
        domain: 'network',
        isActive: false,
      },
    ]);
    state.activeNames = new Set(['page_navigate', 'network_enable']);

    await handleSearchTools(ctx, { query: 'navigate', auto_activate: true });

    expect(state.handleActivateDomain).not.toHaveBeenCalled();
    expect(state.activateToolNames).toHaveBeenCalledWith(ctx, ['page_navigate', 'network_enable']);
  });

  it('drops hits below the score ratio instead of warming the whole tail', async () => {
    const ctx = createCtx();
    state.engine.search.mockReturnValue([
      { name: 'top_hit', score: 10, domain: 'browser', isActive: false },
      { name: 'near_hit', score: 4, domain: 'browser', isActive: false },
      { name: 'weak_hit', score: 3, domain: 'network', isActive: false },
      { name: 'noise', score: 1, domain: 'trace', isActive: false },
    ]);

    await handleSearchTools(ctx, { query: 'anything', auto_activate: true });

    // floor = 10 * 0.35 = 3.5
    expect(state.activateToolNames).toHaveBeenCalledWith(ctx, ['top_hit', 'near_hit']);
  });

  it('caps a single query at SEARCH_WARM_MAX_TOOLS_PER_QUERY', async () => {
    const ctx = createCtx();
    state.engine.search.mockReturnValue(
      Array.from({ length: 20 }, (_, index) => ({
        name: `hit_${index}`,
        score: 10,
        domain: 'browser',
        isActive: false,
      })),
    );

    await handleSearchTools(ctx, { query: 'many', auto_activate: true });

    const warmed = state.activateToolNames.mock.calls[0]?.[1] as string[];
    expect(warmed).toHaveLength(12);
    expect(warmed[0]).toBe('hit_0');
  });

  it('skips results that are already active', async () => {
    const ctx = createCtx();
    state.engine.search.mockReturnValue([
      { name: 'already', score: 10, domain: 'browser', isActive: true },
      { name: 'inactive', score: 9, domain: 'browser', isActive: false },
    ]);

    await handleSearchTools(ctx, { query: 'navigate', auto_activate: true });

    expect(state.activateToolNames).toHaveBeenCalledWith(ctx, ['inactive']);
  });

  it('warms nothing when the top score is zero', async () => {
    const ctx = createCtx();
    state.engine.search.mockReturnValue([
      { name: 'zero', score: 0, domain: 'browser', isActive: false },
    ]);

    await handleSearchTools(ctx, { query: 'navigate', auto_activate: true });

    expect(state.activateToolNames).not.toHaveBeenCalled();
  });

  it('leaves tools/list alone: warming itself never notifies the host', async () => {
    const ctx = createCtx({
      server: { sendToolListChanged: vi.fn(async () => undefined) },
    });
    // Warm-only outcome: the summary says nothing was registered.
    state.activateToolNames.mockImplementation(async () => ({
      activated: ['page_navigate'],
      alreadyActive: [],
      notFound: [],
      budgetExceeded: [],
      evicted: [],
      totalActive: 1,
      budget: { usedTokens: 0, maxTokens: 30000, activeTools: 0, maxTools: 50 },
      registered: [],
      warmed: ['page_navigate'],
      mutatedToolList: false,
      cacheCold: false,
      mutationPolicy: 'idle-only',
    }));
    state.engine.search.mockReturnValue([
      {
        name: 'page_navigate',
        description: 'Navigate page',
        shortDescription: 'Navigate page',
        score: 10,
        domain: 'browser',
        isActive: false,
      },
    ]);

    await handleSearchTools(ctx, { query: 'navigate', auto_activate: true });

    expect(state.activateToolNames).toHaveBeenCalledWith(ctx, ['page_navigate']);
    expect(ctx.server.sendToolListChanged).not.toHaveBeenCalled();
  });

  it('does not call sendToolListChanged when auto_activate=false', async () => {
    const ctx = createCtx({
      enabledDomains: new Set<string>(),
    });
    state.engine.search.mockReturnValue([
      {
        name: 'page_navigate',
        description: 'Navigate page',
        shortDescription: 'Navigate page',
        score: 10,
        domain: 'browser',
        isActive: false,
      },
    ]);

    await handleSearchTools(ctx, { query: 'navigate', auto_activate: false });

    expect(ctx.server.sendToolListChanged).not.toHaveBeenCalled();
    expect(state.handleActivateDomain).not.toHaveBeenCalled();
    expect(state.activateToolNames).not.toHaveBeenCalled();
  });

  it('warms hits across domains without activating any domain', async () => {
    const ctx = createCtx({
      enabledDomains: new Set<string>(),
    });
    state.engine.search.mockReturnValue([
      {
        name: 'page_navigate',
        description: 'Navigate page',
        shortDescription: 'Navigate page',
        score: 10,
        domain: 'browser',
        isActive: false,
      },
      {
        name: 'network_enable',
        description: 'Enable network',
        shortDescription: 'Enable network',
        score: 9,
        domain: 'network',
        isActive: false,
      },
    ]);
    state.activeNames = new Set(['page_navigate', 'network_enable']);

    await handleSearchTools(ctx, { query: 'both', auto_activate: true });

    expect(state.handleActivateDomain).not.toHaveBeenCalled();
    expect(state.activateToolNames).toHaveBeenCalledTimes(1);
    expect(state.activateToolNames).toHaveBeenCalledWith(ctx, ['page_navigate', 'network_enable']);
  });

  it('rejects a missing/non-string query without touching the engine', async () => {
    const ctx = createCtx();
    const response = parseResponse(await handleSearchTools(ctx, { query: 42 }));

    expect(response.success).toBe(false);
    expect(response.error).toMatch(/query is required/);
    expect(state.engine.search).not.toHaveBeenCalled();
  });

  it('clamps a negative top_k instead of slicing all-but-the-last-N candidates', async () => {
    const ctx = createCtx();
    state.engine.search.mockReturnValue([]);

    await handleSearchTools(ctx, { query: 'page', top_k: -5, auto_activate: false });

    expect(state.engine.search).toHaveBeenCalledWith(
      'page',
      0,
      expect.any(Set),
      expect.any(Set),
      'search',
    );
  });

  it('caps top_k above the documented maximum', async () => {
    const ctx = createCtx();
    state.engine.search.mockReturnValue([]);

    await handleSearchTools(ctx, { query: 'page', top_k: 999, auto_activate: false });

    expect(state.engine.search).toHaveBeenCalledWith(
      'page',
      30,
      expect.any(Set),
      expect.any(Set),
      'search',
    );
  });
});
