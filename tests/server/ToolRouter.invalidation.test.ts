import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  discoverDomainManifests: vi.fn(),
  loadSingleManifest: vi.fn(),
  logger: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('@server/registry/discovery', () => ({
  discoverDomainManifests: state.discoverDomainManifests,
  loadSingleManifest: state.loadSingleManifest,
}));

vi.mock('@server/registry/SearchCatalog', () => ({
  getLoadedSearchCatalog: () => null,
}));

vi.mock('@utils/logger', () => ({
  logger: state.logger,
}));

describe('ToolRouter cache invalidation on lazy ensureDomainLoaded', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('invalidates ToolRouter.intent workflow rules and intent cache after ensureDomainLoaded', async () => {
    state.discoverDomainManifests.mockResolvedValue([]);
    state.loadSingleManifest.mockResolvedValue({
      kind: 'domain-manifest',
      version: 1,
      domain: 'lazy-crypto',
      depKey: 'lazyCryptoDep',
      profiles: ['full'],
      workflowRule: {
        patterns: [/quantum-cipher/i],
        priority: 90,
        tools: ['lazy_quantum_crack'],
        hint: 'Use lazy_quantum_crack',
      },
      registrations: [
        {
          tool: {
            name: 'lazy_quantum_crack',
            description: 'Crack quantum cipher',
            inputSchema: { type: 'object', properties: { payload: { type: 'string' } } },
          },
          domain: 'lazy-crypto',
          bind: () => async () => ({ content: [] }),
        },
      ],
      ensure: () => ({}),
    });

    const registry = await import('@server/registry/index');
    const intent = await import('@server/ToolRouter.intent');
    await registry.initRegistry();

    // Populate both cachedWorkflowRules and intentCache with a miss.
    expect(intent.detectWorkflowIntent('analyze quantum-cipher token')).toBeNull();

    // Lazily loading the domain must invalidate both caches.
    await registry.ensureDomainLoaded('lazy-crypto');

    const match = intent.detectWorkflowIntent('analyze quantum-cipher token');
    expect(match).not.toBeNull();
    expect(match?.domain).toBe('lazy-crypto');
    expect(match?.tools).toEqual(['lazy_quantum_crack']);
  });

  it('invalidates ToolRouter.probe allToolsByNameCache after ensureDomainLoaded', async () => {
    state.discoverDomainManifests.mockResolvedValue([]);
    state.loadSingleManifest.mockResolvedValue({
      kind: 'domain-manifest',
      version: 1,
      domain: 'lazy-probe',
      depKey: 'lazyProbeDep',
      profiles: ['full'],
      registrations: [
        {
          tool: {
            name: 'lazy_probe_tool',
            description: 'Inspect lazy probe target',
            inputSchema: {
              type: 'object',
              properties: { targetId: { type: 'string' } },
              required: ['targetId'],
            },
          },
          domain: 'lazy-probe',
          bind: () => async () => ({ content: [] }),
        },
      ],
      ensure: () => ({}),
    });

    const registry = await import('@server/registry/index');
    const probe = await import('@server/ToolRouter.probe');
    await registry.initRegistry();

    const ctx = {
      extensionToolsByName: new Map(),
      metaToolsByName: new Map(),
    } as never;

    // Warm allToolsByNameCache before lazy domain load.
    expect(probe.getToolInputSchema('lazy_probe_tool', ctx)).toBeUndefined();
    expect(probe.getToolDescription('lazy_probe_tool', ctx)).toBe('No description available');

    await registry.ensureDomainLoaded('lazy-probe');

    expect(probe.getToolInputSchema('lazy_probe_tool', ctx)).toEqual({
      type: 'object',
      properties: { targetId: { type: 'string' } },
      required: ['targetId'],
    });
    expect(probe.getToolDescription('lazy_probe_tool', ctx)).toBe('Inspect lazy probe target');
  });
});
