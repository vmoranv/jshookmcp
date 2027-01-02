import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tool } from '@modelcontextprotocol/server';
import { DEFAULT_SEARCH_CONFIG } from '@src/config/search-defaults';
import { createToolHandlerMap } from '@server/ToolHandlerMap';
import type { MCPServerContext } from '@server/MCPServer.context';
import { estimateToolTokens } from '@server/MCPServer.search.helpers';
import { ToolCallContextGuard } from '@server/ToolCallContextGuard';
import { MCP_TOOL_ACTIVATION_BUDGET_TOKENS, MCP_TOOL_MAX_ACTIVE_TOOLS } from '@src/constants';

function tool(name: string, description = `desc_${name}`): Tool {
  // Cast: the v2 Tool inputSchema type is a deep Zod-derived union; a minimal
  // literal against it triggers TS2589. The shape here is wire-correct.
  return {
    name,
    description,
    inputSchema: { type: 'object', properties: {} },
  } as unknown as Tool;
}

const state = vi.hoisted(() => ({
  constructors: [] as Array<{ args: any[] }>,
  searches: [] as Array<{ query: string; topK: number; active: string[] }>,
  searchImpl: undefined as
    | ((query: string, topK: number, activeNames?: Set<string>) => unknown[])
    | undefined,
}));

vi.mock('@server/ToolCatalog', () => {
  const builtinTools = [
    tool('browser_launch', 'Launch a browser'),
    tool('page_navigate', 'Navigate a page'),
    tool('network_enable', 'Enable network monitoring'),
    tool('network_get_requests', 'Inspect network requests'),
    tool('get_token_budget_stats', 'Inspect token budget state'),
  ];
  return {
    allTools: builtinTools,
    getToolDomain: (name: string) => {
      if (name === 'get_token_budget_stats') return 'maintenance';
      if (name === 'network_enable' || name === 'network_get_requests') return 'network';
      if (name === 'browser_launch' || name === 'page_navigate') return 'browser';
      return undefined;
    },
    getToolsByDomains: (domains: string[]) =>
      builtinTools.filter((candidate) => {
        const domain =
          candidate.name === 'get_token_budget_stats'
            ? 'maintenance'
            : candidate.name.startsWith('network_')
              ? 'network'
              : 'browser';
        return domains.includes(domain);
      }),
    getToolMinimalTier: (name: string) => {
      if (name === 'browser_launch' || name === 'page_navigate') return 'workflow';
      if (name === 'network_enable' || name === 'network_get_requests') return 'workflow';
      if (name === 'get_token_budget_stats') return 'search';
      return null;
    },
    getTierIndex: (tier: string) => {
      if (tier === 'search') return 0;
      if (tier === 'workflow') return 1;
      if (tier === 'full') return 2;
      return -1;
    },
    getProfileDomains: (_tier: string) => [],
    TIER_ORDER: ['search', 'workflow', 'full'],
  };
});

vi.mock('@server/registry/SearchCatalog', () => {
  const tools = [
    tool('browser_launch', 'Launch a browser'),
    tool('page_navigate', 'Navigate a page'),
    tool('network_enable', 'Enable network monitoring'),
    tool('network_get_requests', 'Inspect network requests'),
    tool('get_token_budget_stats', 'Inspect token budget state'),
  ];
  const domainFor = (name: string) =>
    name === 'get_token_budget_stats'
      ? 'maintenance'
      : name.startsWith('network_')
        ? 'network'
        : 'browser';
  const entries = tools.map((candidate) => ({
    tool: candidate,
    domain: domainFor(candidate.name),
  }));
  const catalog = {
    tools,
    entries,
    entryByName: new Map(entries.map((entry) => [entry.tool.name, entry])),
    toolByName: new Map(tools.map((candidate) => [candidate.name, candidate])),
    domainByToolName: new Map(
      tools.map((candidate) => [candidate.name, domainFor(candidate.name)]),
    ),
    sceneKeywordsByToolName: new Map(),
  };
  return {
    loadSearchCatalog: vi.fn(async () => catalog),
    getLoadedSearchCatalog: vi.fn(() => catalog),
  };
});

vi.mock('@server/registry/generated-domains', () => ({
  DOMAIN_TOOL_COUNT_MAP: { browser: 2, network: 2 },
}));

vi.mock('@server/ToolHandlerMap', () => ({
  createToolHandlerMap: vi.fn(() => ({})),
}));

vi.mock('@server/registry/index', () => ({
  getAllDomains: () => new Set(['browser', 'network', 'workflow']),
  getAllKnownDomains: () => new Set(['browser', 'network', 'workflow']),
  ensureDomainLoaded: vi.fn().mockResolvedValue(null),
  getRegistrationByName: (name: string) => {
    const definitions = new Map([
      ['browser_launch', tool('browser_launch', 'Launch a browser')],
      ['page_navigate', tool('page_navigate', 'Navigate a page')],
      ['network_enable', tool('network_enable', 'Enable network monitoring')],
      ['network_get_requests', tool('network_get_requests', 'Inspect network requests')],
      ['get_token_budget_stats', tool('get_token_budget_stats', 'Inspect token budget state')],
    ]);
    const candidate = definitions.get(name);
    return candidate ? { tool: candidate } : undefined;
  },
  getAllRegistrations: () => [
    { domain: 'browser', tool: tool('browser_launch') },
    { domain: 'browser', tool: tool('page_navigate') },
    { domain: 'network', tool: tool('network_enable') },
    { domain: 'network', tool: tool('network_get_requests') },
  ],
  ensureAllDomainsLoaded: vi.fn().mockResolvedValue(undefined),
  getAllManifests: () => [
    {
      domain: 'browser',
      workflowRule: {
        patterns: [/(browser|page|navigate|screenshot|click|type|scrape)/i],
        priority: 90,
        tools: [
          'page_navigate',
          'page_evaluate',
          'browser_jsdom_parse',
          'console_get_logs',
          'page_click',
          'page_type',
          'page_screenshot',
        ],
        hint: 'Browser automation workflow',
      },
      prerequisites: {
        page_navigate: [
          {
            condition: 'Browser must be launched',
            fix: 'Call browser_launch or browser_attach first',
          },
        ],
      },
    },
    {
      domain: 'network',
      workflowRule: {
        patterns: [/(capture|intercept|monitor|hook).*(network|request|response|api|traffic)/i],
        priority: 100,
        tools: [
          'run_extension_workflow',
          'network_enable',
          'page_navigate',
          'network_get_requests',
        ],
        hint: 'Network capture workflow',
      },
      prerequisites: {
        network_get_requests: [
          {
            condition: 'Browser must be launched',
            fix: 'Call browser_launch or browser_attach first',
          },
          { condition: 'Network monitoring must be enabled', fix: 'Call network_enable first' },
        ],
      },
    },
  ],
}));

