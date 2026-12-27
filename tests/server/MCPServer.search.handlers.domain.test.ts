import { beforeEach, describe, expect, it, vi } from 'vitest';

function tool(name: string, description = `desc_${name}`) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties: {} },
  };
}

const state = vi.hoisted(() => ({
  getToolsByDomains: vi.fn((domains: string[]) => {
    const builtin = [
      { tool: tool('page_navigate', 'Navigate page'), domain: 'browser' },
      { tool: tool('network_get_requests', 'Get requests'), domain: 'network' },
    ];
    return builtin.filter((entry) => domains.includes(entry.domain)).map((entry) => entry.tool);
  }),
  createToolHandlerMap: vi.fn((_: any, names?: Set<string>) =>
    Object.fromEntries(
      [...(names ?? new Set<string>())].map((name) => [name, vi.fn(async () => ({ name }))]),
    ),
  ),
  startDomainTtl: vi.fn(),
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
  searchCatalog: null as any,
}));

// Budget measurement resolves activated tool definitions through the catalog.
state.searchCatalog = {
  tools: [
    tool('page_navigate', 'Navigate page'),
    tool('network_get_requests', 'Get requests'),
    tool('browser_custom', 'Browser custom'),
  ],
  entries: [],
  entryByName: new Map(),
  toolByName: new Map(
    [
      tool('page_navigate', 'Navigate page'),
      tool('network_get_requests', 'Get requests'),
      tool('browser_custom', 'Browser custom'),
    ].map((candidate) => [candidate.name, candidate]),
  ),
  domainByToolName: new Map(),
  sceneKeywordsByToolName: new Map(),
};

vi.mock('@server/domains/shared/response', () => ({
  asTextResponse: (text: string) => ({
    content: [{ type: 'text', text }],
  }),
}));

vi.mock('@server/ToolCatalog', () => ({
  getToolsByDomains: state.getToolsByDomains,
}));

vi.mock('@server/ToolHandlerMap', () => ({
  createToolHandlerMap: state.createToolHandlerMap,
}));

vi.mock('@server/registry/index', () => ({
  getAllDomains: () => new Set(['browser', 'network']),
  getAllKnownDomains: () => new Set(['browser', 'network']),
  ensureDomainLoaded: vi.fn().mockResolvedValue(null),
}));

vi.mock('@server/registry/SearchCatalog', () => ({
  loadSearchCatalog: vi.fn(async () => state.searchCatalog),
}));

vi.mock('@server/activation/DomainTtlStore', () => ({
  startDomainTtl: state.startDomainTtl,
}));

vi.mock('@server/MCPServer.activation.ttl', () => ({
  startDomainTtl: state.startDomainTtl,
}));

vi.mock('@src/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@src/constants')>()),
  ACTIVATION_TTL_MINUTES: 45,
  SEARCH_WARM_SET_CAPACITY: 1,
  // These suites assert the idle-only contract. Pin the policy so a developer's
  // ambient MCP_TOOL_LIST_MUTATION_POLICY cannot change the verdicts.
  MCP_TOOL_LIST_MUTATION_POLICY: 'idle-only',
}));

vi.mock('@utils/logger', () => ({
  logger: state.logger,
}));

import { handleActivateDomain } from '@server/MCPServer.search.handlers.domain';
import { estimateToolTokens } from '@server/MCPServer.search.helpers';
import { MCP_TOOL_ACTIVATION_BUDGET_TOKENS, MCP_TOOL_MAX_ACTIVE_TOOLS } from '@src/constants';

function createCtx(overrides: Record<string, unknown> = {}) {
  return {
    selectedTools: [],
    activatedToolNames: new Set<string>(),
    extensionToolsByName: new Map<string, any>(),
    enabledDomains: new Set<string>(),
    activatedRegisteredTools: new Map<string, unknown>(),
    router: {
      addHandlers: vi.fn(),
      removeHandler: vi.fn(),
    },
    handlerDeps: {},
    registerSingleTool: vi.fn((toolDef: { name: string }) => ({
      remove: vi.fn(),
      name: toolDef.name,
    })),
    server: {
      sendToolListChanged: vi.fn(async () => undefined),
    },
    ...overrides,
    mcpLog: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn() },
  } as any;
}

function parseResponse(response: any) {
  return JSON.parse(response.content[0].text);
}

