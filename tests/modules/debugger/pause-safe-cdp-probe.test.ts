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
    expect(pausedSession.send).not.toHaveBeenCalledWith('Runtime.evaluate', expect.anything());
  });

  it('keeps ScriptManager and ConsoleMonitor sessions alive during breakpoint pause', async () => {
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

    const monitor = new ConsoleMonitor(collector);
    (monitor as unknown as { cdpSession: unknown }).cdpSession = pausedSession;
    await monitor.ensureSession();
    expect(pausedSession.detach).not.toHaveBeenCalled();
  });

  it('checkPageCDPHealth succeeds during breakpoint pause without calling Runtime.evaluate', async () => {
    const pausedSession = createPausedBreakSession();
    const fakePage = {
      createCDPSession: vi.fn(async () => pausedSession as unknown as CDPSession),
    } as unknown as Page;

    await expect(checkPageCDPHealth(fakePage, 200)).resolves.toBeUndefined();
    expect(pausedSession.send).toHaveBeenCalledWith('DOM.getDocument', { depth: 0 });
    expect(pausedSession.detach).toHaveBeenCalledTimes(1);
  });
});
