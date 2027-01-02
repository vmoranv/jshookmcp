import { describe, expect, it, vi, beforeEach, type Mock } from 'vitest';
import { createPageMock, parseJson } from '@tests/server/domains/shared/mock-factories';
import * as testUrls from '@tests/shared/test-urls';
import type {
  BrowserAttachResponse,
  BrowserCloseResponse,
  BrowserLaunchResponse,
  BrowserListTabsResponse,
  BrowserSelectTabResponse,
  BrowserStatusResponse,
} from '@tests/shared/common-test-types';
import { readFile, writeFile } from 'node:fs/promises';

vi.mock('@utils/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('fs/promises', () => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock('@src/config/env-bootstrap', () => ({
  bootstrapRuntimeEnv: () => ({
    projectRoot: '/fake/project',
    envPath: '/fake/project/.env',
    loaded: false,
  }),
}));

import { BrowserControlHandlers } from '@server/domains/browser/handlers/browser-control';
import { ElicitationBridge } from '@server/ElicitationBridge';
import type { McpServer } from '@modelcontextprotocol/server';
import { BrowserSessionCoordinator } from '@server/runtime/BrowserSessionCoordinator';

interface CollectorMock {
  connect: Mock<(args: any) => Promise<void>>;
  launch: Mock<(args: any) => Promise<any>>;
  close: Mock<() => Promise<void>>;
  createPage: Mock<() => Promise<unknown>>;
  listPages: Mock<() => Promise<Array<{ index: number; url: string; title: string }>>>;
  listResolvedPages: Mock<() => Promise<Array<{ index: number; url: string; title: string }>>>;
  selectPage: Mock<(index: number) => Promise<void>>;
  getStatus: Mock<() => Promise<{ connected: boolean; pages?: number }>>;
  getChromePid: Mock<() => number | null>;
  getAttachedTargetInfo: Mock<() => { targetId: string } | null>;
  getSelectedPageHandle: Mock<() => { index: number; page: object } | null>;
}

interface ConsoleMonitorMock {
  disable: Mock<() => Promise<void>>;
  enable: Mock<() => Promise<void>>;
  markContextChanged: Mock<() => void>;
}

interface TabRegistryMock {
  reconcilePages: Mock<() => any[]>;
  setCurrentByIndex: Mock<(index: number) => { pageId: string; aliases: string[] }>;
  getTabByIndex: Mock<(index: number) => { pageId: string; aliases: string[] }>;
  getTabById: Mock<(pageId: string) => { pageId: string; index: number; aliases: string[] } | null>;
  listTabs: Mock<() => unknown[]>;
  getContextMeta: Mock<() => { pageId: string; tabIndex: number }>;
}

function createMocks() {
  const onBrowserAttachStateChanged = vi.fn();
  const collector: CollectorMock = {
    connect: vi.fn(async () => {}),
    launch: vi.fn(async () => ({
      action: 'launched',
      launchOptions: {
        headless: true,
        args: [],
        v8NativeSyntaxEnabled: false,
      },
    })),
    close: vi.fn(async () => {}),
    createPage: vi.fn(async () => ({})),
    listPages: vi.fn(async () => []),
    listResolvedPages: vi.fn(async () => []),
    selectPage: vi.fn(async () => {}),
    getStatus: vi.fn(async () => ({ connected: true })),
    getChromePid: vi.fn(() => 4321),
    getAttachedTargetInfo: vi.fn(() => null),
    getSelectedPageHandle: vi.fn(() => null),
  };

  const consoleMonitor: ConsoleMonitorMock = {
    disable: vi.fn(async () => {}),
    enable: vi.fn(async () => {}),
    markContextChanged: vi.fn(() => {}),
  };

  const tabRegistry: TabRegistryMock = {
    reconcilePages: vi.fn(() => []),
    setCurrentByIndex: vi.fn((index: number) => ({
      pageId: `page-${index}`,
      aliases: [],
    })),
    getTabByIndex: vi.fn((index: number) => ({
      pageId: `page-${index}`,
      aliases: [`alias-${index}`],
    })),
    getTabById: vi.fn(() => null),
    listTabs: vi.fn(() => []),
    getContextMeta: vi.fn(() => ({ pageId: 'page-0', tabIndex: 0 })),
  };

  const deps = {
    collector: collector as any,
    pageController: createPageMock() as any,
    consoleMonitor: consoleMonitor as any,
    getActiveDriver: () => 'chrome' as const,
    getCamoufoxManager: () => null,
    getCamoufoxPage: async () => null,
    getTabRegistry: () => tabRegistry as any,
    clearAttachedTargetContext: vi.fn(
      async (): Promise<{ detached: boolean; targetId: string | null; type: string | null }> => ({
        detached: false,
        targetId: null,
        type: null,
      }),
    ),
    elicitationBridge: undefined,
    onBrowserAttachStateChanged,
  };

  return { collector, consoleMonitor, tabRegistry, deps, onBrowserAttachStateChanged };
}

// ─── handleBrowserLaunch ───

