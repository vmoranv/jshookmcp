import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventBus, type ServerEventMap } from '@server/EventBus';
import { TEST_URLS } from '@tests/shared/test-urls';

const state = vi.hoisted(() => ({
  activateDomain: vi.fn(async (ctx: { enabledDomains: Set<string> }, args: { domain: string }) => {
    ctx.enabledDomains.add(args.domain);
    return {
      ok: true,
      status: 'full' as const,
      domain: args.domain,
      activationRatio: 1,
      activated: [],
      registered: [],
      warmed: [],
      mutatedToolList: false,
      cacheCold: true,
      mutationPolicy: 'idle-only' as const,
      skipped: [],
      evicted: [],
      budget: { usedTokens: 0, maxTokens: 1000, activeTools: 0, maxTools: 10 },
      totalDomainTools: 0,
      ttlMinutes: 30,
    };
  }),
}));

vi.mock('@server/ToolCatalog', () => ({
  getToolDomain: vi.fn((name: string) => {
    if (name.startsWith('page_')) return 'browser';
    if (name.startsWith('debug_')) return 'debugger';
    if (name.startsWith('memory_')) return 'memory';
    return null;
  }),
  getProfileDomains: vi.fn(() => ['browser']),
}));

vi.mock('@server/activation/DomainActivationService', () => ({
  activateDomain: state.activateDomain,
}));