vi.mock('@server/registry/state', () => ({
  getAllDomains: () => new Set(['browser', 'network', 'workflow']),
  getAllKnownDomains: () => new Set(['browser', 'network', 'workflow']),
  onRegistryInvalidate: vi.fn(),
  ensureDomainLoaded: vi.fn().mockResolvedValue(null),
  getRegistrationByName: (name: string) => {
    const definitions = new Map([
      ['browser_launch', tool('browser_launch', 'Launch a browser')],
      ['page_navigate', tool('page_navigate', 'Navigate a page')],
      ['network_enable', tool('network_enable', 'Enable network monitoring')],
      ['network_get_requests', tool('network_get_requests', 'Inspect network requests')],
      ['get_token_budget_stats', tool('get_token_budget_stats', 'Inspect token budget state')],
    ]);
    const candidate = definitions.get(name);
    return candidate ? { tool: candidate } : undefined;
  },
  getLoadedRegistrations: () => [
    { domain: 'browser', tool: tool('browser_launch') },
    { domain: 'browser', tool: tool('page_navigate') },
    { domain: 'network', tool: tool('network_enable') },
    { domain: 'network', tool: tool('network_get_requests') },
  ],
  ensureAllDomainsLoaded: vi.fn().mockResolvedValue(undefined),
  getLoadedManifests: () => [
    {
      domain: 'browser',
      registrations: [
        { domain: 'browser', tool: tool('browser_launch') },
        { domain: 'browser', tool: tool('page_navigate') },
      ],
      workflowRule: {
        patterns: [/(browser|page|navigate|screenshot|click|type|scrape)/i],
        priority: 90,
        tools: [
          'page_navigate',
          'page_evaluate',
          'browser_jsdom_parse',
          'console_get_logs',
          'page_click',
          'page_type',
          'page_screenshot',
        ],
        hint: 'Browser automation workflow',
      },
      prerequisites: {
        page_navigate: [
          {
            condition: 'Browser must be launched',
            fix: 'Call browser_launch or browser_attach first',
          },
        ],
      },
    },
    {
      domain: 'network',
      registrations: [
        { domain: 'network', tool: tool('network_enable') },
        { domain: 'network', tool: tool('network_get_requests') },
      ],
      workflowRule: {
        patterns: [/(capture|intercept|monitor|hook).*(network|request|response|api|traffic)/i],
        priority: 100,
        tools: [
          'run_extension_workflow',
          'network_enable',
          'page_navigate',
          'network_get_requests',
        ],
        hint: 'Network capture workflow',
      },
      prerequisites: {
        network_get_requests: [
          {
            condition: 'Browser must be launched',
            fix: 'Call browser_launch or browser_attach first',
          },
          { condition: 'Network monitoring must be enabled', fix: 'Call network_enable first' },
        ],
      },
    },
  ],
}));

vi.mock('@server/registry/views', () => ({
  getLoadedDomainNames: () => new Set(['browser', 'network', 'workflow']),
  getAllKnownDomains: () => new Set(['browser', 'network', 'workflow']),
  getRegistrationByName: (name: string) => {
    const definitions = new Map([
      ['browser_launch', tool('browser_launch', 'Launch a browser')],
      ['page_navigate', tool('page_navigate', 'Navigate a page')],
      ['network_enable', tool('network_enable', 'Enable network monitoring')],
      ['network_get_requests', tool('network_get_requests', 'Inspect network requests')],
      ['get_token_budget_stats', tool('get_token_budget_stats', 'Inspect token budget state')],
    ]);
    const candidate = definitions.get(name);
    return candidate ? { tool: candidate } : undefined;
  },
  getLoadedRegistrations: () => [
    { domain: 'browser', tool: tool('browser_launch') },
    { domain: 'browser', tool: tool('page_navigate') },
    { domain: 'network', tool: tool('network_enable') },
    { domain: 'network', tool: tool('network_get_requests') },
  ],
  getAllManifests: () => [
    {
      domain: 'browser',
      workflowRule: {
        patterns: [/(browser|page|navigate|screenshot|click|type|scrape)/i],
        priority: 90,
        tools: [
          'page_navigate',
          'page_evaluate',
          'browser_jsdom_parse',
          'console_get_logs',
          'page_click',
          'page_type',
          'page_screenshot',
        ],
        hint: 'Browser automation workflow',
      },
      prerequisites: {
        page_navigate: [
          {
            condition: 'Browser must be launched',
            fix: 'Call browser_launch or browser_attach first',
          },
        ],
      },
    },
    {
      domain: 'network',
      workflowRule: {
        patterns: [/(capture|intercept|monitor|hook).*(network|request|response|api|traffic)/i],
        priority: 100,
        tools: [
          'run_extension_workflow',
          'network_enable',
          'page_navigate',
          'network_get_requests',
        ],
        hint: 'Network capture workflow',
      },
      prerequisites: {
        network_get_requests: [
          {
            condition: 'Browser must be launched',
            fix: 'Call browser_launch or browser_attach first',
          },
          { condition: 'Network monitoring must be enabled', fix: 'Call network_enable first' },
        ],
      },
    },
  ],
  getToolDomain: (name: string) => {
    const defs = new Map([
      ['browser_launch', 'browser'],
      ['page_navigate', 'browser'],
      ['network_enable', 'network'],
      ['network_get_requests', 'network'],
      ['get_token_budget_stats', 'system'],
    ]);
    return defs.get(name) ?? null;
  },
  buildToolDomainMap: () => {
    const defs: Array<[string, string]> = [
      ['browser_launch', 'browser'],
      ['page_navigate', 'browser'],
      ['network_enable', 'network'],
      ['network_get_requests', 'network'],
      ['get_token_budget_stats', 'system'],
    ];
    return new Map(defs);
  },
}));

vi.mock('@server/ToolSearch', () => ({
  ToolSearchEngine: class MockToolSearchEngine {
    constructor(...args: any[]) {
      state.constructors.push({ args });
    }

    search(query: string, topK: number, activeNames?: Set<string>) {
      state.searches.push({
        query,
        topK,
        active: [...(activeNames ?? new Set<string>())].toSorted(),
      });
      if (state.searchImpl) {
        return state.searchImpl(query, topK, activeNames);
      }
      return [
        {
          name: `engine_${state.constructors.length}`,
          description: 'mock result',
          shortDescription: 'mock result',
          score: 1,
          domain: 'browser',
          isActive: activeNames?.has('page_navigate') ?? false,
        },
      ];
    }

    getSearchQualityTracker() {
      return { getEnhancementSuggestions: () => null };
    }

    getCatalogSnapshot() {
      return [];
    }

    getStateRoot() {
      return '0'.repeat(64);
    }
  },
}));

vi.mock('@src/utils/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@src/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@src/constants')>()),
  SEARCH_AUTO_ACTIVATE_DOMAINS: true,
  ACTIVATION_TTL_MINUTES: 30,
  SEARCH_WORKFLOW_DOMAIN_BOOST_MULTIPLIER: 1.5,
  // These suites assert the idle-only contract. Pin the policy so a developer's
  // ambient MCP_TOOL_LIST_MUTATION_POLICY cannot change the verdicts.
  MCP_TOOL_LIST_MUTATION_POLICY: 'idle-only',
}));

vi.mock('@server/extensions/ExtensionManager', () => ({
  ensureWorkflowsLoaded: vi.fn(async () => undefined),
}));

type RegisterSearchMetaTools = typeof import('@server/MCPServer.search').registerSearchMetaTools;
let registerSearchMetaTools: RegisterSearchMetaTools;