describe('MCPServer.search.handlers.domain', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('validates missing and unknown domains', async () => {
    const ctx = createCtx({
      extensionToolsByName: new Map([
        [
          'custom_tool',
          {
            name: 'custom_tool',
            domain: 'custom',
            tool: tool('custom_tool', 'Custom workflow'),
          },
        ],
      ]),
    });

    expect(parseResponse(await handleActivateDomain(ctx, {}))).toEqual({
      success: false,
      error: 'domain must be a non-empty string',
    });
    expect(parseResponse(await handleActivateDomain(ctx, { domain: 'missing' }))).toEqual({
      success: false,
      error: 'Unknown domain "missing". Valid: browser, network, custom',
    });
  });

  it('activates built-in and extension tools for a domain and starts TTL tracking', async () => {
    const extensionHandler = vi.fn(async () => ({ ok: true }));
    const ctx = createCtx({
      extensionToolsByName: new Map([
        [
          'browser_custom',
          {
            name: 'browser_custom',
            domain: 'browser',
            tool: tool('browser_custom', 'Browser custom'),
            handler: extensionHandler,
          },
        ],
      ]),
    });

    const response = parseResponse(await handleActivateDomain(ctx, { domain: 'browser' }));

    expect(response).toEqual({
      success: true,
      status: 'full',
      domain: 'browser',
      activationRatio: 1,
      activated: 2,
      activatedTools: ['page_navigate', 'browser_custom'],
      registered: ['page_navigate', 'browser_custom'],
      warmed: [],
      mutatedToolList: true,
      cacheCold: true,
      mutationPolicy: 'idle-only',
      skipped: [],
      evicted: [],
      budget: {
        usedTokens:
          estimateToolTokens(tool('page_navigate', 'Navigate page')) +
          estimateToolTokens(tool('browser_custom', 'Browser custom')),
        maxTokens: MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
        activeTools: 2,
        maxTools: MCP_TOOL_MAX_ACTIVE_TOOLS,
      },
      totalDomainTools: 2,
      ttlMinutes: 45,
    });
    expect(ctx.registerSingleTool).toHaveBeenCalledTimes(2);
    expect(state.createToolHandlerMap).toHaveBeenCalledWith(
      ctx.handlerDeps,
      new Set(['page_navigate']),
    );
    expect(ctx.router.addHandlers).toHaveBeenCalledWith(
      expect.objectContaining({ page_navigate: expect.any(Function) }),
    );
    expect(ctx.router.addHandlers).toHaveBeenCalledWith({ browser_custom: extensionHandler });
    expect(state.startDomainTtl).toHaveBeenCalledWith(ctx, 'browser', 45, [
      'page_navigate',
      'browser_custom',
    ]);
    expect(ctx.server.sendToolListChanged).toHaveBeenCalledOnce();
  });

  it('warms the domain without registering when the request started with a warm cache', async () => {
    const ctx = createCtx({ cacheColdAtRequestStart: false });

    const response = parseResponse(await handleActivateDomain(ctx, { domain: 'browser' }));

    expect(response).toEqual({
      success: true,
      status: 'full',
      domain: 'browser',
      activationRatio: 1,
      activated: 1,
      activatedTools: ['page_navigate'],
      registered: [],
      warmed: ['page_navigate'],
      mutatedToolList: false,
      cacheCold: false,
      mutationPolicy: 'idle-only',
      skipped: [],
      evicted: [],
      budget: {
        usedTokens: 0,
        maxTokens: MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
        activeTools: 0,
        maxTools: MCP_TOOL_MAX_ACTIVE_TOOLS,
      },
      totalDomainTools: 1,
      ttlMinutes: 45,
    });
    expect(ctx.registerSingleTool).not.toHaveBeenCalled();
    expect(ctx.warmedToolNames.has('page_navigate')).toBe(true);
    expect(state.startDomainTtl).toHaveBeenCalledWith(ctx, 'browser', 45, ['page_navigate']);
    expect(ctx.server.sendToolListChanged).not.toHaveBeenCalled();
  });

  it('accepts extension-only domains that are not part of the built-in domain list', async () => {
    const extensionHandler = vi.fn(async () => ({ ok: true }));
    const ctx = createCtx({
      extensionToolsByName: new Map([
        [
          'custom_tool',
          {
            name: 'custom_tool',
            domain: 'custom',
            tool: tool('custom_tool', 'Custom workflow'),
            handler: extensionHandler,
          },
        ],
      ]),
    });

    const response = parseResponse(await handleActivateDomain(ctx, { domain: 'custom' }));

    expect(response).toEqual({
      success: true,
      status: 'full',
      domain: 'custom',
      activationRatio: 1,
      activated: 1,
      activatedTools: ['custom_tool'],
      registered: ['custom_tool'],
      warmed: [],
      mutatedToolList: true,
      cacheCold: true,
      mutationPolicy: 'idle-only',
      skipped: [],
      evicted: [],
      budget: {
        usedTokens: estimateToolTokens(tool('custom_tool', 'Custom workflow')),
        maxTokens: MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
        activeTools: 1,
        maxTools: MCP_TOOL_MAX_ACTIVE_TOOLS,
      },
      totalDomainTools: 1,
      ttlMinutes: 45,
    });
    expect(ctx.router.addHandlers).toHaveBeenCalledWith({ custom_tool: extensionHandler });
  });

  it('skips already-active tools and avoids TTL or notification when nothing new is activated', async () => {
    const ctx = createCtx({
      selectedTools: [tool('page_navigate', 'Navigate page')],
      activatedToolNames: new Set(['browser_custom']),
      extensionToolsByName: new Map([
        [
          'browser_custom',
          {
            name: 'browser_custom',
            domain: 'browser',
            tool: tool('browser_custom', 'Browser custom'),
            handler: vi.fn(),
          },
        ],
      ]),
    });

    const response = parseResponse(await handleActivateDomain(ctx, { domain: 'browser' }));

    expect(response).toEqual({
      success: true,
      status: 'full',
      domain: 'browser',
      activationRatio: 1,
      activated: 0,
      activatedTools: [],
      registered: [],
      warmed: [],
      mutatedToolList: false,
      cacheCold: true,
      mutationPolicy: 'idle-only',
      skipped: [],
      evicted: [],
      budget: {
        usedTokens: estimateToolTokens(tool('browser_custom', 'Browser custom')),
        maxTokens: MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
        activeTools: 1,
        maxTools: MCP_TOOL_MAX_ACTIVE_TOOLS,
      },
      totalDomainTools: 2,
      ttlMinutes: 45,
    });
    expect(ctx.enabledDomains.has('browser')).toBe(true);
    expect(ctx.registerSingleTool).not.toHaveBeenCalled();
    expect(state.createToolHandlerMap).not.toHaveBeenCalled();
    expect(state.startDomainTtl).not.toHaveBeenCalled();
    expect(ctx.server.sendToolListChanged).not.toHaveBeenCalled();
  });

  it('passes ttlMinutes=0 through to TTL tracking and downgrades notify failures to warnings', async () => {
    const ctx = createCtx({
      server: {
        sendToolListChanged: vi.fn(async () => {
          throw new Error('notify failed');
        }),
      },
    });

    const response = parseResponse(
      await handleActivateDomain(ctx, { domain: 'browser', ttlMinutes: 0 }),
    );

    expect(response.ttlMinutes).toBe('no expiry');
    expect(state.startDomainTtl).toHaveBeenCalledWith(ctx, 'browser', 0, ['page_navigate']);
    expect(state.logger.warn).toHaveBeenCalledWith(
      'sendToolListChanged failed:',
      expect.any(Error),
    );
  });

  it('registers only the tools that fit the budget and reports the rejected ones', async () => {
    const pageTokens = estimateToolTokens(tool('page_navigate', 'Navigate page'));
    const networkTokens = estimateToolTokens(tool('network_get_requests', 'Get requests'));
    state.getToolsByDomains.mockReturnValueOnce([
      tool('page_navigate', 'Navigate page'),
      tool('network_get_requests', 'Get requests'),
    ]);
    const ctx = createCtx({
      baseTier: 'search',
      config: {
        mcp: { toolActivationBudgetTokens: pageTokens, toolActivationMaxTools: 10 },
      },
    });

    const response = parseResponse(await handleActivateDomain(ctx, { domain: 'browser' }));

    expect(response).toMatchObject({
      success: true,
      status: 'partial',
      domain: 'browser',
      activationRatio: 0.5,
      activated: 1,
      activatedTools: ['page_navigate'],
      skipped: [{ tool: 'network_get_requests', reason: 'budget' }],
      // The caller's caps, not the global defaults: only the first tool fits.
      recommendedSubset: ['page_navigate'],
      budget: {
        usedTokens: pageTokens,
        maxTokens: pageTokens,
        activeTools: 1,
        maxTools: 10,
      },
    });
    expect(response.nextAction).toContain('Activated 1/2 tool(s)');
    expect(response.nextAction).toContain('call_tool');
    expect(ctx.activatedToolNames.has('network_get_requests')).toBe(false);
    expect(ctx.registerSingleTool).toHaveBeenCalledTimes(1);
    // TTL tracks only the tools that were actually registered.
    expect(state.startDomainTtl).toHaveBeenCalledWith(ctx, 'browser', 45, ['page_navigate']);
    expect(networkTokens).toBeGreaterThan(0);
  });

  it('reports rejected (not success) when nothing fits the budget at all', async () => {
    state.getToolsByDomains.mockReturnValueOnce([tool('page_navigate', 'Navigate page')]);
    const ctx = createCtx({
      baseTier: 'search',
      config: { mcp: { toolActivationBudgetTokens: 0, toolActivationMaxTools: 10 } },
    });

    const response = parseResponse(await handleActivateDomain(ctx, { domain: 'browser' }));

    expect(response).toMatchObject({
      success: false,
      status: 'rejected',
      activationRatio: 0,
      activated: 0,
      skipped: [{ tool: 'page_navigate', reason: 'budget' }],
    });
    expect(ctx.enabledDomains.has('browser')).toBe(false);
    expect(response.nextAction).toContain('Nothing could be activated');
    expect(response.nextAction).toContain('call_tool');
    expect(ctx.registerSingleTool).not.toHaveBeenCalled();
    expect(ctx.server.sendToolListChanged).not.toHaveBeenCalled();
  });

  it('caps the recommended subset at the tool limit for an over-large domain', async () => {
    state.getToolsByDomains.mockReturnValueOnce([
      tool('page_navigate', 'Navigate page'),
      tool('network_get_requests', 'Get requests'),
    ]);
    const ctx = createCtx({
      baseTier: 'search',
      config: { mcp: { toolActivationBudgetTokens: 1_000_000, toolActivationMaxTools: 1 } },
    });

    const response = parseResponse(await handleActivateDomain(ctx, { domain: 'browser' }));

    expect(response).toMatchObject({
      status: 'partial',
      activationRatio: 0.5,
      activatedTools: ['page_navigate'],
      skipped: [{ tool: 'network_get_requests', reason: 'budget' }],
      recommendedSubset: ['page_navigate'],
    });
  });

  it('deduplicates extension overrides and emits canonical activation EventBus events', async () => {
    const extensionHandler = vi.fn(async () => ({ overridden: true }));
    const emit = vi.fn(async () => undefined);
    const ctx = createCtx({
      eventBus: { emit },
      extensionToolsByName: new Map([
        [
          'page_navigate',
          {
            name: 'page_navigate',
            domain: 'browser',
            tool: tool('page_navigate', 'Overridden navigate'),
            handler: extensionHandler,
          },
        ],
      ]),
    });

    const response = parseResponse(await handleActivateDomain(ctx, { domain: 'browser' }));

    expect(response).toMatchObject({
      success: true,
      status: 'full',
      totalDomainTools: 1,
      activated: 1,
      activatedTools: ['page_navigate'],
      registered: ['page_navigate'],
    });
    expect(ctx.registerSingleTool).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      'tool.activation.changed',
      expect.objectContaining({
        action: 'activated',
        toolNames: ['page_navigate'],
      }),
    );
    expect(emit).toHaveBeenCalledWith(
      'tool:activated',
      expect.objectContaining({
        toolName: 'page_navigate',
        domain: 'browser',
      }),
    );
  });

  it('keeps previously timed tools when extending a partially activated domain', async () => {
    const ctx = createCtx({
      activatedToolNames: new Set(['page_navigate']),
      domainTtlEntries: new Map([
        ['browser', { toolNames: new Set(['page_navigate', 'removed_tool']) }],
      ]),
      extensionToolsByName: new Map([
        [
          'browser_custom',
          {
            name: 'browser_custom',
            domain: 'browser',
            tool: tool('browser_custom'),
          },
        ],
      ]),
    });
    await handleActivateDomain(ctx, { domain: 'browser' });
    const tracked = state.startDomainTtl.mock.calls[0]?.[3] as Iterable<string>;
    expect(new Set(tracked)).toEqual(new Set(['page_navigate', 'browser_custom']));
  });

  it('registers and announces each tool once across overlapping requests', async () => {
    const emit = vi.fn(async () => undefined);
    const ctx = createCtx({ eventBus: { emit } });
    const calls = await Promise.all([
      handleActivateDomain(ctx, { domain: 'browser' }),
      handleActivateDomain(ctx, { domain: 'browser' }),
    ]);
    expect(ctx.registerSingleTool).toHaveBeenCalledTimes(1);
    expect(ctx.server.sendToolListChanged).toHaveBeenCalledTimes(1);
    expect(
      calls
        .map(parseResponse)
        .map((result) => result.activated)
        .toSorted(),
    ).toEqual([0, 1]);
    expect(calls.map(parseResponse).every((result) => result.status === 'full')).toBe(true);
  });

  it('releases the activation queue before notifying observers', async () => {
    const ctx = createCtx();
    const observed: number[] = [];
    const observer = vi.fn(async () => {
      const next = await handleActivateDomain(ctx, { domain: 'browser' });
      observed.push(parseResponse(next).activated);
    });
    ctx.server.sendToolListChanged.mockImplementationOnce(observer);
    await handleActivateDomain(ctx, { domain: 'browser' });
    expect(observed).toEqual([0]);
    expect(ctx.registerSingleTool).toHaveBeenCalledTimes(1);
  });

  it('allows the next activation to retry after registration throws', async () => {
    const ctx = createCtx();
    ctx.registerSingleTool.mockImplementationOnce(() => {
      throw new Error('registration failed');
    });
    await expect(handleActivateDomain(ctx, { domain: 'browser' })).rejects.toThrow(
      'registration failed',
    );
    const result = parseResponse(await handleActivateDomain(ctx, { domain: 'browser' }));
    expect(result).toMatchObject({ success: true, activated: 1 });
  });

  it('tracks and announces completed registrations before a later failure is rethrown', async () => {
    const tools = [tool('sample_a'), tool('sample_b')];
    state.getToolsByDomains.mockReturnValueOnce(tools).mockReturnValueOnce(tools);
    const error = new Error('second registration failed');
    const emit = vi.fn();
    const ctx = createCtx({ eventBus: { emit }, domainTtlEntries: new Map() });
    ctx.registerSingleTool.mockReturnValueOnce({ remove: vi.fn() }).mockImplementationOnce(() => {
      throw error;
    });
    state.startDomainTtl.mockImplementationOnce((context, domain, _ttl, names) => {
      context.domainTtlEntries.set(domain, { toolNames: new Set(names) });
    });

    await expect(handleActivateDomain(ctx, { domain: 'browser' })).rejects.toBe(error);
    expect(ctx.activatedToolNames).toEqual(new Set(['sample_a']));
    expect(ctx.router.addHandlers).toHaveBeenCalledWith({ sample_a: expect.any(Function) });
    expect(state.startDomainTtl).toHaveBeenCalledWith(ctx, 'browser', 45, ['sample_a']);
    expect(ctx.server.sendToolListChanged).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      'tool:activated',
      expect.objectContaining({ toolName: 'sample_a' }),
    );

    const retry = parseResponse(await handleActivateDomain(ctx, { domain: 'browser' }));
    expect(retry).toMatchObject({ status: 'full', registered: ['sample_b'] });
    expect(ctx.registerSingleTool).toHaveBeenCalledTimes(3);
    expect(new Set(state.startDomainTtl.mock.calls.at(-1)?.[3])).toEqual(
      new Set(['sample_a', 'sample_b']),
    );
  });

  it('notifies observers about an eviction even if the replacement registration fails', async () => {
    const ctx = createCtx({
      baseTier: 'search',
      config: { mcp: { toolActivationBudgetTokens: 1_000_000, toolActivationMaxTools: 1 } },
      activatedToolNames: new Set(['page_navigate']),
    });
    const error = new Error('replacement registration failed');
    ctx.registerSingleTool.mockImplementationOnce(() => {
      throw error;
    });

    await expect(handleActivateDomain(ctx, { domain: 'network' })).rejects.toBe(error);
    expect(ctx.activatedToolNames.size).toBe(0);
    expect(ctx.server.sendToolListChanged).toHaveBeenCalledTimes(1);
    expect(state.startDomainTtl).not.toHaveBeenCalled();
  });

  it('publishes activation before a reentrant notification can evict the same tool', async () => {
    const emit = vi.fn();
    const ctx = createCtx({
      baseTier: 'search',
      config: { mcp: { toolActivationBudgetTokens: 1_000_000, toolActivationMaxTools: 1 } },
      eventBus: { emit },
    });
    ctx.server.sendToolListChanged.mockImplementationOnce(async () => {
      await handleActivateDomain(ctx, { domain: 'network' });
    });
    state.searchCatalog.entryByName.set('page_navigate', { domain: 'browser' });
    try {
      await handleActivateDomain(ctx, { domain: 'browser' });
    } finally {
      state.searchCatalog.entryByName.delete('page_navigate');
    }

    expect(ctx.activatedToolNames).toEqual(new Set(['network_get_requests']));
    const events = emit.mock.calls.filter(([, payload]) => payload.toolName === 'page_navigate');
    expect(events.map(([event]) => event)).toEqual(['tool:activated', 'tool:deactivated']);
  });

  it.each([false, true])(
    'reports only retained warm entries after overflow (prewarmed: %s)',
    async (prewarmed) => {
      const emit = vi.fn();
      const ctx = createCtx({ cacheColdAtRequestStart: false, eventBus: { emit } });
      if (prewarmed) {
        await handleActivateDomain(ctx, { domain: 'browser' });
        vi.clearAllMocks();
      }
      state.getToolsByDomains.mockReturnValueOnce([tool('page_navigate'), tool('sample_b')]);

      const result = parseResponse(await handleActivateDomain(ctx, { domain: 'browser' }));

      expect(result).toMatchObject({
        status: 'partial',
        activationRatio: 0.5,
        activated: 1,
        activatedTools: ['sample_b'],
        warmed: ['sample_b'],
        skipped: [{ tool: 'page_navigate', reason: 'warm-capacity' }],
        recommendedSubset: ['sample_b'],
      });
      expect(result.nextAction).toContain('warm');
      expect(ctx.warmedToolNames).toEqual(new Set(['sample_b']));
      expect(ctx.router.addHandlers).toHaveBeenCalledWith({ sample_b: expect.any(Function) });
      expect(state.startDomainTtl).toHaveBeenCalledWith(ctx, 'browser', 45, ['sample_b']);
      expect(ctx.server.sendToolListChanged).not.toHaveBeenCalled();
      expect(emit).toHaveBeenCalledTimes(2);
      expect(emit).toHaveBeenCalledWith(
        'tool.activation.changed',
        expect.objectContaining({ action: 'activated', toolNames: ['sample_b'] }),
      );
      expect(emit).toHaveBeenCalledWith(
        'tool:activated',
        expect.objectContaining({ toolName: 'sample_b' }),
      );
    },
  );

  it('wires a registered extension handler only once', async () => {
    const handler = vi.fn();
    const ctx = createCtx({
      extensionToolsByName: new Map([
        [
          'browser_custom',
          {
            name: 'browser_custom',
            domain: 'browser',
            tool: tool('browser_custom'),
            handler,
          },
        ],
      ]),
    });
    await handleActivateDomain(ctx, { domain: 'browser' });
    const calls = ctx.router.addHandlers.mock.calls as [Record<string, unknown>][];
    expect(calls.filter(([handlers]) => handlers.browser_custom === handler)).toHaveLength(1);
  });

  it('skips already-warmed tools on repeated warm-only activations', async () => {
    const emit = vi.fn(async () => undefined);
    const ctx = createCtx({ cacheColdAtRequestStart: false, eventBus: { emit } });

    const first = parseResponse(await handleActivateDomain(ctx, { domain: 'browser' }));
    expect(first).toMatchObject({
      success: true,
      status: 'full',
      activated: 1,
      warmed: ['page_navigate'],
    });

    emit.mockClear();
    state.startDomainTtl.mockClear();
    ctx.router.addHandlers.mockClear();

    const second = parseResponse(await handleActivateDomain(ctx, { domain: 'browser' }));
    expect(second).toMatchObject({
      success: true,
      status: 'full',
      activationRatio: 1,
      activated: 0,
      activatedTools: [],
      warmed: [],
    });
    expect(ctx.router.addHandlers).not.toHaveBeenCalled();
    expect(state.startDomainTtl).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });
});