describe('activation/ActivationController', () => {
  let eventBus: EventBus<ServerEventMap>;
  let mockCtx: { enabledDomains: Set<string>; baseTier: string };

  beforeEach(() => {
    vi.resetModules();
    eventBus = new EventBus<ServerEventMap>();
    mockCtx = {
      enabledDomains: new Set<string>(),
      baseTier: 'search',
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    state.activateDomain.mockClear();
  });

  it('subscribes to EventBus events on construction', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never);

    expect(eventBus.listenerCount('tool:called')).toBe(1);
    // Boost rules use prefix patterns, so they share one wildcard subscription
    // instead of one per raw pattern (which would be inert for prefixes).
    const wildcardCount = (): number =>
      (eventBus as unknown as { wildcardListeners: unknown[] }).wildcardListeners.length;
    expect(wildcardCount()).toBe(1);

    controller.dispose();
    expect(wildcardCount()).toBe(0);
  });

  it('evaluates a custom prefix boost rule', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const bus = new EventBus<any>();
    const controller = new ActivationController(bus, mockCtx as never, {
      cooldownMs: 0,
      boostRules: [
        {
          eventPattern: 'custom:',
          targetDomains: ['network'],
          threshold: 1,
          windowMs: 1000,
          priority: 50,
        },
      ],
    });

    await bus.emit('custom:signal', { timestamp: new Date().toISOString() });

    expect(state.activateDomain).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ domain: 'network' }),
      { cause: 'boost' },
    );

    controller.dispose();
  });

  it('tracks domain activity on tool:called events', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never);

    await eventBus.emit('tool:called', {
      toolName: 'page_navigate',
      domain: 'browser',
      timestamp: new Date().toISOString(),
      success: true,
    });

    expect(controller.getLastActivity('browser')).toBeGreaterThan(0);
    controller.dispose();
  });

  it('debounces domain boosts within cooldown period', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never, {
      cooldownMs: 30_000,
    });

    // First breakpoint should trigger boost attempt
    await eventBus.emit('debugger:breakpoint_hit', {
      scriptId: '1',
      lineNumber: 10,
      timestamp: new Date().toISOString(),
    });

    const firstBoostTime = controller.getLastBoostTime('debugger');
    expect(firstBoostTime).toBeGreaterThan(0);
    expect(state.activateDomain).toHaveBeenCalledTimes(1);

    // Second rapid breakpoint — boost time should NOT change (debounced)
    await eventBus.emit('debugger:breakpoint_hit', {
      scriptId: '2',
      lineNumber: 20,
      timestamp: new Date().toISOString(),
    });

    expect(controller.getLastBoostTime('debugger')).toBe(firstBoostTime);
    expect(state.activateDomain).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it('skips boost if domain is already enabled', async () => {
    mockCtx.enabledDomains.add('debugger');

    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never);

    await eventBus.emit('debugger:breakpoint_hit', {
      scriptId: '1',
      lineNumber: 10,
      timestamp: new Date().toISOString(),
    });

    // No boost time recorded because domain is already enabled
    expect(controller.getLastBoostTime('debugger')).toBeUndefined();
    expect(state.activateDomain).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('dispose cleans up all subscriptions', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never);

    expect(eventBus.listenerCount('tool:called')).toBe(1);
    controller.dispose();
    expect(eventBus.listenerCount('tool:called')).toBe(0);
  });

  it('records events in sliding window history', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never);

    await eventBus.emit('tool:called', {
      toolName: 'page_click',
      domain: 'browser',
      timestamp: new Date().toISOString(),
      success: true,
    });

    expect(controller.getEventHistory().length).toBe(1);
    expect(controller.getEventHistory()[0]!.event).toBe('tool:called');

    controller.dispose();
  });

  it('splices event history when exceeding max history length', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never);

    // Max history is 200, so we emit 205 events
    for (let i = 0; i < 205; i++) {
      await eventBus.emit('tool:called', {
        toolName: 'page_click',
        domain: 'browser',
        timestamp: new Date().toISOString(),
        success: true,
      });
    }

    // Should cap out at 200
    expect(controller.getEventHistory().length).toBe(200);
    controller.dispose();
  });

  it('stores only a lightweight toolName summary in event history payload', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never);

    await eventBus.emit('tool:called', {
      toolName: 'page_click',
      domain: 'browser',
      timestamp: new Date().toISOString(),
      success: true,
    });

    // Only the toolName is retained from the payload; full event payloads are
    // dropped so the bounded sliding window stays memory-light.
    expect(controller.getEventHistory()[0]!.payload).toEqual({ toolName: 'page_click' });
    controller.dispose();
  });

  it('returns early from attemptBoost if disposed', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never);

    controller.dispose(); // Mark as disposed

    // This will trigger an attemptBoost under the hood, but it should short-circuit
    await eventBus.emit('debugger:breakpoint_hit', {
      scriptId: '1',
      lineNumber: 10,
      timestamp: new Date().toISOString(),
    });

    expect(state.activateDomain).not.toHaveBeenCalled();
  });

  it('evaluates compound conditions every 5 tool calls', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    // Insert a custom rule so we can observe the boost attempt
    const controller = new ActivationController(eventBus, mockCtx as never, {
      boostRules: [],
    });

    const evaluateSpy = vi.spyOn(controller as any, 'evaluateCompoundConditions');

    // Emit 4 - NO evaluation
    for (let i = 0; i < 4; i++) {
      await eventBus.emit('tool:called', {
        toolName: `tool_${i}`,
        domain: null,
        timestamp: new Date().toISOString(),
        success: true,
      });
    }
    expect(evaluateSpy).toHaveBeenCalledTimes(0);

    // Emit 5th - triggers evaluation!
    await eventBus.emit('tool:called', {
      toolName: `tool_4`,
      domain: null,
      timestamp: new Date().toISOString(),
      success: true,
    });
    expect(evaluateSpy).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it('predictive domains attempt a boost', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never);

    // Manually force the predictiveBooster to return a prediction
    const booster = controller.getPredictiveBooster();
    vi.spyOn(booster, 'predictNextDomains').mockReturnValue(['debugger']);

    // Emitting tool:called will now loop through the predicted domains
    await eventBus.emit('tool:called', {
      toolName: 'debug_continue',
      domain: 'debugger',
      timestamp: new Date().toISOString(),
      success: true,
    });

    // Check if handleActivateDomain was called for 'debugger' as predicted
    expect(state.activateDomain).toHaveBeenCalled();

    // Trigger missing branch 155 via unknown tool
    await eventBus.emit('tool:called', {
      toolName: 'very_unknown_tool',
      domain: null,
      timestamp: new Date().toISOString(),
      success: true,
    });

    // Trigger missing branch 268 via empty payload toolName
    await eventBus.emit('tool:called', {
      toolName: undefined as any,
      domain: null,
      timestamp: new Date().toISOString(),
      success: true,
    });

    controller.dispose();
  });

  it('exposes internal sub-components via getters', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never);

    expect(controller.getPredictiveBooster()).toBeDefined();
    expect(controller.getAutoPruner()).toBeDefined();

    controller.dispose();
  });

  it('evaluates boost rules on browser:navigated and memory:scan_completed event', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never, {
      boostRules: [
        {
          eventPattern: 'browser:navigated',
          threshold: 1,
          windowMs: 1000,
          targetDomains: ['browser'],
          priority: 5,
        },
        {
          eventPattern: 'memory:scan_completed',
          threshold: 1,
          windowMs: 1000,
          targetDomains: ['memory'],
          priority: 5,
        },
      ],
    });

    await eventBus.emit('browser:navigated', {
      url: TEST_URLS.root,
      timestamp: new Date().toISOString(),
    });

    expect(state.activateDomain).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ domain: 'browser' }),
      { cause: 'boost' },
    );

    await eventBus.emit('memory:scan_completed', {
      scanType: 'full',
      resultCount: 0,
      timestamp: new Date().toISOString(),
    });

    expect(state.activateDomain).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ domain: 'memory' }),
      { cause: 'boost' },
    );

    controller.dispose();
  });

  it('auto-prune callback is a safe no-op for a domain with no TTL entry', async () => {
    // The prune callback delegates to deactivateDomainOnExpiry, which bails out
    // on an empty TTL map. That is the common case — only domains activated via
    // handleActivateDomain get a TTL entry — so it must not throw. The callback's
    // real effect is asserted in ActivationController.autoprune.test.ts.
    const ctxWithTtlMap = { ...mockCtx, domainTtlEntries: new Map() };
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, ctxWithTtlMap as never);

    const pruner = controller.getAutoPruner();
    expect(() => (pruner as any).onPrune('debugger')).not.toThrow();

    controller.dispose();
  });

  it('does not write boost evaluation messages to stdout', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never);

    await eventBus.emit('browser:navigated', {
      url: TEST_URLS.root,
      timestamp: new Date().toISOString(),
    });

    expect(logSpy).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('evaluates compound conditions and attempts boost', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const controller = new ActivationController(eventBus, mockCtx as never);

    // Force the compound engine to return a domain
    vi.spyOn((controller as any).compoundEngine, 'evaluate').mockReturnValue(['network']);

    // Emit 5 events to trigger condition evaluation
    for (let i = 0; i < 5; i++) {
      await eventBus.emit('tool:called', {
        toolName: `tool_${i}`,
        domain: null,
        timestamp: new Date().toISOString(),
        success: true,
      });
    }

    // Verify attemptBoost was called (which then calls handleActivateDomain).
    // The third argument attributes the resulting tool-surface mutation.
    expect(state.activateDomain).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ domain: 'network' }),
      { cause: 'boost' },
    );

    controller.dispose();
  });
});

