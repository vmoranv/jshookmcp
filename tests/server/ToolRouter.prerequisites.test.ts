import { describe, expect, it, vi } from 'vitest';

/**
 * Regression test: the prerequisite memo must be dropped when the registry
 * reports an invalidation. Lazily activated domains are appended to the
 * manifests array after the first `getEffectivePrerequisites()` call, so an
 * un-invalidated cache served stale (missing) prerequisites for the rest of the
 * session.
 */
const state = vi.hoisted(() => {
  const listeners: Array<() => void> = [];
  const manifests: Array<Record<string, unknown>> = [];
  return {
    listeners,
    manifests,
    getLoadedManifests: vi.fn(() => manifests),
    onRegistryInvalidate: vi.fn((listener: () => void) => {
      listeners.push(listener);
    }),
  };
});

vi.mock('@server/registry/state', () => ({
  getLoadedManifests: state.getLoadedManifests,
  onRegistryInvalidate: state.onRegistryInvalidate,
}));

vi.mock('@server/MCPServer.context', () => ({ getTypedDomain: vi.fn() }));
import { collectUnsatisfiedPrerequisites } from '@server/workflows/WorkflowPreflight';
import { getEffectivePrerequisites } from '@server/ToolRouter.prerequisites';

function manifest(domain: string, toolName: string) {
  return {
    kind: 'domain-manifest',
    version: 1,
    domain,
    depKey: `${domain}Handlers`,
    profiles: ['workflow', 'full'],
    registrations: [],
    ensure: () => ({}),
    prerequisites: {
      [toolName]: [{ condition: 'Page must be navigated', fix: 'Call page_navigate first' }],
    },
  };
}

describe('getEffectivePrerequisites — registry invalidation', () => {
  it('picks up prerequisites from a manifest appended after the cache was built', () => {
    state.manifests.push(manifest('first-domain', 'first_tool'));

    expect(getEffectivePrerequisites().first_tool).toBeDefined();

    // A lazily activated domain appends to the manifests array.
    state.manifests.push(manifest('second-domain', 'second_tool'));

    // Still cached until the registry signals invalidation.
    expect(getEffectivePrerequisites().second_tool).toBeUndefined();

    // Registered at module load (clearMocks in the vitest config wipes the
    // call history, so assert on the captured listener list).
    expect(state.listeners.length).toBeGreaterThan(0);
    for (const listener of state.listeners) listener();

    expect(getEffectivePrerequisites().second_tool).toBeDefined();
    expect(getEffectivePrerequisites().first_tool).toBeDefined();
  });

  it('expands wildcard (*) prerequisites onto every registered tool in the manifest and merges tool-specific entries', () => {
    state.manifests.push({
      kind: 'domain-manifest',
      version: 1,
      domain: 'wildcard-domain',
      depKey: 'wildcardHandlers',
      profiles: ['full'],
      registrations: [
        { tool: { name: 'wc_tool_a' }, domain: 'wildcard-domain' },
        { tool: { name: 'wc_tool_b' }, domain: 'wildcard-domain' },
      ],
      ensure: () => ({}),
      prerequisites: {
        '*': [{ condition: 'Browser must be running', fix: 'Call browser_launch first' }],
        wc_tool_b: [
          { condition: 'Network monitoring must be enabled', fix: 'Call network_enable' },
        ],
      },
    });
    for (const listener of state.listeners) listener();

    const effective = getEffectivePrerequisites();
    expect(effective['*']).toBeUndefined();
    expect(effective.wc_tool_a).toHaveLength(1);
    expect(effective.wc_tool_a![0]!.condition).toBe('Browser must be running');
    expect(
      effective.wc_tool_a![0]!.check({
        hasActivePage: true,
        networkEnabled: false,
        capturedRequestCount: 0,
      }),
    ).toBe(true);
    expect(
      effective.wc_tool_a![0]!.check({
        hasActivePage: false,
        networkEnabled: false,
        capturedRequestCount: 0,
      }),
    ).toBe(false);

    expect(effective.wc_tool_b).toHaveLength(2);
    expect(effective.wc_tool_b!.map((e) => e.condition)).toEqual([
      'Browser must be running',
      'Network monitoring must be enabled',
    ]);
  });

  it('keeps unverifiable wildcard hints without creating a permanent preflight failure', () => {
    const external = { condition: 'Sample program must be installed', fix: 'See docs' };
    const page = { condition: 'Page must be navigated', fix: 'Open a page' };
    state.manifests.push({
      domain: 'sample',
      registrations: [{ tool: { name: 'sample_first' } }, { tool: { name: 'sample_second' } }],
      prerequisites: { '*': [external, page], sample_second: [external] },
    });
    for (const listener of state.listeners) listener();

    const entries = getEffectivePrerequisites().sample_first;
    expect(entries?.map((e) => e.condition)).toEqual([external.condition, page.condition]);
    const warnings = (toolName: string, hasActivePage: boolean) =>
      collectUnsatisfiedPrerequisites(
        { kind: 'tool', id: 'demo', toolName },
        { hasActivePage, networkEnabled: false, capturedRequestCount: 0 },
      ).map((w) => w.condition);
    expect(warnings('sample_first', true)).toEqual([]);
    expect(warnings('sample_first', false)).toEqual([page.condition]);
    // Explicit tool-specific requirements still fail closed when unknown.
    expect(warnings('sample_second', true)).toEqual([external.condition]);
  });

  it('does not claim a CDP attachment merely because a page exists', () => {
    state.manifests.push({
      domain: 'compound',
      registrations: [{ tool: { name: 'compound_tool' } }],
      prerequisites: {
        compound_tool: [
          { condition: 'Browser must be running with CDP attached', fix: 'Check connection' },
        ],
      },
    });
    for (const listener of state.listeners) listener();
    const warnings = collectUnsatisfiedPrerequisites(
      { kind: 'tool', id: 'demo', toolName: 'compound_tool' },
      { hasActivePage: true, networkEnabled: true, capturedRequestCount: 1 },
    );
    expect(warnings).toHaveLength(1);
  });

  it('rejects inherited rules from a shadowed registration even when the winner has no rules', () => {
    const registrations = [{ tool: { name: 'first_only' } }, { tool: { name: 'winner' } }];
    const page = { condition: 'Page must be navigated', fix: 'Open page' };
    const network = { condition: 'Network monitoring must be enabled', fix: 'Enable monitoring' };
    state.manifests.push(
      { domain: 'first', registrations, prerequisites: { winner: [page] } },
      { domain: 'later', registrations, prerequisites: { '*': [network], winner: [network] } },
    );
    for (const listener of state.listeners) listener();
    const entries = getEffectivePrerequisites();
    expect(entries.winner?.map((e) => e.condition)).toEqual([page.condition]);
    expect(entries.first_only).toBeUndefined();
  });
});
