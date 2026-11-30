import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

const classState = vi.hoisted(() => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  networkInstances: [] as Array<{
    enable: ReturnType<typeof vi.fn>;
    disable: ReturnType<typeof vi.fn>;
  }>,
  playwrightInstances: [] as Array<{
    enable: ReturnType<typeof vi.fn>;
    disable: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock('@utils/logger', () => ({
  logger: classState.logger,
}));

vi.mock('@modules/monitor/NetworkMonitor', () => {
  class NetworkMonitor {
    public enable = vi.fn(async () => {});
    public disable = vi.fn(async () => {});
    public isEnabled = vi.fn(() => true);
    public getStatus = vi.fn(() => ({
      enabled: true,
      requestCount: 0,
      responseCount: 0,
      listenerCount: 0,
      cdpSessionActive: true,
    }));
    public getRequests = vi.fn(() => []);
    public getResponses = vi.fn(() => []);
    public getActivity = vi.fn(() => ({}));
    public getResponseBody = vi.fn(async () => null);
    public getAllJavaScriptResponses = vi.fn(async () => []);
    public clearRecords = vi.fn();
    public clearInjectedBuffers = vi.fn(async () => ({ xhrCleared: 0, fetchCleared: 0 }));
    public resetInjectedInterceptors = vi.fn(async () => ({ xhrReset: true, fetchReset: true }));
    public getStats = vi.fn(() => ({
      totalRequests: 0,
      totalResponses: 0,
      byMethod: {},
      byStatus: {},
      byType: {},
    }));
    public injectXHRInterceptor = vi.fn(async () => {});
    public injectFetchInterceptor = vi.fn(async () => {});
    public getXHRRequests = vi.fn(async () => []);
    public getFetchRequests = vi.fn(async () => []);

    constructor() {
      classState.networkInstances.push(this);
    }
  }
  return { NetworkMonitor };
});

vi.mock('@modules/monitor/PlaywrightNetworkMonitor', () => {
  class PlaywrightNetworkMonitor {
    public enable = vi.fn(async () => {});
    public disable = vi.fn(async () => {});
    public isEnabled = vi.fn(() => true);
    public setPage = vi.fn();

    constructor() {
      classState.playwrightInstances.push(this);
    }
  }
  return { PlaywrightNetworkMonitor };
});

import { ConsoleMonitor } from '@modules/monitor/ConsoleMonitor.impl.core.class';

type EventHandler = (payload: unknown) => void;

interface CdpSessionMock {
  send: Mock;
  on: Mock;
  off: Mock;
  detach: Mock;
  emit(event: string, payload?: unknown): void;
  listenerCount(event: string): number;
}

interface PlaywrightPageMock {
  handlers: Record<string, EventHandler>;
  on: Mock;
  off: Mock;
}

function createCdpSession(): CdpSessionMock {
  const listeners = new Map<string, Set<EventHandler>>();

  return {
    send: vi.fn(async () => ({})),
    on: vi.fn((event: string, handler: EventHandler) => {
      const handlers = listeners.get(event) ?? new Set<EventHandler>();
      handlers.add(handler);
      listeners.set(event, handlers);
    }),
    off: vi.fn((event: string, handler: EventHandler) => {
      listeners.get(event)?.delete(handler);
    }),
    detach: vi.fn().mockResolvedValue(undefined),
    emit(event: string, payload?: unknown) {
      listeners.get(event)?.forEach((handler) => handler(payload));
    },
    listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
  };
}

function createCollector(getSession: () => CdpSessionMock) {
  return {
    getActivePage: vi.fn().mockResolvedValue({
      createCDPSession: vi.fn(async () => getSession()),
    }),
  } as never;
}

function emitConsole(session: CdpSessionMock, text: string, type = 'log') {
  session.emit('Runtime.consoleAPICalled', {
    type,
    args: [{ value: text }],
    timestamp: Date.now(),
  });
}

function emitMainFrameNavigation(session: CdpSessionMock, frameId = 'main') {
  session.emit('Page.frameNavigated', { frame: { id: frameId } });
}

function createPlaywrightPage(): PlaywrightPageMock {
  const handlers: Record<string, EventHandler> = {};
  return {
    handlers,
    on: vi.fn((event: string, handler: EventHandler) => {
      handlers[event] = handler;
    }),
    off: vi.fn((event: string, handler: EventHandler) => {
      if (handlers[event] === handler) {
        delete handlers[event];
      }
    }),
  };
}

describe('ConsoleMonitor preserved navigation messages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    classState.networkInstances.length = 0;
    classState.playwrightInstances.length = 0;
  });

  describe('CDP mode', () => {
    it('archives messages on main-frame navigation and keeps the live buffer separate', async () => {
      const session = createCdpSession();
      const monitor = new ConsoleMonitor(createCollector(() => session));
      await monitor.enable();

      emitConsole(session, 'before-nav');
      expect(monitor.getLogs().map((message) => message.id)).toEqual(['msg-1']);

      emitMainFrameNavigation(session);
      expect(monitor.getLogs()).toEqual([]);
      expect(session.send).toHaveBeenCalledWith('Page.enable', {});

      emitConsole(session, 'after-nav');
      expect(monitor.getLogs().map((message) => message.id)).toEqual(['msg-2']);
      expect(
        monitor.getLogs({ includePreservedMessages: true }).map((message) => message.text),
      ).toEqual(['before-nav', 'after-nav']);
      expect(monitor.getPreservedNavigationInfo()).toEqual({
        preservedNavigationCount: 1,
        navigationArchived: true,
      });
    });

    it('ignores subframe navigations', async () => {
      const session = createCdpSession();
      const monitor = new ConsoleMonitor(createCollector(() => session));
      await monitor.enable();

      emitConsole(session, 'main-frame-message');
      session.emit('Page.frameNavigated', { frame: { id: 'child', parentId: 'main' } });

      expect(monitor.getLogs().map((message) => message.text)).toEqual(['main-frame-message']);
      expect(monitor.getPreservedNavigationInfo().preservedNavigationCount).toBe(0);
    });

    it('caps the ring at 3 navigations, drops the oldest and keeps ids unique', async () => {
      const session = createCdpSession();
      const monitor = new ConsoleMonitor(createCollector(() => session));
      await monitor.enable();

      for (let nav = 1; nav <= 4; nav++) {
        emitConsole(session, `nav-${nav}`);
        emitMainFrameNavigation(session, `frame-${nav}`);
      }
      emitConsole(session, 'current');

      const merged = monitor.getLogs({ includePreservedMessages: true });
      expect(monitor.getPreservedNavigationInfo()).toEqual({
        preservedNavigationCount: 3,
        navigationArchived: true,
      });
      expect(merged.map((message) => message.text)).toEqual(['nav-2', 'nav-3', 'nav-4', 'current']);
      expect(merged.map((message) => message.id)).toEqual(['msg-2', 'msg-3', 'msg-4', 'msg-5']);
      expect(new Set(merged.map((message) => message.id)).size).toBe(merged.length);

      // The default view never includes preserved messages.
      expect(monitor.getLogs().map((message) => message.id)).toEqual(['msg-5']);
    });

    it('applies filters and limits to the merged list', async () => {
      const session = createCdpSession();
      const monitor = new ConsoleMonitor(createCollector(() => session));
      await monitor.enable();

      emitConsole(session, 'old-error', 'error');
      emitConsole(session, 'old-log', 'log');
      emitMainFrameNavigation(session);
      emitConsole(session, 'new-warn', 'warn');
      emitConsole(session, 'new-error', 'error');

      expect(
        monitor
          .getLogs({ includePreservedMessages: true, type: 'error' })
          .map((message) => message.text),
      ).toEqual(['old-error', 'new-error']);
      expect(
        monitor
          .getLogs({ includePreservedMessages: true, limit: 2 })
          .map((message) => message.text),
      ).toEqual(['new-warn', 'new-error']);
    });

    it('detaches the navigation listener on disable and re-attaches on re-enable', async () => {
      const firstSession = createCdpSession();
      const secondSession = createCdpSession();
      let session = firstSession;
      const monitor = new ConsoleMonitor(createCollector(() => session));
      await monitor.enable();

      expect(firstSession.listenerCount('Page.frameNavigated')).toBe(1);

      await monitor.disable();
      expect(firstSession.off).toHaveBeenCalledWith('Page.frameNavigated', expect.any(Function));
      expect(firstSession.listenerCount('Page.frameNavigated')).toBe(0);

      session = secondSession;
      await monitor.enable();
      expect(secondSession.listenerCount('Page.frameNavigated')).toBe(1);

      emitConsole(secondSession, 're-enabled');
      emitMainFrameNavigation(secondSession);
      expect(secondSession.listenerCount('Page.frameNavigated')).toBe(1);
      expect(monitor.getPreservedNavigationInfo().preservedNavigationCount).toBe(1);
    });

    it('clears preserved messages when logs are cleared', async () => {
      const session = createCdpSession();
      const monitor = new ConsoleMonitor(createCollector(() => session));
      await monitor.enable();

      emitConsole(session, 'old');
      emitMainFrameNavigation(session);
      expect(monitor.getPreservedNavigationInfo().navigationArchived).toBe(true);

      monitor.clearLogs();
      expect(monitor.getPreservedNavigationInfo()).toEqual({
        preservedNavigationCount: 0,
        navigationArchived: false,
      });
      expect(monitor.getLogs({ includePreservedMessages: true })).toEqual([]);
    });
  });

  describe('Playwright mode', () => {
    it('archives on main-frame navigation only and preserves ids across re-enable', async () => {
      const page = createPlaywrightPage();
      const mainFrame = { parentFrame: () => null };
      const childFrame = { parentFrame: () => mainFrame };
      const monitor = new ConsoleMonitor({ getActivePage: vi.fn() } as never);

      monitor.setPlaywrightPage(page);
      await monitor.enable();
      expect(page.on).toHaveBeenCalledWith('framenavigated', expect.any(Function));

      page.handlers.console?.({ type: () => 'log', text: () => 'before-nav' });
      page.handlers.framenavigated?.(childFrame);
      expect(monitor.getLogs()).toHaveLength(1);

      page.handlers.framenavigated?.(mainFrame);
      expect(monitor.getLogs()).toEqual([]);

      page.handlers.console?.({ type: () => 'warn', text: () => 'after-nav' });
      expect(
        monitor.getLogs({ includePreservedMessages: true }).map((message) => message.text),
      ).toEqual(['before-nav', 'after-nav']);
      expect(monitor.getPreservedNavigationInfo().preservedNavigationCount).toBe(1);

      await monitor.disable();
      expect(page.off).toHaveBeenCalledWith('framenavigated', expect.any(Function));
      expect(page.handlers.framenavigated).toBeUndefined();

      await monitor.enable();
      expect(page.on).toHaveBeenCalledWith('framenavigated', expect.any(Function));
      page.handlers.console?.({ type: () => 'log', text: () => 'next-session' });
      // Disable keeps the live buffer (existing behavior); ids keep advancing.
      expect(monitor.getLogs().map((message) => message.id)).toEqual(['msg-2', 'msg-3']);
    });

    it('detaches the navigation listener when the page is replaced', async () => {
      const firstPage = createPlaywrightPage();
      const secondPage = createPlaywrightPage();
      const monitor = new ConsoleMonitor({ getActivePage: vi.fn() } as never);

      monitor.setPlaywrightPage(firstPage);
      await monitor.enable();
      const navigationHandler = firstPage.handlers.framenavigated;

      monitor.setPlaywrightPage(secondPage);

      expect(firstPage.off).toHaveBeenCalledWith('framenavigated', navigationHandler);
      expect(firstPage.handlers.framenavigated).toBeUndefined();

      await monitor.enable();
      expect(secondPage.handlers.framenavigated).toBeTypeOf('function');
    });
  });
});
