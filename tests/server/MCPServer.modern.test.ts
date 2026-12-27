import { ToolExecutionRouter } from '@server/ToolExecutionRouter';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { MODERN_CACHE_HINTS, createModernMcpServer } from '@server/MCPServer.modern';
import { CACHE_HINT_DEFAULTS } from '@server/mcp2/cache-defaults';
import { initRegistry } from '@server/registry';

function createCoreStub(overrides: Record<string, unknown> = {}) {
  return {
    config: { mcp: { name: 'test', version: '1.0.0' } },
    selectedTools: [],
    extensionToolsByName: new Map(),
    extensionPluginsById: new Map(),
    extensionPluginRuntimeById: new Map(),
    extensionWorkflowsById: new Map(),
    extensionWorkflowRuntimeById: new Map(),
    metaToolsByName: new Map(),
    toolAutocompleteHandlers: new Map(),
    activatedToolNames: new Set(),
    activatedRegisteredTools: new Map(),
    warmedToolNames: new Set(),
    domainTtlEntries: new Map(),
    enabledDomains: new Set(),
    getDomainInstance: () => undefined,
    setDomainInstance: () => undefined,
    ...overrides,
  } as never;
}

function getRequestHandlers(
  modern: ReturnType<typeof createModernMcpServer>,
): Map<string, (req: unknown, ctx?: unknown) => Promise<unknown>> | undefined {
  const inner = modern.server as unknown as Record<string, unknown>;
  return inner['_requestHandlers'] as
    | Map<string, (req: unknown, ctx?: unknown) => Promise<unknown>>
    | undefined;
}

