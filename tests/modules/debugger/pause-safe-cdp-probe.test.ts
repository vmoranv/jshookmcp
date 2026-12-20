import { describe, expect, it, vi } from 'vitest';
import type { CDPSession, Page } from 'rebrowser-puppeteer-core';
import type { CodeCollector } from '@modules/collector/CodeCollector';
import { checkPageCDPHealth } from '@modules/collector/PageCDPTimeoutGuard';
import { DebuggerManager } from '@modules/debugger/DebuggerManager';
import { ScriptManager } from '@modules/debugger/ScriptManager';
import { ConsoleMonitor } from '@modules/monitor/ConsoleMonitor';

function createPausedBreakSession() {
  const send = vi.fn((method: string) => {
    if (method === 'Runtime.evaluate') {
      return new Promise<never>(() => {});
    }
    return Promise.resolve({ root: { nodeId: 1 } });
  });
  return {
    send,
    on: vi.fn(),
    off: vi.fn(),
    detach: vi.fn(async () => undefined),
  };
}

function runtimeEvaluateCalls(send: ReturnType<typeof vi.fn>): unknown[] {
  return send.mock.calls.filter(([method]) => method === 'Runtime.evaluate');
}

describe('Pause-safe CDP liveness probes while V8 JS thread is paused on breakpoint', () => {
  it('keeps DebuggerManager session alive when Runtime.evaluate is blocked by breakpoint pause', async () => {
    const pausedSession = createPausedBreakSession();
    const createCDPSession = vi.fn(async () => pausedSession as unknown as CDPSession);
    const collector = {
      getActivePage: vi.fn(async () => ({ createCDPSession }) as unknown as Page),
    } as unknown as CodeCollector;

    const manager = new DebuggerManager(collector);
    await manager.init();
    expect(createCDPSession).toHaveBeenCalledTimes(1);

    await manager.ensureSession();
    expect(createCDPSession).toHaveBeenCalledTimes(1);
    expect(pausedSession.send).toHaveBeenCalledWith('DOM.getDocument', { depth: 0 });
    expect(runtimeEvaluateCalls(pausedSession.send)).toHaveLength(0);
    expect(pausedSession.detach).not.toHaveBeenCalled();
  });

  it('keeps ScriptManager session alive during breakpoint pause without detaching', async () => {
    const pausedSession = createPausedBreakSession();
    const createCDPSession = vi.fn(async () => pausedSession as unknown as CDPSession);
    const collector = {
      getActivePage: vi.fn(async () => ({ createCDPSession }) as unknown as Page),
      getBrowserTargetSessionManager: vi.fn(() => null),
    } as unknown as CodeCollector;

    const scriptManager = new ScriptManager(collector);
    await scriptManager.init();
    (scriptManager as unknown as { lastHealthProbeAt: number }).lastHealthProbeAt = 0;
    await (
      scriptManager as unknown as { ensureCdpSession: () => Promise<void> }
    ).ensureCdpSession();
    expect(createCDPSession).toHaveBeenCalledTimes(1);
    expect(pausedSession.send).toHaveBeenCalledWith('DOM.getDocument', { depth: 0 });
    expect(runtimeEvaluateCalls(pausedSession.send)).toHaveLength(0);
    expect(pausedSession.detach).not.toHaveBeenCalled();
  });

  it('probes the ConsoleMonitor session and keeps it alive during breakpoint pause', async () => {
    const pausedSession = createPausedBreakSession();
    const collector = {
      getActivePage: vi.fn(async () => ({
        createCDPSession: vi.fn(async () => pausedSession as unknown as CDPSession),
      })),
      getBrowserTargetSessionManager: vi.fn(() => null),
    } as unknown as CodeCollector;

    const monitor = new ConsoleMonitor(collector);
    (monitor as unknown as { cdpSession: unknown }).cdpSession = pausedSession;
    await monitor.ensureSession();
    expect(pausedSession.send).toHaveBeenCalledWith('DOM.getDocument', { depth: 0 });
    expect(runtimeEvaluateCalls(pausedSession.send)).toHaveLength(0);
    expect(pausedSession.detach).not.toHaveBeenCalled();
  });

  it('detaches a zombie shared managed target session so enable() does not reacquire it', async () => {
    const zombie = createPausedBreakSession();
    zombie.send.mockImplementation((method: string) => {
      if (method === 'DOM.getDocument') {
        return new Promise<{ root: { nodeId: number } }>(() => {});
      }
      return Promise.resolve({ root: { nodeId: 1 } });
    });
    let attached: typeof zombie | null = zombie;
    const detachCdpTarget = vi.fn(async () => {
      attached = null;
      return true;
    });
    const fresh = createPausedBreakSession();
    const collector = {
      getAttachedTargetSession: vi.fn(() => attached),
      detachCdpTarget,
      getBrowserTargetSessionManager: vi.fn(() => null),
      getActivePage: vi.fn(async () => ({
        createCDPSession: vi.fn(async () => fresh as unknown as CDPSession),
      })),
    } as unknown as CodeCollector;

    const monitor = new ConsoleMonitor(collector);
    (monitor as unknown as { cdpSession: unknown }).cdpSession = zombie;
    (monitor as unknown as { usingManagedTargetSession: boolean }).usingManagedTargetSession = true;

    vi.useFakeTimers();
    try {
      const pending = monitor.ensureSession();
      // The probe timeout is 3 s; detach must not wait on the dead socket.
      await vi.advanceTimersByTimeAsync(3000);
      await pending;
    } finally {
      vi.useRealTimers();
    }

    expect(detachCdpTarget).toHaveBeenCalledTimes(1);
    expect((monitor as unknown as { cdpSession: unknown }).cdpSession).toBe(fresh);
  });

  it('checkPageCDPHealth succeeds during breakpoint pause without calling Runtime.evaluate', async () => {
    const pausedSession = createPausedBreakSession();
    const fakePage = {
      createCDPSession: vi.fn(async () => pausedSession as unknown as CDPSession),
    } as unknown as Page;

    await expect(checkPageCDPHealth(fakePage, 200)).resolves.toBeUndefined();
    expect(pausedSession.send).toHaveBeenCalledWith('DOM.getDocument', { depth: 0 });
    expect(runtimeEvaluateCalls(pausedSession.send)).toHaveLength(0);
    expect(pausedSession.detach).toHaveBeenCalledTimes(1);
  });
});