describe('BrowserControlHandlers – handleBrowserLaunch', () => {
  let handlers: BrowserControlHandlers;
  let collector: CollectorMock;
  let onBrowserAttachStateChanged: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    const m = createMocks();
    collector = m.collector;
    onBrowserAttachStateChanged = m.onBrowserAttachStateChanged;
    handlers = new BrowserControlHandlers(m.deps);
  });

  it('launches chrome in default mode and returns status', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.root, title: 'Example' },
    ]);
    collector.getStatus.mockResolvedValueOnce({ connected: true, pages: 1 });
    const body = parseJson<BrowserLaunchResponse>(await handlers.handleBrowserLaunch({}));
    expect(collector.launch).toHaveBeenCalledWith({
      args: [],
      enableV8NativesSyntax: undefined,
      headless: undefined,
    });
    expect(body.success).toBe(true);
    expect(body.driver).toBe('chrome');
    expect(body.status.connected).toBe(true);
    expect(onBrowserAttachStateChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedIndex: 0,
        selectedUrl: testUrls.TEST_URLS.root,
        selectedTitle: 'Example',
        browserPid: 4321,
        rendererPid: null,
      }),
    );
  });

  it('connects chrome when mode=connect with browserURL', async () => {
    collector.getStatus.mockResolvedValueOnce({ connected: true });
    const body = parseJson<BrowserLaunchResponse>(
      await handlers.handleBrowserLaunch({
        mode: 'connect',
        browserURL: 'http://127.0.0.1:9222',
      }),
    );
    expect(collector.connect).toHaveBeenCalledWith({
      browserURL: 'http://127.0.0.1:9222',
      wsEndpoint: undefined,
      autoConnect: undefined,
      userDataDir: undefined,
      channel: undefined,
    });
    expect(body.success).toBe(true);
    expect(body.mode).toBe('connect');
    expect(body.endpoint).toBe('http://127.0.0.1:9222');
  });

  it('releases a newly claimed lease when connect setup fails', async () => {
    const m = createMocks();
    const coordinator = new BrowserSessionCoordinator(() => m.collector as any);
    const sessionHandlers = new BrowserControlHandlers({
      ...m.deps,
      sessionCoordinator: coordinator,
    });
    m.collector.listPages.mockRejectedValueOnce(new Error('tab discovery failed'));

    let body: any;
    await coordinator.runExclusive('session-connect-failure', async () => {
      body = parseJson(
        await sessionHandlers.handleBrowserLaunch({
          mode: 'connect',
          browserURL: 'http://127.0.0.1:9222',
        }),
      );
    });

    expect(body.success).toBe(false);
    expect(body.error).toBe('tab discovery failed');
    expect(coordinator.getBrowserLease('session-connect-failure').totalOwners).toBe(0);
  });

  it('requires browser_attach when a new session joins an owned connection', async () => {
    const m = createMocks();
    const coordinator = new BrowserSessionCoordinator(() => m.collector as any);
    coordinator.claimBrowserLease('session-a');
    const sessionHandlers = new BrowserControlHandlers({
      ...m.deps,
      sessionCoordinator: coordinator,
    });

    let body: any;
    await coordinator.runExclusive('session-b', async () => {
      body = parseJson(
        await sessionHandlers.handleBrowserLaunch({
          mode: 'connect',
          browserURL: 'http://127.0.0.1:9222',
        }),
      );
    });

    expect(body.success).toBe(false);
    expect(body.error).toContain('Use browser_attach instead');
    expect(m.collector.connect).not.toHaveBeenCalled();
  });

  it('connects chrome when mode=connect with wsEndpoint', async () => {
    collector.getStatus.mockResolvedValueOnce({ connected: true });
    const body = parseJson<BrowserLaunchResponse>(
      await handlers.handleBrowserLaunch({
        mode: 'connect',
        wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/abc',
      }),
    );
    expect(collector.connect).toHaveBeenCalledWith({
      browserURL: undefined,
      wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/abc',
      autoConnect: undefined,
      userDataDir: undefined,
      channel: undefined,
    });
    expect(body.success).toBe(true);
  });

  it('connects chrome with a valid autoConnect channel and approval hint', async () => {
    collector.getStatus.mockResolvedValueOnce({ connected: true });

    const body = parseJson<BrowserLaunchResponse>(
      await handlers.handleBrowserLaunch({
        mode: 'connect',
        channel: 'beta',
      }),
    );

    expect(collector.connect).toHaveBeenCalledWith({
      browserURL: undefined,
      wsEndpoint: undefined,
      autoConnect: undefined,
      userDataDir: undefined,
      channel: 'beta',
    });
    expect(body.success).toBe(true);
    expect(body.mode).toBe('connect');
    expect(body.endpoint).toBe('autoConnect:beta');
    // @ts-expect-error
    expect(body.autoConnect).toBe(true);
    // @ts-expect-error
    expect(body.manualApprovalMayBeRequired).toBe(true);
    // @ts-expect-error
    expect(body.approvalHint).toContain('Chrome 144+');
  });

  it('returns error when chrome connect mode has no endpoint', async () => {
    const body = parseJson<BrowserLaunchResponse>(
      await handlers.handleBrowserLaunch({ mode: 'connect' }),
    );
    expect(body.success).toBe(false);
    expect(body.error).toContain(
      'browserURL, wsEndpoint, autoConnect, userDataDir, or channel is required',
    );
  });

  it('rejects chrome connect mode with an invalid channel', async () => {
    const response = await handlers.handleBrowserLaunch({
      mode: 'connect',
      channel: 'nightly',
    });
    const body = parseJson<BrowserLaunchResponse>(response);
    expect(body.success).toBe(false);
    expect(body.error).toContain('Invalid channel "nightly"');
  });

  it('rejects invalid browser driver without launching or connecting', async () => {
    const body = parseJson<BrowserLaunchResponse>(
      await handlers.handleBrowserLaunch({ driver: 'firefox' }),
    );

    expect(body.success).toBe(false);
    expect(body.error).toContain('Invalid driver "firefox"');
    expect(collector.launch).not.toHaveBeenCalled();
    expect(collector.connect).not.toHaveBeenCalled();
  });

  it('rejects invalid browser mode without launching or connecting', async () => {
    const body = parseJson<BrowserLaunchResponse>(
      await handlers.handleBrowserLaunch({ mode: 'attach' }),
    );

    expect(body.success).toBe(false);
    expect(body.error).toContain('Invalid mode "attach"');
    expect(collector.launch).not.toHaveBeenCalled();
    expect(collector.connect).not.toHaveBeenCalled();
  });

  it('launches camoufox in default launch mode', async () => {
    const body = parseJson<BrowserLaunchResponse>(
      await handlers.handleBrowserLaunch({ driver: 'camoufox' }),
    );
    expect(body.success).toBe(true);
    expect(body.driver).toBe('camoufox');
    expect(body.mode).toBe('launch');
  });

  it('connects camoufox when mode=connect with wsEndpoint', async () => {
    const body = parseJson<BrowserLaunchResponse>(
      await handlers.handleBrowserLaunch({
        driver: 'camoufox',
        mode: 'connect',
        wsEndpoint: 'ws://localhost:1234',
      }),
    );
    expect(body.success).toBe(true);
    expect(body.driver).toBe('camoufox');
    expect(body.mode).toBe('connect');
    expect(body.wsEndpoint).toBe('ws://localhost:1234');
  });

  it('returns error when camoufox connect mode has no wsEndpoint', async () => {
    const body = parseJson<BrowserLaunchResponse>(
      await handlers.handleBrowserLaunch({
        driver: 'camoufox',
        mode: 'connect',
      }),
    );
    expect(body.success).toBe(false);
    expect(body.error).toContain('wsEndpoint is required');
  });

  it('passes headless boolean true to collector.launch', async () => {
    collector.getStatus.mockResolvedValueOnce({ connected: true });
    await handlers.handleBrowserLaunch({ headless: true });
    expect(collector.launch).toHaveBeenCalledWith({
      args: [],
      enableV8NativesSyntax: undefined,
      headless: true,
    });
  });

  it('passes headless boolean false to collector.launch', async () => {
    collector.getStatus.mockResolvedValueOnce({ connected: true });
    await handlers.handleBrowserLaunch({ headless: false });
    expect(collector.launch).toHaveBeenCalledWith({
      args: [],
      enableV8NativesSyntax: undefined,
      headless: false,
    });
  });

  it('parses headless string "true" correctly', async () => {
    collector.getStatus.mockResolvedValueOnce({ connected: true });
    await handlers.handleBrowserLaunch({ headless: 'true' });
    expect(collector.launch).toHaveBeenCalledWith({
      args: [],
      enableV8NativesSyntax: undefined,
      headless: true,
    });
  });

  it('parses headless string "false" correctly', async () => {
    collector.getStatus.mockResolvedValueOnce({ connected: true });
    await handlers.handleBrowserLaunch({ headless: 'false' });
    expect(collector.launch).toHaveBeenCalledWith({
      args: [],
      enableV8NativesSyntax: undefined,
      headless: false,
    });
  });

  it('parses headless string "yes"/"no" correctly', async () => {
    collector.getStatus.mockResolvedValueOnce({ connected: true });
    await handlers.handleBrowserLaunch({ headless: 'yes' });
    expect(collector.launch).toHaveBeenCalledWith({
      args: [],
      enableV8NativesSyntax: undefined,
      headless: true,
    });
  });

  it('parses headless number 1 as true', async () => {
    collector.getStatus.mockResolvedValueOnce({ connected: true });
    await handlers.handleBrowserLaunch({ headless: 1 });
    expect(collector.launch).toHaveBeenCalledWith({
      args: [],
      enableV8NativesSyntax: undefined,
      headless: true,
    });
  });

  it('parses headless number 0 as false', async () => {
    collector.getStatus.mockResolvedValueOnce({ connected: true });
    await handlers.handleBrowserLaunch({ headless: 0 });
    expect(collector.launch).toHaveBeenCalledWith({
      args: [],
      enableV8NativesSyntax: undefined,
      headless: false,
    });
  });

  it('treats unrecognized headless values as undefined', async () => {
    collector.getStatus.mockResolvedValueOnce({ connected: true });
    await handlers.handleBrowserLaunch({ headless: 'maybe' });
    expect(collector.launch).toHaveBeenCalledWith({
      args: [],
      enableV8NativesSyntax: undefined,
      headless: undefined,
    });
  });

  it('returns failure response for non-linux-display errors from init', async () => {
    collector.launch.mockRejectedValueOnce(new Error('some other error'));
    const response = await handlers.handleBrowserLaunch({});
    const body = parseJson<BrowserLaunchResponse>(response);
    expect(body.success).toBe(false);
    expect(body.error).toBe('some other error');
  });

  it('falls back to headless mode on Linux display errors and persists .env', async () => {
    const prevFallback = process.env.JSHOOK_FORCE_LINUX_FALLBACK;
    const prevHeadless = process.env.PUPPETEER_HEADLESS;
    process.env.JSHOOK_FORCE_LINUX_FALLBACK = 'true';

    try {
      collector.launch
        .mockRejectedValueOnce(new Error('Missing X server or $DISPLAY'))
        .mockResolvedValueOnce({
          action: 'launched',
          launchOptions: {
            headless: true,
            args: [],
            v8NativeSyntaxEnabled: false,
          },
        });
      collector.getStatus.mockResolvedValueOnce({ connected: true, pages: 1 });
      vi.mocked(readFile).mockResolvedValueOnce('APP_NAME=jshook\nPUPPETEER_HEADLESS=false\n');
      vi.mocked(writeFile).mockResolvedValueOnce(undefined);

      const body = parseJson<BrowserLaunchResponse>(
        await handlers.handleBrowserLaunch({
          headless: false,
        }),
      );

      expect(collector.launch).toHaveBeenNthCalledWith(1, {
        args: [],
        enableV8NativesSyntax: undefined,
        headless: false,
      });
      expect(collector.launch).toHaveBeenNthCalledWith(2, {
        args: [],
        enableV8NativesSyntax: undefined,
        headless: true,
      });
      expect(writeFile).toHaveBeenCalledWith(
        expect.stringContaining('project'),
        expect.stringContaining('PUPPETEER_HEADLESS=true'),
        'utf-8',
      );
      expect(body.success).toBe(true);
      // @ts-expect-error
      expect(body.fallback?.applied).toBe(true);
      // @ts-expect-error
      expect(body.fallback?.newEnv).toBe('PUPPETEER_HEADLESS=true');
    } finally {
      if (prevFallback === undefined) {
        delete process.env.JSHOOK_FORCE_LINUX_FALLBACK;
      } else {
        process.env.JSHOOK_FORCE_LINUX_FALLBACK = prevFallback;
      }
      if (prevHeadless === undefined) {
        delete process.env.PUPPETEER_HEADLESS;
      } else {
        process.env.PUPPETEER_HEADLESS = prevHeadless;
      }
    }
  });

  it('repeats fallback when headless arg and PUPPETEER_HEADLESS are both unset', async () => {
    const prevFallback = process.env.JSHOOK_FORCE_LINUX_FALLBACK;
    const prevHeadless = process.env.PUPPETEER_HEADLESS;
    process.env.JSHOOK_FORCE_LINUX_FALLBACK = 'true';
    delete process.env.PUPPETEER_HEADLESS;

    try {
      collector.launch
        .mockRejectedValueOnce(new Error('Missing X server or $DISPLAY'))
        .mockResolvedValueOnce({
          action: 'launched',
          launchOptions: {
            headless: true,
            args: [],
            v8NativeSyntaxEnabled: false,
          },
        })
        .mockRejectedValueOnce(new Error('Missing X server or $DISPLAY'))
        .mockResolvedValueOnce({
          action: 'launched',
          launchOptions: {
            headless: true,
            args: [],
            v8NativeSyntaxEnabled: false,
          },
        });
      collector.getStatus.mockResolvedValue({ connected: true, pages: 1 });
      vi.mocked(readFile).mockResolvedValue('APP_NAME=jshook\n');
      vi.mocked(writeFile).mockResolvedValue(undefined);

      const firstBody = parseJson<BrowserLaunchResponse>(await handlers.handleBrowserLaunch({}));
      const secondBody = parseJson<BrowserLaunchResponse>(await handlers.handleBrowserLaunch({}));

      expect(collector.launch).toHaveBeenNthCalledWith(1, {
        args: [],
        enableV8NativesSyntax: undefined,
        headless: undefined,
      });
      expect(collector.launch).toHaveBeenNthCalledWith(2, {
        args: [],
        enableV8NativesSyntax: undefined,
        headless: true,
      });
      expect(collector.launch).toHaveBeenNthCalledWith(3, {
        args: [],
        enableV8NativesSyntax: undefined,
        headless: undefined,
      });
      expect(collector.launch).toHaveBeenNthCalledWith(4, {
        args: [],
        enableV8NativesSyntax: undefined,
        headless: true,
      });
      expect(firstBody.success).toBe(true);
      // @ts-expect-error
      expect(firstBody.fallback?.applied).toBe(true);
      expect(secondBody.success).toBe(true);
      // @ts-expect-error
      expect(secondBody.fallback?.applied).toBe(true);
      expect(process.env.PUPPETEER_HEADLESS).toBeUndefined();
      expect(writeFile).toHaveBeenCalledTimes(2);
    } finally {
      if (prevFallback === undefined) {
        delete process.env.JSHOOK_FORCE_LINUX_FALLBACK;
      } else {
        process.env.JSHOOK_FORCE_LINUX_FALLBACK = prevFallback;
      }
      if (prevHeadless === undefined) {
        delete process.env.PUPPETEER_HEADLESS;
      } else {
        process.env.PUPPETEER_HEADLESS = prevHeadless;
      }
    }
  });
});