describe('createModernMcpServer', () => {
  beforeAll(async () => {
    await initRegistry('search');
  });

  it('declares the conservative cache hint for tools/list only', () => {
    // tools/list is the one surface that can change mid-session; everything
    // else keeps the SDK default, so only this key may be present.
    expect(MODERN_CACHE_HINTS).toEqual({ 'tools/list': CACHE_HINT_DEFAULTS });
    expect(CACHE_HINT_DEFAULTS).toEqual({ ttlMs: 0, cacheScope: 'private' });
  });

  it('creates isolated SDK servers while sharing the runtime facade', () => {
    const core = createCoreStub();

    const first = createModernMcpServer(core, { era: 'modern' });
    const second = createModernMcpServer(core, { era: 'modern' });

    expect(first).not.toBe(second);
    expect(first).not.toBe((core as { server?: unknown }).server);
  });

  it('ignores inherited properties when resolving autocomplete callbacks', async () => {
    const inherited = vi.fn(() => ['unexpected']);
    const handlers = Object.create({ inherited }) as Record<string, () => string[]>;
    const modern = createModernMcpServer(
      createCoreStub({
        toolAutocompleteHandlers: new Map([['sample_tool', handlers]]),
      }),
      { era: 'modern' },
    );
    const complete = getRequestHandlers(modern)?.get('completion/complete');
    const result = await complete?.({
      method: 'completion/complete',
      params: {
        ref: { type: 'ref/prompt', name: 'sample_tool' },
        argument: { name: 'inherited', value: '' },
      },
    });
    expect(inherited).not.toHaveBeenCalled();
    expect(result).toEqual({ completion: { values: [], total: 0, hasMore: false } });
  });

  it('installs completion/complete handler backing the advertised completions capability', async () => {
    const core = createCoreStub({
      toolAutocompleteHandlers: new Map([
        ['sample_tool', { target: (prefix: string) => [`${prefix}_one`, `${prefix}_two`] }],
      ]),
    });

    const modern = createModernMcpServer(core, { era: 'modern' });
    const completionHandler = getRequestHandlers(modern)?.get('completion/complete');

    expect(typeof completionHandler).toBe('function');

    const result = (await completionHandler!({
      method: 'completion/complete',
      params: {
        ref: { type: 'ref/prompt', name: 'sample_tool' },
        argument: { name: 'target', value: 'abc' },
      },
    })) as { completion: { values: string[]; total: number; hasMore: boolean } };

    expect(result.completion).toEqual({
      values: ['abc_one', 'abc_two'],
      total: 2,
      hasMore: false,
    });
  });

  it('registers core-activated tools on the modern server with fresh handles and isolates deactivate_tools from legacy handles', async () => {
    const legacyRemove = vi.fn();
    const router = new ToolExecutionRouter({
      ext_active_modern_tool: async () => ({ content: [] }),
    });
    const extTool = {
      name: 'ext_active_modern_tool',
      description: 'Active extension tool',
      inputSchema: { type: 'object' as const, properties: {} },
    };
    const core = createCoreStub({
      router,
      eventBus: { emit: vi.fn(async () => undefined) },
      activatedToolNames: new Set(['ext_active_modern_tool']),
      activatedRegisteredTools: new Map([['ext_active_modern_tool', { remove: legacyRemove }]]),
      extensionToolsByName: new Map([
        [
          'ext_active_modern_tool',
          {
            name: extTool.name,
            source: 'test',
            domain: 'custom',
            tool: extTool,
            handler: vi.fn(),
          },
        ],
      ]),
    });

    const modern = createModernMcpServer(core, { era: 'modern' });
    const requestHandlers = getRequestHandlers(modern);
    const listHandler = requestHandlers?.get('tools/list');
    const callHandler = requestHandlers?.get('tools/call');
    const sdkCtx = {
      mcpReq: {
        id: 1,
        signal: new AbortController().signal,
        requestState: () => undefined,
      },
    };

    expect(typeof listHandler).toBe('function');
    expect(typeof callHandler).toBe('function');

    const before = (await listHandler!({ method: 'tools/list', params: {} }, sdkCtx)) as {
      tools: Array<{ name: string }>;
    };
    expect(before.tools.some((t) => t.name === 'ext_active_modern_tool')).toBe(true);

    // Calling deactivate_tools on the modern server must remove ONLY the modern handle,
    // leaving the legacy core handle untouched.
    await callHandler!(
      {
        method: 'tools/call',
        params: { name: 'deactivate_tools', arguments: { names: ['ext_active_modern_tool'] } },
      },
      sdkCtx,
    );

    const after = (await listHandler!({ method: 'tools/list', params: {} }, sdkCtx)) as {
      tools: Array<{ name: string }>;
    };
    expect(after.tools.some((t) => t.name === 'ext_active_modern_tool')).toBe(false);
    expect(legacyRemove).not.toHaveBeenCalled();
    expect(router.has(extTool.name)).toBe(true);
    expect(
      (core as { activatedToolNames: Set<string> }).activatedToolNames.has(
        'ext_active_modern_tool',
      ),
    ).toBe(true);
  });

  it('isolates warmedToolNames per modern request without mutating shared core state', async () => {
    const sharedWarmed = new Set(['pre_warmed_tool']);
    let observedWarmed: Set<string> | undefined;
    const sharedTimers = new Map([['shared', { generation: 1 }]]);
    let sawCoreTimer: boolean | undefined;
    const router = new ToolExecutionRouter({ probe_warm_isolation: async () => ({ content: [] }) });
    const core = createCoreStub({
      warmedToolNames: sharedWarmed,
      router,
      domainTtlEntries: sharedTimers,
      selectedTools: [
        {
          name: 'probe_warm_isolation',
          description: 'Reads warmedToolNames through bound facade method',
          inputSchema: { type: 'object' as const, properties: {} },
        },
      ],
      async executeToolWithTracking(this: {
        warmedToolNames: Set<string>;
        domainTtlEntries: Map<string, unknown>;
        router: ToolExecutionRouter;
      }) {
        sawCoreTimer = this.domainTtlEntries.has('shared');
        this.router.addHandlers({ temporary: async () => ({ content: [] }) });
        observedWarmed = this.warmedToolNames;
        this.warmedToolNames.add('request_only_warmed');
        return { content: [{ type: 'text' as const, text: '{"ok":true}' }] };
      },
    });

    const modern = createModernMcpServer(core, { era: 'modern' });
    const callHandler = getRequestHandlers(modern)?.get('tools/call');

    await callHandler!(
      {
        method: 'tools/call',
        params: { name: 'probe_warm_isolation', arguments: {} },
      },
      {
        mcpReq: {
          id: 2,
          signal: new AbortController().signal,
          requestState: () => undefined,
        },
      },
    );

    expect(sawCoreTimer).toBe(false);
    expect(router.has('temporary')).toBe(false);
    expect(observedWarmed).toBeDefined();
    expect(observedWarmed).not.toBe(sharedWarmed);
    expect(observedWarmed!.has('pre_warmed_tool')).toBe(true);
    expect(observedWarmed!.has('request_only_warmed')).toBe(true);
    expect(sharedWarmed.has('request_only_warmed')).toBe(false);
  });

  it('attaches skills catalog to the modern server when resolved', async () => {
    const attach = vi.fn();
    const catalog = { attach, entries: [] };
    const core = createCoreStub({
      resolvedSkillsSource: { catalog, files: {} },
    });

    const modern = createModernMcpServer(core, { era: 'modern' });
    expect(attach).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenCalledWith(modern);

    // Also verifies async skillsSourcePromise fallback attaches once settled.
    const asyncAttach = vi.fn();
    const asyncCore = createCoreStub({
      skillsSourcePromise: Promise.resolve({
        catalog: { attach: asyncAttach, entries: [] },
        files: {},
      }),
    });
    const modernAsync = createModernMcpServer(asyncCore, { era: 'modern' });
    await Promise.resolve();
    await Promise.resolve();
    expect(asyncAttach).toHaveBeenCalledTimes(1);
    expect(asyncAttach).toHaveBeenCalledWith(modernAsync);
  });
});