describe('Deadline-bounded zombie detach', () => {
  it('checkPageCDPHealth returns within its deadline even when detach hangs', async () => {
    const hungDetach = new Promise<void>(() => {});
    const session = {
      send: vi.fn(async () => ({ root: { nodeId: 1 } })),
      detach: vi.fn(() => hungDetach),
    };
    const page = {
      createCDPSession: vi.fn(async () => session as unknown as CDPSession),
    } as unknown as Page;

    vi.useFakeTimers();
    try {
      const pending = checkPageCDPHealth(page, 100);
      await vi.advanceTimersByTimeAsync(50);
      await expect(pending).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    expect(session.detach).toHaveBeenCalledTimes(1);
  });
});

describe('checkPageCDPHealth honors each caller deadline independently', () => {
  it('rejects a short-deadline caller while a longer caller waits for the shared probe', async () => {
    const neverAnswers = new Promise<unknown>(() => {});
    const session = {
      send: vi.fn(() => neverAnswers),
      detach: vi.fn(async () => undefined),
    };
    const page = {
      createCDPSession: vi.fn(async () => session as unknown as CDPSession),
    } as unknown as Page;

    vi.useFakeTimers();
    try {
      const shortCaller = checkPageCDPHealth(page, 30);
      const longCaller = checkPageCDPHealth(page, 1000);
      // Advance just past the short caller's deadline: it must reject, while
      // the long caller keeps waiting on the same in-flight probe.
      await vi.advanceTimersByTimeAsync(50);
      await expect(shortCaller).rejects.toThrow(/CDP session unresponsive/);

      // Probe deadline (default 1000ms of first caller) fires; long caller sees the shared rejection.
      await vi.advanceTimersByTimeAsync(1000);
      await expect(longCaller).rejects.toThrow(/CDP session unresponsive/);
      expect(page.createCDPSession).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