// ─── handleBrowserClose ───

describe('BrowserControlHandlers – handleBrowserClose', () => {
  let handlers: BrowserControlHandlers;
  let collector: CollectorMock;

  beforeEach(() => {
    vi.clearAllMocks();
    const m = createMocks();
    collector = m.collector;
    handlers = new BrowserControlHandlers(m.deps);
  });

  it('closes the browser and returns success', async () => {
    const body = parseJson<BrowserCloseResponse>(await handlers.handleBrowserClose({}));
    expect(collector.close).toHaveBeenCalledOnce();
    expect(body.success).toBe(true);
    expect(body.message).toContain('closed');
  });
});

// ─── handleBrowserStatus ───

describe('BrowserControlHandlers – handleBrowserStatus', () => {
  let handlers: BrowserControlHandlers;
  let collector: CollectorMock;

  beforeEach(() => {
    vi.clearAllMocks();
    const m = createMocks();
    collector = m.collector;
    handlers = new BrowserControlHandlers(m.deps);
  });

  it('returns the collector status with driver field', async () => {
    collector.getStatus.mockResolvedValueOnce({ connected: true, pages: 2 });
    const body = parseJson<BrowserStatusResponse>(await handlers.handleBrowserStatus({}));
    expect(body.driver).toBe('chrome');
    expect(body.connected).toBe(true);
    expect(body.pages).toBe(2);
  });

  it('exposes aggregate scheduler health without per-session queue contents', async () => {
    const m = createMocks();
    const getQueueStats = vi.fn(() => ({
      policy: 'drr-aging',
      pending: 7,
      admissionLimit: 247,
      oldestPendingWaitMs: 1250,
    }));
    (m.deps as typeof m.deps & { sessionCoordinator: unknown }).sessionCoordinator = {
      getQueueStats,
    };
    const statusHandlers = new BrowserControlHandlers(m.deps as any);

    const body = parseJson<{ scheduler: Record<string, unknown> }>(
      await statusHandlers.handleBrowserStatus({}),
    );

    expect(body.scheduler).toEqual({
      policy: 'drr-aging',
      pending: 7,
      admissionLimit: 247,
      oldestPendingWaitMs: 1250,
    });
    expect(getQueueStats).toHaveBeenCalledOnce();
  });

  it('exposes fleet topology and aggregate lease health', async () => {
    const m = createMocks();
    const getStats = vi.fn(() => ({
      localWorkerId: 'worker-a',
      topologyVersion: 3,
      workers: 64,
      acceptingWorkers: 63,
      locallyOwnedRoutes: 127,
      leaseStore: { activeLeases: 128, rejectedLeases: 2 },
    }));
    (m.deps as typeof m.deps & { fleetRouter: unknown }).fleetRouter = { getStats };
    const statusHandlers = new BrowserControlHandlers(m.deps as any);

    const body = parseJson<{ fleet: Record<string, unknown> }>(
      await statusHandlers.handleBrowserStatus({}),
    );

    expect(body.fleet).toEqual({
      localWorkerId: 'worker-a',
      topologyVersion: 3,
      workers: 64,
      acceptingWorkers: 63,
      locallyOwnedRoutes: 127,
      leaseStore: { activeLeases: 128, rejectedLeases: 2 },
    });
    expect(getStats).toHaveBeenCalledOnce();
  });
});