interface RegisteredToolInfo {
  options: {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  };
  handler: (args: Record<string, any>) => Promise<any>;
}

interface MockContext extends MCPServerContext {
  registeredToolsForTest: Map<string, RegisteredToolInfo>;
}

// Record overrides (not DeepPartial<MCPServerContext>): instantiating a deep
// partial of the v2 context (Zod-derived Tool schema unions) blows the TS2589
// instantiation-depth budget for no test benefit — this is a loose mock.
function createCtx(overrides: Record<string, unknown> = {}): MockContext {
  const registered = new Map<string, RegisteredToolInfo>();
  const ctx = {
    baseTier: 'search',
    selectedTools: [tool('browser_launch')],
    activatedToolNames: new Set<string>(),
    extensionToolsByName: new Map<
      string,
      { name: string; domain: string; tool: Tool; handler?: Function; registeredTool?: any }
    >(),
    extensionPluginsById: new Map<string, unknown>(),
    extensionWorkflowsById: new Map<string, unknown>(),
    extensionWorkflowRuntimeById: new Map<string, unknown>(),
    enabledDomains: new Set<string>(['browser']),
    activatedRegisteredTools: new Map<string, unknown>(),
    domainTtlEntries: new Map<string, unknown>(),
    metaToolsByName: new Map(),
    config: { search: structuredClone(DEFAULT_SEARCH_CONFIG) },
    router: { addHandlers: vi.fn(), removeHandler: vi.fn() },
    handlerDeps: {},
    server: {
      registerTool: vi.fn(
        (name: string, options: any, handler: (args: Record<string, unknown>) => Promise<any>) => {
          registered.set(name, { options, handler } as RegisteredToolInfo);
        },
      ),
      sendToolListChanged: vi.fn(async () => undefined),
    },
    registerSingleTool: vi.fn(() => ({ remove: vi.fn() })),
    reloadExtensions: vi.fn(async () => ({ success: true })),
    listExtensions: vi.fn(() => ({ success: true })),
    mcpLog: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
    getDomainInstance: vi.fn(() => undefined),
    registeredToolsForTest: registered,
    ...overrides,
  } as unknown as MockContext;
  return ctx;
}

interface McpResponse {
  content: { type: string; text: string }[];
  isError?: boolean;
}

interface SearchToolsResponse {
  results: Array<{
    name: string;
    description: string;
    score: number;
    domain: string;
    isActive: boolean;
  }>;
  resultCount: number;
  hint: string;
  nextActions: any[];
  autoActivated?: boolean;
  autoActivatedDomains?: string[];
}

interface RouteToolResponse {
  autoActivated: boolean;
  activatedNames: string[];
  recommendations: Array<{ name: string; domain: string; isActive: boolean }>;
  nextActions: any[];
}

interface CommonSuccessResponse {
  success: boolean;
  activated?: string[];
  deactivated?: string[];
  alreadyActive?: string[];
  notActivated?: string[];
  notFound?: string[];
  totalActive?: number;
  hint?: string;
  tool?: Tool;
  domain?: string;
  activatedTools?: string[];
  totalDomainTools?: number;
  ttlMinutes?: number | string;
  called?: Record<string, unknown>;
  calledCount?: number;
  uncataloguedCalls?: string[];
  uncataloguedCallCount?: number;
  totalKnownTools?: number;
  uncalled?: string[];
  uncalledCount?: number;
  budgetExceeded?: string[];
  budget?: Record<string, number>;
}

function parseResponse<T>(response: McpResponse): T {
  // @ts-expect-error — auto-suppressed [TS2532]
  const text = response.content[0].text;
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new Error(`Expected JSON response, got: ${text}`, { cause: error });
  }
}