// The two `getPlatformFilteredTools` tests that used to live here asserted the
// behaviour of a prefix table (`pe_`, `anticheat_`, `speedhack_`,
// `hw_breakpoint_`, `inject_`) against fixtures that were invented for the test
// (`pe_headers`, `inject_patch`). Four of those five prefixes matched zero real
// tools, and the function had no production caller — real platform filtering
// happens per-domain at registration (`WIN32_ONLY_TOOLS` in the `memory`,
// `process` and `syscall-hook` manifests). The function is gone; the table went
// with it.
describe('activation/ActivationController branch coverage', () => {
  it('covers remaining branch edges manually', async () => {
    const { ActivationController } = await import('@server/activation/ActivationController');
    const { EventBus: EventBusLocal } = await import('@server/EventBus');
    const bus = new EventBusLocal<any>();

    // Create a fresh mock context
    const testCtx = {
      sessionId: 'test-coverage',
      activeDomains: new Set<string>(),
      enabledDomains: new Set<string>(),
      clientState: {},
    } as any;

    const controller = new ActivationController(bus, testCtx, {
      boostRules: [
        {
          eventPattern: 'browser:navigated',
          threshold: 1,
          windowMs: 5000,
          targetDomains: ['browser'],
          priority: 1,
        },
      ],
      cooldownMs: 0,
    });

    // hit branch 155: predictNextDomains callback
    const booster = controller.getPredictiveBooster();
    vi.spyOn(booster, 'predictNextDomains').mockImplementation((_tool, getDomain) => {
      getDomain('unknown_tool_without_domain'); // hits `?? null` line 155
      return ['browser'];
    });
    await bus.emit('tool:called', { toolName: 'any', domain: null, timestamp: '', success: true });

    // hit branch 268: evaluateCompoundConditions executing map logic for toolName undefined
    for (let i = 0; i < 5; i++) {
      await bus.emit('tool:called', {
        toolName: undefined as any,
        domain: null,
        timestamp: '',
        success: true,
      });
    }

    // hit branch 216-229: event history matching boost rule threshold
    await bus.emit('browser:navigated', { success: true });

    controller.dispose();
  });
});