// ─── handleBrowserListTabs ───

describe('BrowserControlHandlers – handleBrowserListTabs', () => {
  let handlers: BrowserControlHandlers;
  let collector: CollectorMock;

  beforeEach(() => {
    vi.clearAllMocks();
    const m = createMocks();
    collector = m.collector;
    handlers = new BrowserControlHandlers(m.deps);
  });

  it('lists pages enriched with tab registry info', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.a, title: 'A' },
      { index: 1, url: testUrls.TEST_URLS.b, title: 'B' },
    ]);

    const body = parseJson<BrowserListTabsResponse>(await handlers.handleBrowserListTabs({}));

    expect(body.success).toBe(true);
    expect(body.count).toBe(2);
    expect(body.pages).toHaveLength(2);
    // @ts-expect-error — auto-suppressed [TS2532]
    expect(body.pages[0].pageId).toBe('page-0');
    // @ts-expect-error — auto-suppressed [TS2532]
    expect(body.pages[1].aliases).toEqual(['alias-1']);
    expect(body.currentPageId).toBe('page-0');
  });

  it('connects first when browserURL is provided', async () => {
    collector.listPages.mockResolvedValueOnce([]);
    await handlers.handleBrowserListTabs({
      browserURL: 'http://127.0.0.1:9222',
    });
    expect(collector.connect).toHaveBeenCalledWith({
      browserURL: 'http://127.0.0.1:9222',
      wsEndpoint: undefined,
      autoConnect: undefined,
      userDataDir: undefined,
      channel: undefined,
    });
  });

  it('returns error payload when listPages throws', async () => {
    collector.listPages.mockRejectedValueOnce(new Error('no browser'));
    const body = parseJson<BrowserListTabsResponse>(await handlers.handleBrowserListTabs({}));
    expect(body.success).toBe(false);
    expect(body.error).toBe('no browser');
    expect(body.hint).toBeDefined();
  });
});