describe('MCPServer.search', () => {
  beforeEach(async () => {
    state.constructors.length = 0;
    state.searches.length = 0;
    state.searchImpl = undefined;
    vi.clearAllMocks();
    vi.resetModules();
    ({ registerSearchMetaTools } = await import('@server/MCPServer.search'));
  });

  it('builds a description that includes loaded extension counts', () => {
    const ctx = createCtx({
      extensionToolsByName: new Map([
        [
          'custom_tool',
          {
            name: 'custom_tool',
            domain: 'workflow',
            tool: tool('custom_tool', 'Custom workflow tool'),
          },
        ],
      ]),
      extensionWorkflowRuntimeById: new Map([['wf-1', {}]]),
    });

    registerSearchMetaTools(ctx);
    const searchToolsRegistration = ctx.registeredToolsForTest.get('search_tools')!;

    // Extension tool counted in total (4 built-in + 1 extension = 5) and in the loaded-extension count.
    expect(searchToolsRegistration.options.description).toContain('Search 5 tools');
    expect(searchToolsRegistration.options.description).toContain('(1 currently loaded)');
    expect(searchToolsRegistration.options.description).toContain(
      'activate_tools for exact matches',
    );
  });

  it('enumerates known domains in activate_domain (regression: search profile rendered "Domains: .")', () => {
    // getAllKnownDomains() is build-time metadata and stays populated even when
    // the search profile has loaded 0 manifests. The old description used
    // getAllDomains() (loaded manifests only) and rendered an empty clause.
    const ctx = createCtx();
    registerSearchMetaTools(ctx);
    const description = ctx.registeredToolsForTest.get('activate_domain')!.options.description;

    expect(description).toContain('Domains: browser, network, workflow.');
    expect(description).not.toContain('Domains: .');
    // The dead-end pointer to reload_extensions (a workflow/full-tier tool) is gone.
    expect(description).not.toContain('reload_extensions');
  });

  it('reuses the cached search engine when the signature is unchanged', async () => {
    const ctx = createCtx();
    ctx.activatedToolNames.add('page_navigate');

    registerSearchMetaTools(ctx);
    const searchHandler = ctx.registeredToolsForTest.get('search_tools')!.handler;

    const first = parseResponse<SearchToolsResponse>(
      await searchHandler({ query: 'page', top_k: 5 }),
    );
    const second = parseResponse<SearchToolsResponse>(
      await searchHandler({ query: 'page', top_k: 5 }),
    );

    // @ts-expect-error — auto-suppressed [TS2532]
    expect(first.results[0].name).toBe('engine_1');
    // @ts-expect-error — auto-suppressed [TS2532]
    expect(second.results[0].name).toBe('engine_1');
    expect(state.constructors).toHaveLength(1);
    expect(state.searches).toHaveLength(2);
    expect(state.searches[0]?.active).toEqual(['browser_launch', 'page_navigate']);
  });

  it('defaults search_tools top_k to 10 when omitted', async () => {
    const ctx = createCtx();
    registerSearchMetaTools(ctx);
    const searchHandler = ctx.registeredToolsForTest.get('search_tools')!.handler;

    const response = parseResponse<SearchToolsResponse>(await searchHandler({ query: 'page' }));

    expect(response.resultCount).toBe(1);
    expect(state.searches).toHaveLength(1);
    expect(state.searches[0]?.topK).toBe(10);
  });

  it('returns a hint that explains tool usage', async () => {
    const ctx = createCtx();
    registerSearchMetaTools(ctx);
    const searchHandler = ctx.registeredToolsForTest.get('search_tools')!.handler;

    const response = parseResponse<SearchToolsResponse>(await searchHandler({ query: 'page' }));

    expect(response.hint).toContain(
      'For guided tool discovery with workflow detection, use route_tool instead',
    );
    expect(response.hint).toContain('call_tool');
  });

  it('returns direct-call nextActions with exampleArgs instead of forcing describe_tool', async () => {
    const ctx = createCtx();
    registerSearchMetaTools(ctx);
    const searchHandler = ctx.registeredToolsForTest.get('search_tools')!.handler;

    state.searchImpl = () => [
      {
        name: 'page_navigate',
        description: 'Navigate a page',
        shortDescription: 'Navigate a page',
        score: 1,
        domain: 'browser',
        isActive: false,
      },
    ];

    const response = parseResponse<SearchToolsResponse>(await searchHandler({ query: 'navigate' }));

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

  it('respects auto_activate=false to disable auto-activation', async () => {
    const ctx = createCtx({ enabledDomains: new Set<string>() });
    registerSearchMetaTools(ctx);
    const searchHandler = ctx.registeredToolsForTest.get('search_tools')!.handler;

    // Return inactive browser-domain tool from search
    state.searchImpl = () => [
      {
        name: 'page_navigate',
        description: 'Navigate to a page',
        shortDescription: 'Navigate to a page',
        score: 1,
        domain: 'browser',
        isActive: false,
      },
    ];

    const response = parseResponse<SearchToolsResponse>(
      await searchHandler({ query: 'page', top_k: 5, auto_activate: false }),
    );

    // With auto_activate=false, nothing should be auto-activated
    expect(response.autoActivated).toBeFalsy();
    // Tool should still be inactive
    expect(response.results[0]?.isActive).toBe(false);
  });

  it('does not set autoActivated when all search results are already active', async () => {
    const ctx = createCtx();
    ctx.activatedToolNames.add('page_navigate');
    ctx.enabledDomains.add('browser');

    state.searchImpl = () => [
      {
        name: 'page_navigate',
        description: 'Navigate to a page',
        shortDescription: 'Navigate to a page',
        score: 1,
        domain: 'browser',
        isActive: true,
      },
    ];

    registerSearchMetaTools(ctx);
    const searchHandler = ctx.registeredToolsForTest.get('search_tools')!.handler;

    const response = parseResponse<SearchToolsResponse>(
      await searchHandler({ query: 'page', top_k: 5 }),
    );

    // Nothing was activated since it was already active
    expect(response.autoActivated).toBeFalsy();
  });

  it('sets autoActivated when domain is already enabled but tool is inactive', async () => {
    const ctx = createCtx();
    ctx.enabledDomains.add('browser');

    state.searchImpl = () => [
      {
        name: 'page_navigate',
        description: 'Navigate to a page',
        shortDescription: 'Navigate to a page',
        score: 1,
        domain: 'browser',
        isActive: false,
      },
    ];

    registerSearchMetaTools(ctx);
    const searchHandler = ctx.registeredToolsForTest.get('search_tools')!.handler;

    const response = parseResponse<SearchToolsResponse>(
      await searchHandler({ query: 'page', top_k: 5 }),
    );

    // Domain already enabled, but tool was activated individually
    expect(response.autoActivated).toBeTruthy();
  });

  it('invalidates the cached search engine when extension signature changes', async () => {
    const ctx = createCtx();
    registerSearchMetaTools(ctx);
    const searchHandler = ctx.registeredToolsForTest.get('search_tools')!.handler;

    parseResponse<SearchToolsResponse>(await searchHandler({ query: 'page', top_k: 5 }));
    // @ts-expect-error — auto-suppressed [TS2345]
    ctx.extensionToolsByName.set('custom_tool', {
      name: 'custom_tool',
      domain: 'workflow',
      tool: tool('custom_tool', 'Custom workflow tool'),
    });
    const second = parseResponse<SearchToolsResponse>(
      await searchHandler({ query: 'page', top_k: 5 }),
    );

    expect(state.constructors).toHaveLength(2);
    // @ts-expect-error — auto-suppressed [TS2532]
    expect(second.results[0].name).toBe('engine_2');
  });

  it('invalidates the cached search engine when workflow runtime count changes', async () => {
    const ctx = createCtx();
    registerSearchMetaTools(ctx);
    const searchHandler = ctx.registeredToolsForTest.get('search_tools')!.handler;

    parseResponse<SearchToolsResponse>(await searchHandler({ query: 'network', top_k: 5 }));
    // @ts-expect-error — auto-suppressed [TS2345]
    ctx.extensionWorkflowRuntimeById.set('wf-1', {});
    parseResponse<SearchToolsResponse>(await searchHandler({ query: 'network', top_k: 5 }));

    expect(state.constructors).toHaveLength(2);
  });

  it('normalizes namespaced tool names for describe_tool and activate/deactivate_tools', async () => {
    const extensionHandler = vi.fn();
    const registeredTool = { remove: vi.fn() };
    const ctx = createCtx({
      extensionToolsByName: new Map<string, any>([
        [
          'custom_tool',
          {
            name: 'custom_tool',
            domain: 'workflow',
            tool: tool('custom_tool', 'Custom workflow tool'),
            handler: extensionHandler,
          },
        ],
      ]),
      registerSingleTool: vi.fn(() => registeredTool),
    });
    registerSearchMetaTools(ctx);

    const describeHandler = ctx.registeredToolsForTest.get('describe_tool')!.handler;
    const activateHandler = ctx.registeredToolsForTest.get('activate_tools')!.handler;
    const deactivateHandler = ctx.registeredToolsForTest.get('deactivate_tools')!.handler;

    expect(
      parseResponse<CommonSuccessResponse>(
        await describeHandler({ name: 'mcp__jshook__page_navigate' }),
      ),
    ).toEqual({
      success: true,
      tool: {
        name: 'page_navigate',
        description: 'Navigate a page',
        inputSchema: { type: 'object', properties: {} },
      },
    });

    // The policy registers only while the host cache is cold. `describe_tool`
    // above already marked this process warm, so reset the idle clock to
    // exercise the registration branch; the warm path is covered separately.
    ctx.lastInboundAt = 0;
    expect(
      parseResponse<CommonSuccessResponse>(
        await activateHandler({
          names: ['mcp__jshook__network_get_requests', 'mcp__jshook__custom_tool'],
        }),
      ),
    ).toEqual({
      success: true,
      activated: ['network_get_requests', 'custom_tool'],
      alreadyActive: [],
      notFound: [],
      budgetExceeded: [],
      evicted: [],
      registered: ['network_get_requests', 'custom_tool'],
      warmed: [],
      mutatedToolList: true,
      cacheCold: true,
      mutationPolicy: 'idle-only',
      totalActive: 3,
      budget: {
        usedTokens:
          estimateToolTokens(tool('network_get_requests', 'Inspect network requests')) +
          estimateToolTokens(tool('custom_tool', 'Custom workflow tool')),
        maxTokens: MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
        activeTools: 2,
        maxTools: MCP_TOOL_MAX_ACTIVE_TOOLS,
      },
      hint: 'Tools activated. If they do not appear in your tool list, use call_tool({ name: "<tool>", args: {...} }) to invoke them.',
    });
    expect(ctx.activatedToolNames.has('network_get_requests')).toBe(true);
    expect(ctx.activatedToolNames.has('custom_tool')).toBe(true);

    expect(
      parseResponse<CommonSuccessResponse>(
        await deactivateHandler({
          names: ['mcp__jshook__custom_tool'],
        }),
      ),
    ).toEqual({
      success: true,
      deactivated: ['custom_tool'],
      notActivated: [],
      hint: 'Deactivated tools are no longer available. Search again to find alternatives.',
    });
  });

  it('route_tool does not auto-activate by default (autoActivate defaults to false)', async () => {
    const ctx = createCtx({
      selectedTools: [],
      registerSingleTool: vi.fn(() => ({ remove: vi.fn() })),
    });
    registerSearchMetaTools(ctx);
    const routeHandler = ctx.registeredToolsForTest.get('route_tool')!.handler;

    state.searchImpl = () => [
      {
        name: 'page_navigate',
        description: 'Navigate a page',
        shortDescription: 'Navigate a page',
        score: 1,
        domain: 'browser',
        isActive: false,
      },
    ];

    const response = parseResponse<RouteToolResponse>(
      await routeHandler({ task: 'inspect page state' }),
    );

    // autoActivate defaults to false — no auto-activation should occur
    expect(response.autoActivated).toBeFalsy();
  });

  it('route_tool prioritizes browser bootstrap and downranks maintenance noise when no active page exists', async () => {
    const ctx = createCtx({
      selectedTools: [],
      pageController: {
        getPage: vi.fn(async () => {
          throw new Error('no page');
        }),
      },
      consoleMonitor: {
        getNetworkStatus: vi.fn(() => ({ enabled: false })),
        getNetworkRequests: vi.fn(() => []),
      },
    });
    registerSearchMetaTools(ctx);
    const routeHandler = ctx.registeredToolsForTest.get('route_tool')!.handler;

    state.searchImpl = () => [
      {
        name: 'get_token_budget_stats',
        description: 'Inspect token budget state',
        shortDescription: 'Inspect token budget state',
        score: 50,
        domain: 'maintenance',
        isActive: false,
      },
      {
        name: 'network_get_requests',
        description: 'Inspect network requests',
        shortDescription: 'Inspect network requests',
        score: 20,
        domain: 'network',
        isActive: false,
      },
    ];

    const response = parseResponse<RouteToolResponse>(
      await routeHandler({
        task: 'capture network traffic for this page',
        context: { autoActivate: false },
      }),
    );

    // @ts-expect-error — auto-suppressed [TS2532]
    expect(response.recommendations[0].name).toBe('browser_launch');
    expect(response.recommendations.slice(0, 2).map((item) => item.name)).not.toContain(
      'get_token_budget_stats',
    );
    expect(response.nextActions[0]).toEqual({
      step: 1,
      action: 'activate',
      toolName: undefined,
      command:
        'activate_tools with names: ["browser_launch", "network_enable", "page_navigate", "network_get_requests"]',
      description: 'Activate 4 recommended tools',
    });
  });

  it('route_tool prioritizes network_enable when a page exists but monitoring is still off', async () => {
    const ctx = createCtx({
      selectedTools: [],
      pageController: {
        getPage: vi.fn(async () => ({})),
      },
      consoleMonitor: {
        getNetworkStatus: vi.fn(() => ({ enabled: false })),
        getNetworkRequests: vi.fn(() => []),
      },
    });
    registerSearchMetaTools(ctx);
    const routeHandler = ctx.registeredToolsForTest.get('route_tool')!.handler;

    state.searchImpl = () => [
      {
        name: 'network_get_requests',
        description: 'Inspect network requests',
        shortDescription: 'Inspect network requests',
        score: 10,
        domain: 'network',
        isActive: false,
      },
      {
        name: 'get_token_budget_stats',
        description: 'Inspect token budget state',
        shortDescription: 'Inspect token budget state',
        score: 9,
        domain: 'maintenance',
        isActive: false,
      },
    ];

    const response = parseResponse<RouteToolResponse>(
      await routeHandler({
        task: 'capture network traffic for this page',
        context: { autoActivate: false },
      }),
    );

    // @ts-expect-error — auto-suppressed [TS2532]
    expect(response.recommendations[0].name).toBe('network_enable');
  });

  it('route_tool prioritizes network_get_requests when requests are already available', async () => {
    const ctx = createCtx({
      selectedTools: [],
      pageController: {
        getPage: vi.fn(async () => ({})),
      },
      consoleMonitor: {
        getNetworkStatus: vi.fn(() => ({ enabled: true })),
        getNetworkRequests: vi.fn(() => [{ id: '1' }]),
      },
    });
    registerSearchMetaTools(ctx);
    const routeHandler = ctx.registeredToolsForTest.get('route_tool')!.handler;

    state.searchImpl = () => [
      {
        name: 'get_token_budget_stats',
        description: 'Inspect token budget state',
        shortDescription: 'Inspect token budget state',
        score: 20,
        domain: 'maintenance',
        isActive: false,
      },
      {
        name: 'page_navigate',
        description: 'Navigate a page',
        shortDescription: 'Navigate a page',
        score: 10,
        domain: 'browser',
        isActive: false,
      },
    ];

    const response = parseResponse<RouteToolResponse>(
      await routeHandler({
        task: 'capture network traffic for this page',
        context: { autoActivate: false },
      }),
    );

    // @ts-expect-error — auto-suppressed [TS2532]
    expect(response.recommendations[0].name).toBe('network_get_requests');
  });

  it('route_tool prioritizes stateless compute helpers for offline decode and protocol inference tasks', async () => {
    const ctx = createCtx({
      selectedTools: [],
    });
    registerSearchMetaTools(ctx);
    const routeHandler = ctx.registeredToolsForTest.get('route_tool')!.handler;

    state.searchImpl = () => [
      {
        name: 'page_evaluate',
        description: 'Evaluate JavaScript in the current page',
        shortDescription: 'Evaluate JavaScript in the current page',
        score: 30,
        domain: 'browser',
        isActive: false,
      },
      {
        name: 'binary_decode',
        description: 'Decode binary payloads into hex, utf8, or json output',
        shortDescription: 'Decode binary payloads into hex, utf8, or json output',
        score: 24,
        domain: 'encoding',
        isActive: false,
      },
      {
        name: 'proto_auto_detect',
        description: 'Auto-detect a protocol pattern from one or more hex payload samples',
        shortDescription: 'Auto-detect a protocol pattern from one or more hex payload samples',
        score: 23,
        domain: 'protocol-analysis',
        isActive: false,
      },
      {
        name: 'crypto_test_harness',
        description:
          'Run extracted crypto code in worker_threads + vm sandbox and return deterministic test results.',
        shortDescription:
          'Run extracted crypto code in worker_threads + vm sandbox and return deterministic test results.',
        score: 20,
        domain: 'transform',
        isActive: false,
      },
    ];

    const response = parseResponse<RouteToolResponse>(
      await routeHandler({
        task: '离线解码 payload 并推断协议字段，再做确定性 crypto harness 验证',
        context: { autoActivate: false },
      }),
    );

    expect(response.recommendations[0]?.name).toBe('binary_decode');
    expect(response.recommendations[1]?.name).toBe('proto_auto_detect');
    expect(response.recommendations[2]?.name).toBe('crypto_test_harness');
    expect(response.recommendations.map((item) => item.name)).not.toEqual(
      expect.arrayContaining(['browser_launch', 'browser_attach']),
    );
  });

  it('rejects invalid activate_tools and deactivate_tools payloads', async () => {
    const ctx = createCtx();
    registerSearchMetaTools(ctx);

    const activateHandler = ctx.registeredToolsForTest.get('activate_tools')!.handler;
    const deactivateHandler = ctx.registeredToolsForTest.get('deactivate_tools')!.handler;

    expect(
      parseResponse<CommonSuccessResponse>(await activateHandler({ names: 'not an array' })),
    ).toEqual({
      success: false,
      error: 'names must be an array',
    } as any);
    expect(
      parseResponse<CommonSuccessResponse>(
        await deactivateHandler({ names: ['browser_launch', ''] }),
      ),
    ).toEqual({
      success: false,
      error: 'invalid tool name: expected non-empty string',
    } as any);
  });

  it('activates built-in and extension tools and reports already active or missing names', async () => {
    const extensionHandler = vi.fn();
    const registeredTool = { remove: vi.fn() };
    const ctx = createCtx({
      activatedToolNames: new Set(['page_navigate']),
      extensionToolsByName: new Map<string, any>([
        [
          'custom_tool',
          {
            name: 'custom_tool',
            domain: 'workflow',
            tool: tool('custom_tool', 'Custom workflow tool'),
            handler: extensionHandler,
          },
        ],
      ]),
      registerSingleTool: vi.fn(() => registeredTool),
    });
    // @ts-expect-error — auto-suppressed [TS2339]
    ctx.server.sendToolListChanged.mockRejectedValueOnce(new Error('notify failed'));

    registerSearchMetaTools(ctx);
    const activateHandler = ctx.registeredToolsForTest.get('activate_tools')!.handler;
    const response = parseResponse<CommonSuccessResponse>(
      await activateHandler({
        names: ['page_navigate', 'network_get_requests', 'custom_tool', 'missing_tool'],
      }),
    );

    expect(response).toEqual({
      success: true,
      activated: ['network_get_requests', 'custom_tool'],
      alreadyActive: ['page_navigate'],
      notFound: ['missing_tool'],
      budgetExceeded: [],
      evicted: [],
      registered: ['network_get_requests', 'custom_tool'],
      warmed: [],
      mutatedToolList: true,
      cacheCold: true,
      mutationPolicy: 'idle-only',
      totalActive: 4,
      budget: {
        usedTokens:
          estimateToolTokens(tool('page_navigate', 'Navigate a page')) +
          estimateToolTokens(tool('network_get_requests', 'Inspect network requests')) +
          estimateToolTokens(tool('custom_tool', 'Custom workflow tool')),
        maxTokens: MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
        activeTools: 3,
        maxTools: MCP_TOOL_MAX_ACTIVE_TOOLS,
      },
      hint: 'Tools activated. If they do not appear in your tool list, use call_tool({ name: "<tool>", args: {...} }) to invoke them.',
    });
    expect(ctx.enabledDomains).toEqual(new Set(['browser', 'network', 'workflow']));
    expect(vi.mocked(createToolHandlerMap)).toHaveBeenCalledWith(
      ctx.handlerDeps,
      new Set(['network_get_requests']),
    );
    expect(ctx.router.addHandlers).toHaveBeenCalledWith({});
    expect(ctx.router.addHandlers).toHaveBeenCalledWith({ custom_tool: extensionHandler });
    expect(ctx.extensionToolsByName.get('custom_tool')!.registeredTool).toBe(registeredTool);
  });

  it('deactivates tools, tolerates removal failures, and clears extension state', async () => {
    const remove = vi.fn(() => {
      throw new Error('remove failed');
    });
    const ctx = createCtx({
      activatedToolNames: new Set(['custom_tool']),
      activatedRegisteredTools: new Map([['custom_tool', { remove }]]),
      extensionToolsByName: new Map<string, any>([
        [
          'custom_tool',
          {
            name: 'custom_tool',
            domain: 'workflow',
            tool: tool('custom_tool', 'Custom workflow tool'),
            registeredTool: { remove },
          },
        ],
      ]),
    });
    // @ts-expect-error — auto-suppressed [TS2339]
    ctx.server.sendToolListChanged.mockRejectedValueOnce(new Error('notify failed'));

    registerSearchMetaTools(ctx);
    const deactivateHandler = ctx.registeredToolsForTest.get('deactivate_tools')!.handler;
    const response = parseResponse<CommonSuccessResponse>(
      await deactivateHandler({ names: ['custom_tool', 'missing_tool'] }),
    );

    expect(response).toEqual({
      success: true,
      deactivated: ['custom_tool'],
      notActivated: ['missing_tool'],
      hint: 'Deactivated tools are no longer available. Search again to find alternatives.',
    });
    expect(remove).toHaveBeenCalled();
    expect(ctx.router.removeHandler).toHaveBeenCalledWith('custom_tool');
    expect(ctx.activatedToolNames.has('custom_tool')).toBe(false);
    expect(ctx.activatedRegisteredTools.has('custom_tool')).toBe(false);
    expect(ctx.extensionToolsByName.get('custom_tool')!.registeredTool).toBeUndefined();
  });

  it('validates activate_domain input and reports unknown domains', async () => {
    const ctx = createCtx();
    registerSearchMetaTools(ctx);

    const activateDomainHandler = ctx.registeredToolsForTest.get('activate_domain')!.handler;

    expect(parseResponse<CommonSuccessResponse>(await activateDomainHandler({}))).toEqual({
      success: false,
      error: 'domain must be a non-empty string',
    } as any);
    expect(
      parseResponse<CommonSuccessResponse>(await activateDomainHandler({ domain: 'missing' })),
    ).toEqual({
      success: false,
      error: 'Unknown domain "missing". Valid: browser, network, workflow',
    } as any);
  });

  it('activates a mixed builtin and extension domain and no-ops when already active', async () => {
    const extensionHandler = vi.fn();
    const registeredTool = { remove: vi.fn() };
    const ctx = createCtx({
      extensionToolsByName: new Map<string, any>([
        [
          'custom_tool',
          {
            name: 'custom_tool',
            domain: 'browser',
            tool: tool('custom_tool', 'Custom browser tool'),
            handler: extensionHandler,
          },
        ],
      ]),
      registerSingleTool: vi.fn(() => registeredTool),
    });
    // @ts-expect-error — auto-suppressed [TS2339]
    ctx.server.sendToolListChanged.mockRejectedValueOnce(new Error('notify failed'));

    registerSearchMetaTools(ctx);
    const activateDomainHandler = ctx.registeredToolsForTest.get('activate_domain')!.handler;

    const first = parseResponse<CommonSuccessResponse>(
      await activateDomainHandler({ domain: 'browser' }),
    );
    const second = parseResponse<CommonSuccessResponse>(
      await activateDomainHandler({ domain: 'browser' }),
    );

    expect(first).toEqual({
      success: true,
      status: 'full',
      activationRatio: 1,
      domain: 'browser',
      activated: 2,
      activatedTools: ['page_navigate', 'custom_tool'],
      registered: ['page_navigate', 'custom_tool'],
      warmed: [],
      mutatedToolList: true,
      cacheCold: true,
      mutationPolicy: 'idle-only',
      skipped: [],
      evicted: [],
      budget: {
        usedTokens:
          estimateToolTokens(tool('page_navigate', 'Navigate a page')) +
          estimateToolTokens(tool('custom_tool', 'Custom browser tool')),
        maxTokens: MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
        activeTools: 2,
        maxTools: MCP_TOOL_MAX_ACTIVE_TOOLS,
      },
      totalDomainTools: 3,
      ttlMinutes: 30,
    });
    expect(second).toEqual({
      success: true,
      status: 'full',
      activationRatio: 1,
      domain: 'browser',
      activated: 0,
      activatedTools: [],
      registered: [],
      warmed: [],
      mutatedToolList: false,
      // The first call above advanced the idle clock, so this request is warm.
      cacheCold: false,
      mutationPolicy: 'idle-only',
      skipped: [],
      evicted: [],
      budget: {
        usedTokens:
          estimateToolTokens(tool('page_navigate', 'Navigate a page')) +
          estimateToolTokens(tool('custom_tool', 'Custom browser tool')),
        maxTokens: MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
        activeTools: 2,
        maxTools: MCP_TOOL_MAX_ACTIVE_TOOLS,
      },
      totalDomainTools: 3,
      ttlMinutes: 30,
    });
    expect(ctx.enabledDomains.has('browser')).toBe(true);
    expect(vi.mocked(createToolHandlerMap)).toHaveBeenCalledWith(
      ctx.handlerDeps,
      new Set(['page_navigate']),
    );
    expect(ctx.router.addHandlers).toHaveBeenCalledWith({});
    expect(ctx.router.addHandlers).toHaveBeenCalledWith({ custom_tool: extensionHandler });
    expect(ctx.extensionToolsByName.get('custom_tool')!.registeredTool).toBe(registeredTool);
  });

  it('activates an extension-only domain without creating builtin handlers', async () => {
    const extensionHandler = vi.fn();
    const registeredTool = { remove: vi.fn() };
    const ctx = createCtx({
      extensionToolsByName: new Map<string, any>([
        [
          'custom_tool',
          {
            name: 'custom_tool',
            domain: 'custom',
            tool: tool('custom_tool', 'Custom extension tool'),
            handler: extensionHandler,
          },
        ],
      ]),
      registerSingleTool: vi.fn(() => registeredTool),
    });

    registerSearchMetaTools(ctx);
    const activateDomainHandler = ctx.registeredToolsForTest.get('activate_domain')!.handler;
    const response = parseResponse<CommonSuccessResponse>(
      await activateDomainHandler({ domain: 'custom' }),
    );

    expect(response).toEqual({
      success: true,
      status: 'full',
      activationRatio: 1,
      domain: 'custom',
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
        usedTokens: estimateToolTokens(tool('custom_tool', 'Custom extension tool')),
        maxTokens: MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
        activeTools: 1,
        maxTools: MCP_TOOL_MAX_ACTIVE_TOOLS,
      },
      totalDomainTools: 1,
      ttlMinutes: 30,
    });
    expect(vi.mocked(createToolHandlerMap)).not.toHaveBeenCalled();
    expect(ctx.router.addHandlers).toHaveBeenCalledWith({ custom_tool: extensionHandler });
  });

  it('activate_domain with ttlMinutes=0 passes no-expiry', async () => {
    const ctx = createCtx({
      registerSingleTool: vi.fn(() => ({ remove: vi.fn() })),
    });

    registerSearchMetaTools(ctx);
    const activateDomainHandler = ctx.registeredToolsForTest.get('activate_domain')!.handler;
    const response = parseResponse<CommonSuccessResponse>(
      await activateDomainHandler({ domain: 'browser', ttlMinutes: 0 }),
    );

    expect(response.ttlMinutes).toBe('no expiry');
    expect(response.activated).toBeGreaterThan(0);
  });

  it('does not register extensions_list or extensions_reload as search meta-tools', async () => {
    const ctx = createCtx();
    registerSearchMetaTools(ctx);

    // These tools are only in the maintenance domain now, not duplicated as search meta-tools
    expect(ctx.registeredToolsForTest.has('extensions_list')).toBe(false);
    expect(ctx.registeredToolsForTest.has('extensions_reload')).toBe(false);
  });

  it('wraps search_tools failures as error responses', async () => {
    const ctx = createCtx();
    state.searchImpl = () => {
      throw new Error('search exploded');
    };
    registerSearchMetaTools(ctx);
    const searchHandler = ctx.registeredToolsForTest.get('search_tools')!.handler;

    const response = await searchHandler({ query: 'page' });

    expect(response.isError).toBe(true);
    expect(response.content[0].text).toBe('Error: search exploded');
  });

  it('wraps activate_tools failures as error responses', async () => {
    const ctx = createCtx({
      registerSingleTool: vi.fn(() => {
        throw new Error('activate exploded');
      }),
    });
    registerSearchMetaTools(ctx);
    const activateHandler = ctx.registeredToolsForTest.get('activate_tools')!.handler;

    const response = await activateHandler({ names: ['network_get_requests'] });

    expect(response.isError).toBe(true);
    expect(response.content[0].text).toBe('Error: activate exploded');
  });

  it('wraps deactivate_tools failures as error responses', async () => {
    const ctx = createCtx({
      activatedToolNames: new Set(['custom_tool']),
      router: {
        addHandlers: vi.fn(),
        removeHandler: vi.fn(() => {
          throw new Error('deactivate exploded');
        }),
      },
    });
    registerSearchMetaTools(ctx);
    const deactivateHandler = ctx.registeredToolsForTest.get('deactivate_tools')!.handler;

    const response = await deactivateHandler({ names: ['custom_tool'] });

    expect(response.isError).toBe(true);
    expect(response.content[0].text).toBe('Error: deactivate exploded');
  });

  it('wraps activate_domain failures as error responses', async () => {
    const ctx = createCtx({
      registerSingleTool: vi.fn(() => {
        throw new Error('domain exploded');
      }),
    });
    registerSearchMetaTools(ctx);
    const activateDomainHandler = ctx.registeredToolsForTest.get('activate_domain')!.handler;

    const response = await activateDomainHandler({ domain: 'browser' });

    expect(response.isError).toBe(true);
    expect(response.content[0].text).toBe('Error: domain exploded');
  });

  it('propagates registerTool errors during meta-tool registration before later tools are added', () => {
    const ctx = createCtx({
      server: {
        registerTool: vi.fn(
          (
            name: string,
            options: any,
            handler: (args: Record<string, unknown>) => Promise<any>,
          ) => {
            if (name === 'search_tools') {
              throw new Error('schema build failed');
            }
            ctx.registeredToolsForTest.set(name, { options, handler });
          },
        ),
        sendToolListChanged: vi.fn(async () => undefined),
      },
    });

    expect(() => registerSearchMetaTools(ctx)).toThrow('schema build failed');
    expect(ctx.server.registerTool).toHaveBeenCalledTimes(1);
    expect(ctx.registeredToolsForTest.size).toBe(0);
    expect(ctx.metaToolsByName.size).toBe(0);
  });

  it('registers coverage_report and returns runtime coverage summary', async () => {
    const recordToolCall = vi.fn();
    const runtimeState = {
      recordToolCall,
      getCoverageSummary: vi.fn(() => ({
        called: {
          browser_attach: {
            count: 1,
            lastCalledAt: '2026-05-23T00:00:00.000Z',
            lastArgsKeys: ['browserURL'],
          },
        },
        calledCount: 1,
        uncataloguedCalls: [],
        uncataloguedCallCount: 0,
        totalKnownTools: 8,
        uncalled: ['page_navigate'],
        uncalledCount: 1,
      })),
    };
    const ctx = createCtx({
      getDomainInstance: vi.fn((key: string) =>
        key === 'serverRuntimeState' ? runtimeState : undefined,
      ),
      config: {
        search: structuredClone(DEFAULT_SEARCH_CONFIG),
        mcp: {
          toolActivationBudgetTokens: MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
          toolActivationMaxTools: MCP_TOOL_MAX_ACTIVE_TOOLS,
        },
      },
    });
    registerSearchMetaTools(ctx);

    const handler = ctx.registeredToolsForTest.get('coverage_report')!.handler;
    const response = parseResponse<CommonSuccessResponse>(await handler({}));

    expect(response).toEqual({
      success: true,
      called: {
        browser_attach: {
          count: 1,
          lastCalledAt: '2026-05-23T00:00:00.000Z',
          lastArgsKeys: ['browserURL'],
        },
      },
      calledCount: 1,
      uncataloguedCalls: [],
      uncataloguedCallCount: 0,
      totalKnownTools: 8,
      uncalled: ['page_navigate'],
      uncalledCount: 1,
      budget: {
        activeTools: 0,
        estimatedTokens: 0,
        budget: MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
        maxTools: MCP_TOOL_MAX_ACTIVE_TOOLS,
        headroom: MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
      },
      catalogDigest: '0'.repeat(64),
    });
    expect(recordToolCall).toHaveBeenCalledWith('coverage_report', {});
  });

  it('coverage_report reports the activation budget snapshot for activated tools', async () => {
    const ctx = createCtx({
      activatedToolNames: new Set(['page_navigate']),
      config: {
        search: structuredClone(DEFAULT_SEARCH_CONFIG),
        mcp: { toolActivationBudgetTokens: 1000, toolActivationMaxTools: 5 },
      },
    });
    registerSearchMetaTools(ctx);

    const handler = ctx.registeredToolsForTest.get('coverage_report')!.handler;
    const response = parseResponse<CommonSuccessResponse>(await handler({}));

    const pageTokens = estimateToolTokens(tool('page_navigate', 'Navigate a page'));
    expect(response.budget).toEqual({
      activeTools: 1,
      estimatedTokens: pageTokens,
      budget: 1000,
      maxTools: 5,
      headroom: 1000 - pageTokens,
    });
  });

  it('registerSearchMetaTools registers all 8 meta-tools regardless of profile', () => {
    const ctx = createCtx();
    registerSearchMetaTools(ctx);

    const expectedMetaTools = [
      'search_tools',
      'route_tool',
      'describe_tool',
      'activate_tools',
      'deactivate_tools',
      'activate_domain',
      'call_tool',
      'coverage_report',
    ];

    for (const name of expectedMetaTools) {
      expect(ctx.registeredToolsForTest.has(name)).toBe(true);
      expect(ctx.metaToolsByName.has(name)).toBe(true);
    }
  });

  it('denies a meta tool through the toolExecution rules without running its handler', async () => {
    const emitted: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const ctx = createCtx({
      config: {
        toolExecution: { allowTools: [], rules: [{ tool: 'activate_tools', action: 'deny' }] },
      },
      eventBus: {
        emit: (event: string, payload: unknown) => {
          emitted.push({ event, payload: payload as Record<string, unknown> });
          return Promise.resolve();
        },
      },
    });
    registerSearchMetaTools(ctx);
    const activateHandler = ctx.registeredToolsForTest.get('activate_tools')!.handler;

    const response = await activateHandler({ names: ['network_get_requests'] });

    expect(response.isError).toBe(true);
    const payload = JSON.parse(response.content[0].text) as Record<string, unknown>;
    expect(payload.success).toBe(false);
    expect(payload.deniedBy).toEqual({ tool: 'activate_tools', action: 'deny' });
    expect(payload.activeRules).toEqual(['tool=activate_tools action=deny']);
    // The denied call must not have reached the activation machinery.
    expect(ctx.activatedToolNames.size).toBe(0);
    expect(ctx.registerSingleTool).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      event: 'tool.gate.denied',
      payload: { toolName: 'activate_tools', source: 'rules' },
    });
  });

  it('applies the doom-loop breaker to repeated identical direct meta tool calls', async () => {
    const ctx = createCtx({ contextGuard: new ToolCallContextGuard(() => null) });
    registerSearchMetaTools(ctx);
    const searchHandler = ctx.registeredToolsForTest.get('search_tools')!.handler;

    for (let i = 0; i < 4; i++) {
      const passing = await searchHandler({ query: 'page' });
      expect(passing.isError).not.toBe(true);
    }
    const blocked = await searchHandler({ query: 'page' });
    expect(blocked.isError).toBe(true);
    const payload = JSON.parse(blocked.content[0].text) as Record<string, any>;
    expect(payload.success).toBe(false);
    expect(payload.doomLoop).toEqual({
      toolName: 'search_tools',
      consecutiveCount: 5,
      threshold: 5,
    });
    // Different arguments reset the streak instead of tripping.
    const varied = await searchHandler({ query: 'different' });
    expect(varied.isError).not.toBe(true);
  });

  it('gates call_tool-dispatched meta tools while keeping call_tool out of doom accounting', async () => {
    const ctx = createCtx({ contextGuard: new ToolCallContextGuard(() => null) });
    registerSearchMetaTools(ctx);
    const callToolHandler = ctx.registeredToolsForTest.get('call_tool')!.handler;

    for (let i = 0; i < 4; i++) {
      const passing = await callToolHandler({ name: 'coverage_report', args: {} });
      expect(passing.isError).not.toBe(true);
    }
    // Trips on the 5th identical invocation under the DISPATCHED name —
    // only possible because the call_tool wrapper skips its own doom record
    // (recording call_tool's key would reset the inner streak every call).
    const blocked = await callToolHandler({ name: 'coverage_report', args: {} });
    expect(blocked.isError).toBe(true);
    const payload = JSON.parse(blocked.content[0].text) as Record<string, any>;
    expect(payload.doomLoop.toolName).toBe('coverage_report');
    expect(payload.wasAutoActivated).toBe(false);
  });
});