// ─── handleBrowserSelectTab ───

describe('BrowserControlHandlers – handleBrowserSelectTab', () => {
  let handlers: BrowserControlHandlers;
  let collector: CollectorMock;
  let consoleMonitor: ConsoleMonitorMock;
  let tabRegistry: TabRegistryMock;

  beforeEach(() => {
    vi.clearAllMocks();
    const m = createMocks();
    collector = m.collector;
    consoleMonitor = m.consoleMonitor;
    tabRegistry = m.tabRegistry;
    handlers = new BrowserControlHandlers(m.deps);
  });

  it('selects a tab by index', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.a, title: 'A' },
      { index: 1, url: testUrls.TEST_URLS.b, title: 'B' },
    ]);

    const body = parseJson<BrowserSelectTabResponse>(
      await handlers.handleBrowserSelectTab({ index: 1 }),
    );

    expect(collector.selectPage).toHaveBeenCalledWith(1);
    expect(tabRegistry.setCurrentByIndex).toHaveBeenCalledWith(1);
    expect(body.success).toBe(true);
    expect(body.selectedIndex).toBe(1);
    expect(body.url).toBe(testUrls.TEST_URLS.b);
    expect(body.title).toBe('B');
    expect(body.contextSwitched).toBe(true);
    expect(body.monitoringBindingDeferred).toBe(true);
    expect(body.networkMonitoringEnabled).toBe(false);
    expect(body.consoleMonitoringEnabled).toBe(false);
    expect(consoleMonitor.markContextChanged).toHaveBeenCalledOnce();
  });

  it('selects a tab by stable pageId', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.a, title: 'A' },
      { index: 1, url: testUrls.TEST_URLS.b, title: 'B' },
    ]);
    tabRegistry.getTabById.mockReturnValueOnce({
      pageId: 'page-1',
      index: 1,
      aliases: [],
    });

    const body = parseJson<BrowserSelectTabResponse>(
      await handlers.handleBrowserSelectTab({ pageId: 'page-1' }),
    );

    expect(tabRegistry.getTabById).toHaveBeenCalledWith('page-1');
    expect(collector.selectPage).toHaveBeenCalledWith(1);
    expect(tabRegistry.setCurrentByIndex).toHaveBeenCalledWith(1);
    expect(body.success).toBe(true);
    expect(body.selectedIndex).toBe(1);
    expect(body.url).toBe(testUrls.TEST_URLS.b);
  });

  it('fails with available pages for an unknown pageId', async () => {
    tabRegistry.listTabs.mockReturnValueOnce([{ pageId: 'page-0', index: 0 }]);

    const body = parseJson<BrowserSelectTabResponse>(
      await handlers.handleBrowserSelectTab({ pageId: 'page-404' }),
    );

    expect(body.success).toBe(false);
    expect(body.error).toContain('page-404');
    expect(collector.selectPage).not.toHaveBeenCalled();
  });

  it('selects a tab by index without enabling monitoring when no stable page handle exists', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.a, title: 'A' },
    ]);
    tabRegistry.setCurrentByIndex.mockReturnValueOnce({
      pageId: undefined as unknown as string,
      aliases: [],
    });

    const body = parseJson<BrowserSelectTabResponse>(
      await handlers.handleBrowserSelectTab({ index: 0 }),
    );

    expect(body.success).toBe(true);
    expect(body.selectedIndex).toBe(0);
    // @ts-expect-error
    expect(body.selectedPageId).toBe(null);
    expect(body.contextSwitched).toBe(true);
    expect(body.monitoringBindingDeferred).toBe(false);
    expect(body.networkMonitoringEnabled).toBe(false);
    expect(body.consoleMonitoringEnabled).toBe(false);
  });

  it('selects a tab by urlPattern', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: `${testUrls.TEST_URLS.a}/page`, title: 'A' },
      { index: 1, url: `${testUrls.TEST_URLS.b}/target`, title: 'B' },
    ]);

    const body = parseJson<BrowserSelectTabResponse>(
      await handlers.handleBrowserSelectTab({ urlPattern: 'target' }),
    );

    expect(collector.selectPage).toHaveBeenCalledWith(1);
    expect(body.success).toBe(true);
    expect(body.selectedIndex).toBe(1);
    expect(body.contextSwitched).toBe(true);
  });

  it('selects a tab by titlePattern', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.a, title: 'First' },
      { index: 1, url: testUrls.TEST_URLS.b, title: 'Second Tab' },
    ]);

    const body = parseJson<BrowserSelectTabResponse>(
      await handlers.handleBrowserSelectTab({ titlePattern: 'Second' }),
    );

    expect(body.success).toBe(true);
    expect(body.selectedIndex).toBe(1);
    expect(body.contextSwitched).toBe(true);
  });

  it('returns error when no matching tab found', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.a, title: 'A' },
    ]);

    const body = parseJson<BrowserSelectTabResponse>(
      await handlers.handleBrowserSelectTab({ urlPattern: 'notfound' }),
    );

    expect(body.success).toBe(false);
    expect(body.error).toBe('No matching tab found');
    expect(body.availablePages).toBeDefined();
  });

  it('returns error payload when selectPage throws', async () => {
    collector.selectPage.mockRejectedValueOnce(new Error('select failed'));

    const body = parseJson<BrowserSelectTabResponse>(
      await handlers.handleBrowserSelectTab({ index: 0 }),
    );

    expect(body.success).toBe(false);
    expect(body.error).toBe('select failed');
  });

  it('continues when marking the monitoring context stale fails', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.a, title: 'A' },
    ]);
    consoleMonitor.markContextChanged.mockImplementationOnce(() => {
      throw new Error('mark stale failed');
    });

    const body = parseJson<BrowserSelectTabResponse>(
      await handlers.handleBrowserSelectTab({ index: 0 }),
    );

    expect(body.success).toBe(true);
    expect(body.networkMonitoringEnabled).toBe(false);
    expect(body.consoleMonitoringEnabled).toBe(false);
  });
});

// ─── handleBrowserAttach ───

describe('BrowserControlHandlers – handleBrowserAttach', () => {
  let handlers: BrowserControlHandlers;
  let collector: CollectorMock;
  let consoleMonitor: ConsoleMonitorMock;
  let tabRegistry: TabRegistryMock;
  let onBrowserAttachStateChanged: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    const m = createMocks();
    collector = m.collector;
    consoleMonitor = m.consoleMonitor;
    tabRegistry = m.tabRegistry;
    onBrowserAttachStateChanged = m.onBrowserAttachStateChanged;
    handlers = new BrowserControlHandlers(m.deps);
  });

  it('returns error when no endpoint provided', async () => {
    const body = parseJson<BrowserAttachResponse>(await handlers.handleBrowserAttach({}));
    expect(body.success).toBe(false);
    expect(body.error).toContain(
      'browserURL, wsEndpoint, autoConnect, userDataDir, or channel is required',
    );
  });

  it('attaches to browser and selects the default page 0', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.root, title: 'Example' },
    ]);
    collector.getStatus.mockResolvedValueOnce({ connected: true });

    const body = parseJson<BrowserAttachResponse>(
      await handlers.handleBrowserAttach({ browserURL: 'http://127.0.0.1:9222' }),
    );

    expect(collector.connect).toHaveBeenCalledWith({
      browserURL: 'http://127.0.0.1:9222',
      wsEndpoint: undefined,
      autoConnect: undefined,
      userDataDir: undefined,
      channel: undefined,
    });
    expect(collector.selectPage).toHaveBeenCalledWith(0);
    expect(body.success).toBe(true);
    expect(body.selectedIndex).toBe(0);
    expect(body.totalPages).toBe(1);
    expect(body.takeoverReady).toBe(true);
    expect(body.contextSwitched).toBe(true);
    expect(body.monitoringBindingDeferred).toBe(true);
    // @ts-expect-error
    expect(body.capabilities).toEqual({
      pageControllerReady: true,
      v8InspectorReady: true,
      memoryRendererPidReady: true,
    });
    // @ts-expect-error
    expect(body.networkMonitoringEnabled).toBe(false);
    // @ts-expect-error
    expect(body.consoleMonitoringEnabled).toBe(false);
    expect(consoleMonitor.markContextChanged).toHaveBeenCalledOnce();
    expect(onBrowserAttachStateChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: 'http://127.0.0.1:9222',
        selectedIndex: 0,
        selectedUrl: testUrls.TEST_URLS.root,
        selectedTitle: 'Example',
        browserPid: 4321,
      }),
    );
  });

  it('prefers a non-blank tab when pageIndex is omitted', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: 'about:blank', title: '' },
      { index: 1, url: testUrls.TEST_URLS.root, title: 'Example' },
    ]);
    collector.getStatus.mockResolvedValueOnce({ connected: true });

    const body = parseJson<BrowserAttachResponse>(
      await handlers.handleBrowserAttach({ browserURL: 'http://127.0.0.1:9222' }),
    );

    expect(collector.selectPage).toHaveBeenCalledWith(1);
    expect(body.success).toBe(true);
    expect(body.selectedIndex).toBe(1);
    expect(body.currentUrl).toBe(testUrls.TEST_URLS.root);
  });

  it('attaches and selects the requested pageIndex', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.a, title: 'A' },
      { index: 1, url: testUrls.TEST_URLS.b, title: 'B' },
    ]);
    collector.getStatus.mockResolvedValueOnce({ connected: true });

    const body = parseJson<BrowserAttachResponse>(
      await handlers.handleBrowserAttach({
        wsEndpoint: 'ws://localhost:1234',
        pageIndex: 1,
      }),
    );

    expect(collector.selectPage).toHaveBeenCalledWith(1);
    expect(body.selectedIndex).toBe(1);
    expect(body.currentUrl).toBe(testUrls.TEST_URLS.b);
  });

  it('falls back to page 0 when pageIndex is out of range', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.a, title: 'A' },
    ]);
    collector.getStatus.mockResolvedValueOnce({ connected: true });

    const body = parseJson<BrowserAttachResponse>(
      await handlers.handleBrowserAttach({
        browserURL: 'http://127.0.0.1:9222',
        pageIndex: 99,
      }),
    );

    expect(collector.selectPage).toHaveBeenCalledWith(0);
    expect(body.selectedIndex).toBe(0);
  });

  it('prefers a non-blank page when the requested index is out of range', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: 'about:blank', title: '' },
      { index: 1, url: testUrls.TEST_URLS.root, title: 'Example' },
    ]);
    collector.getStatus.mockResolvedValueOnce({ connected: true });

    const body = parseJson<BrowserAttachResponse>(
      await handlers.handleBrowserAttach({
        browserURL: 'http://127.0.0.1:9222',
        pageIndex: 99,
      }),
    );

    expect(collector.selectPage).toHaveBeenCalledWith(1);
    expect(body.selectedIndex).toBe(1);
    expect(body.currentUrl).toBe(testUrls.TEST_URLS.root);
  });

  it('parses string pageIndex correctly', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.a, title: 'A' },
      { index: 1, url: testUrls.TEST_URLS.b, title: 'B' },
    ]);
    collector.getStatus.mockResolvedValueOnce({ connected: true });

    const body = parseJson<BrowserAttachResponse>(
      await handlers.handleBrowserAttach({
        browserURL: 'http://127.0.0.1:9222',
        pageIndex: '1',
      }),
    );

    expect(collector.selectPage).toHaveBeenCalledWith(1);
    expect(body.selectedIndex).toBe(1);
  });

  it('returns error payload when connect throws', async () => {
    collector.connect.mockRejectedValueOnce(new Error('connection refused'));

    const body = parseJson<BrowserAttachResponse>(
      await handlers.handleBrowserAttach({
        browserURL: 'http://127.0.0.1:9222',
      }),
    );

    expect(body.success).toBe(false);
    expect(body.error).toBe('connection refused');
  });

  it('releases a newly claimed attach lease when tab setup fails', async () => {
    const m = createMocks();
    const coordinator = new BrowserSessionCoordinator(() => m.collector as any);
    const sessionHandlers = new BrowserControlHandlers({
      ...m.deps,
      sessionCoordinator: coordinator,
    });
    m.deps.clearAttachedTargetContext.mockRejectedValueOnce(new Error('target cleanup failed'));

    let body: any;
    await coordinator.runExclusive('session-attach-failure', async () => {
      body = parseJson(
        await sessionHandlers.handleBrowserAttach({ browserURL: 'http://127.0.0.1:9222' }),
      );
    });

    expect(body.success).toBe(false);
    expect(body.error).toBe('target cleanup failed');
    expect(coordinator.getBrowserLease('session-attach-failure').totalOwners).toBe(0);
  });

  it('attaches without takeover when the selected tab does not expose a stable page handle', async () => {
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.root, title: 'Example' },
    ]);
    collector.getStatus.mockResolvedValueOnce({ connected: true });
    tabRegistry.setCurrentByIndex.mockReturnValueOnce({
      pageId: undefined as unknown as string,
      aliases: [],
    });

    const body = parseJson<BrowserAttachResponse>(
      await handlers.handleBrowserAttach({
        browserURL: 'http://127.0.0.1:9222',
      }),
    );

    expect(body.success).toBe(true);
    expect(body.selectedIndex).toBe(0);
    // @ts-expect-error
    expect(body.selectedPageId).toBe(null);
    expect(body.takeoverReady).toBe(false);
    expect(body.contextSwitched).toBe(true);
    expect(body.monitoringBindingDeferred).toBe(false);
    // @ts-expect-error
    expect(body.capabilities).toEqual({
      pageControllerReady: false,
      v8InspectorReady: false,
      memoryRendererPidReady: true,
    });
    // @ts-expect-error
    expect(body.networkMonitoringEnabled).toBe(false);
    // @ts-expect-error
    expect(body.consoleMonitoringEnabled).toBe(false);
    // @ts-expect-error
    expect(body.note).toContain('does not currently expose a stable Puppeteer Page handle');
  });

  it('handles empty pages list gracefully', async () => {
    collector.listPages.mockResolvedValueOnce([]);
    collector.getStatus.mockResolvedValueOnce({ connected: true });

    const body = parseJson<BrowserAttachResponse>(
      await handlers.handleBrowserAttach({
        browserURL: 'http://127.0.0.1:9222',
      }),
    );

    expect(body.success).toBe(true);
    expect(body.totalPages).toBe(0);
    expect(body.selectedIndex).toBe(0);
    expect(body.contextSwitched).toBe(false);
    expect(body.monitoringBindingDeferred).toBe(false);
  });

  it('isolates tabs and browser_close across ten concurrent HTTP sessions', async () => {
    const m = createMocks();
    const coordinator = new BrowserSessionCoordinator(() => m.collector as any);
    const pages = [{ index: 0, url: testUrls.TEST_URLS.root, title: 'Existing' }];
    const pageHandles: object[] = [{}];
    let selectedIndex = 0;

    m.collector.listPages.mockImplementation(async () => pages.map((page) => ({ ...page })));
    m.collector.selectPage.mockImplementation(async (index) => {
      selectedIndex = index;
    });
    m.collector.createPage.mockImplementation(async () => {
      const page = {};
      pageHandles.push(page);
      pages.push({ index: pages.length, url: 'about:blank', title: '' });
      return page;
    });
    m.collector.getSelectedPageHandle.mockImplementation(() => ({
      index: selectedIndex,
      page: pageHandles[selectedIndex]!,
    }));

    const sessionHandlers = new BrowserControlHandlers({
      ...m.deps,
      sessionCoordinator: coordinator,
      getTabRegistry: () => coordinator.getTabRegistry(coordinator.getCurrentSessionId()),
    });

    const sessionIds = Array.from({ length: 10 }, (_, index) => `session-${index}`);
    const attaches = await Promise.all(
      sessionIds.map(
        async (sessionId) =>
          await coordinator.runExclusive(sessionId, async () =>
            parseJson<any>(await sessionHandlers.handleBrowserAttach({ channel: 'stable' })),
          ),
      ),
    );

    expect(attaches[0].sessionIsolation).toBe('existing-tab');
    expect(attaches.slice(1).every((body) => body.sessionIsolation === 'dedicated-tab')).toBe(true);
    expect(attaches.map((body) => body.selectedIndex)).toEqual(
      Array.from({ length: 10 }, (_, index) => index),
    );
    expect(new Set(attaches.map((body) => body.selectedPageId)).size).toBe(10);
    expect(m.collector.connect).toHaveBeenCalledTimes(10);
    expect(m.collector.createPage).toHaveBeenCalledTimes(9);
    expect(coordinator.getBrowserLease('session-9').totalOwners).toBe(10);

    const closes = await Promise.all(
      sessionIds.map(
        async (sessionId) =>
          await coordinator.runExclusive(sessionId, async () =>
            parseJson<any>(await sessionHandlers.handleBrowserClose({})),
          ),
      ),
    );

    // Order-invariant assertion: exactly one close tears down the browser and
    // the other nine release their lease without closing. Asserting on the
    // array prefix/suffix (which close happened "last") is a completion-order
    // flake under loaded CI runners — Promise.all's array position does not
    // track lease-release order deterministically.
    expect(closes.filter((body) => body.browserClosed === true)).toHaveLength(1);
    expect(closes.filter((body) => body.browserClosed === false)).toHaveLength(9);
    expect(m.collector.close).toHaveBeenCalledOnce();
    expect(m.consoleMonitor.disable).toHaveBeenCalledTimes(10);
  });
});

describe('BrowserControlHandlers – target context clearing', () => {
  let handlers: BrowserControlHandlers;
  let deps: ReturnType<typeof createMocks>['deps'];

  beforeEach(() => {
    vi.clearAllMocks();
    const m = createMocks();
    deps = m.deps;
    handlers = new BrowserControlHandlers(deps);
  });

  it('detaches active CDP target before selecting a tab', async () => {
    deps.clearAttachedTargetContext = vi.fn(async () => ({
      detached: true,
      targetId: 'frame-1',
      type: 'iframe',
    }));
    const collector = deps.collector as unknown as CollectorMock;
    collector.listPages.mockResolvedValueOnce([
      { index: 0, url: testUrls.TEST_URLS.root, title: 'Example' },
    ]);

    const body = parseJson<
      BrowserSelectTabResponse & { detachedCdpTarget: boolean; detachedCdpTargetId: string }
    >(await handlers.handleBrowserSelectTab({ index: 0 }));

    expect(deps.clearAttachedTargetContext).toHaveBeenCalledOnce();
    expect(body.success).toBe(true);
    expect(body.detachedCdpTarget).toBe(true);
    expect(body.detachedCdpTargetId).toBe('frame-1');
  });
});

describe('BrowserControlHandlers – Chrome approval suspension', () => {
  function createApprovalBridge() {
    let savedState: Record<string, unknown> | null = null;
    let consumed = false;
    const bridge = {
      buildInputRequiredSuspension: vi.fn(
        (
          formParams: Record<string, unknown>,
          state: Record<string, unknown>,
          opts: Record<string, unknown>,
        ) => {
          savedState = state;
          return {
            resultType: 'input_required',
            inputRequests: [
              {
                type: 'form',
                message: formParams.message,
                requestedSchema: formParams.requestedSchema,
              },
            ],
            requestState: 'chrome-approval-token',
            instruction: opts.instruction,
          };
        },
      ),
      suspensionToResponse: vi.fn((suspension: Record<string, unknown>) => ({
        content: [{ type: 'text', text: JSON.stringify(suspension) }],
      })),
      resumeFromState: vi.fn(
        (
          _token: string,
          _kind: string,
          matchesState?: (state: Record<string, unknown>) => boolean,
          options: { consume?: boolean } = {},
        ) => {
          if (!savedState || consumed || (matchesState && !matchesState(savedState))) {
            return null;
          }
          if (options.consume !== false) consumed = true;
          return {
            formParams: {},
            state: {
              kind: 'chrome_connect_approval',
              data: savedState,
            },
          };
        },
      ),
    };
    return bridge;
  }

  it.each([
    'DevToolsActivePort may be stale.',
    'ECONNREFUSED. Retry after the browser is ready.',
    'CDP timeout without an approval prompt.',
    'Timed out waiting for Chrome.',
    'The CDP handshake did not complete in time.',
  ])('keeps the original connection error for %s', async (message) => {
    const m = createMocks();
    const bridge = createApprovalBridge();
    m.deps.elicitationBridge = bridge as any;
    m.collector.connect.mockRejectedValueOnce(new Error(message));

    const handlers = new BrowserControlHandlers(m.deps);
    const body = parseJson<any>(await handlers.handleBrowserAttach({ autoConnect: true }));

    expect(body.success).toBe(false);
    expect(body.error).toContain(message);
    expect(bridge.buildInputRequiredSuspension).not.toHaveBeenCalled();
    expect(m.deps.clearAttachedTargetContext).not.toHaveBeenCalled();
  });

  it('allows just one matching retry and preserves the target if that retry fails', async () => {
    const m = createMocks();
    const handlers = new BrowserControlHandlers({
      ...m.deps,
      elicitationBridge: new ElicitationBridge({} as McpServer),
    });
    m.collector.connect.mockRejectedValueOnce(new Error('remote debugging approval required'));
    const suspended = parseJson<any>(await handlers.handleBrowserAttach({ autoConnect: true }));
    const args = {
      autoConnect: true,
      resumeToken: suspended.requestState,
      resumeResponses: { approved: true },
    };
    const mismatch = parseJson<any>(
      await handlers.handleBrowserAttach({ ...args, channel: 'beta' }),
    );
    expect(mismatch.error).toContain('resumeToken');

    m.collector.connect.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const results = await Promise.all([
      handlers.handleBrowserAttach(args),
      handlers.handleBrowserAttach(args),
    ]);
    const errors = results.map((response) => parseJson<any>(response).error);
    expect(errors).toContainEqual(expect.stringContaining('ECONNREFUSED'));
    expect(errors).toContainEqual(expect.stringContaining('resumeToken'));
    expect(m.collector.connect).toHaveBeenCalledTimes(2);
    expect(m.deps.clearAttachedTargetContext).not.toHaveBeenCalled();
  });

  it('suspends before clearing the existing target when Chrome asks for Allow', async () => {
    const m = createMocks();
    const bridge = createApprovalBridge();
    m.deps.elicitationBridge = bridge as any;
    m.collector.connect.mockRejectedValueOnce(new Error('click Allow for this client'));

    const handlers = new BrowserControlHandlers(m.deps);
    const body = parseJson<any>(await handlers.handleBrowserAttach({ autoConnect: true }));

    expect(body.resultType).toBe('input_required');
    expect(m.collector.connect).toHaveBeenCalledOnce();
    expect(m.deps.clearAttachedTargetContext).not.toHaveBeenCalled();
    expect(body.instruction).toContain('requestState');
    expect(body.instruction).not.toMatch(/[<>]/);
    expect(bridge.buildInputRequiredSuspension).toHaveBeenCalledOnce();
  });

  it('resumes with the encrypted token and clears the target only after reconnecting', async () => {
    const m = createMocks();
    const bridge = createApprovalBridge();
    m.deps.elicitationBridge = bridge as any;
    m.collector.connect.mockRejectedValueOnce(new Error('remote debugging approval required'));

    const handlers = new BrowserControlHandlers(m.deps);
    const suspended = parseJson<any>(await handlers.handleBrowserAttach({ autoConnect: true }));
    expect(suspended.resultType).toBe('input_required');

    const resumed = parseJson<any>(
      await handlers.handleBrowserAttach({
        autoConnect: true,
        resumeToken: suspended.requestState,
        resumeResponses: { approved: true },
      }),
    );

    expect(resumed.success).toBe(true);
    expect(m.collector.connect).toHaveBeenCalledTimes(2);
    expect(m.deps.clearAttachedTargetContext).toHaveBeenCalledOnce();
  });

  it('keeps the resume token usable when approval is not confirmed', async () => {
    const m = createMocks();
    const bridge = createApprovalBridge();
    m.deps.elicitationBridge = bridge as any;
    m.collector.connect.mockRejectedValueOnce(new Error('remote debugging approval required'));

    const handlers = new BrowserControlHandlers(m.deps);
    const suspended = parseJson<any>(await handlers.handleBrowserAttach({ autoConnect: true }));
    const declined = parseJson<any>(
      await handlers.handleBrowserAttach({
        autoConnect: true,
        resumeToken: suspended.requestState,
        resumeResponses: { approved: false },
      }),
    );

    expect(declined.success).toBe(false);
    expect(declined.inputResult).toBe('declined');
    expect(m.collector.connect).toHaveBeenCalledOnce();

    const resumed = parseJson<any>(
      await handlers.handleBrowserAttach({
        autoConnect: true,
        resumeToken: suspended.requestState,
        resumeResponses: { approved: true },
      }),
    );
    expect(resumed.success).toBe(true);
    expect(m.collector.connect).toHaveBeenCalledTimes(2);
  });

  it('rejects a token that cannot be resumed without retrying the connection', async () => {
    const m = createMocks();
    const bridge = createApprovalBridge();
    bridge.resumeFromState.mockReturnValue(null);
    m.deps.elicitationBridge = bridge as any;
    const handlers = new BrowserControlHandlers(m.deps);

    const body = parseJson<any>(
      await handlers.handleBrowserAttach({
        autoConnect: true,
        resumeToken: 'expired-token',
        resumeResponses: { approved: true },
      }),
    );

    expect(body.success).toBe(false);
    expect(body.error).toContain('resumeToken');
    expect(m.collector.connect).not.toHaveBeenCalled();
  });
});
