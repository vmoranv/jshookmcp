import { describe, expect, it, vi } from 'vitest';
import { buildTestUrl } from '@tests/shared/test-urls';
import {
  attachToFlatTarget,
  buildFetchInterceptorCode,
  buildXHRInterceptorCode,
  detachFromFlatTarget,
  toChromeCompatibleWaitUntil,
  type CDPSessionLike,
} from '@modules/cdp/index';
import {
  attachToFlatTarget as legacyAttachToFlatTarget,
  detachFromFlatTarget as legacyDetachFromFlatTarget,
} from '@modules/browser/flat-target-session';
import { toChromeCompatibleWaitUntil as legacyToChromeCompatibleWaitUntil } from '@modules/browser/navigation-wait-until';
import {
  buildFetchInterceptorCode as legacyBuildFetchInterceptorCode,
  buildXHRInterceptorCode as legacyBuildXHRInterceptorCode,
} from '@modules/monitor/NetworkMonitor.interceptors';
import {
  BrowserTargetSessionManager,
  type NetworkMonitorFactory,
} from '@modules/browser/BrowserTargetSessionManager';
import type { NetworkMonitorLike } from '@modules/monitor/NetworkMonitor.types';

function createStubMonitor(): NetworkMonitorLike & {
  enable: ReturnType<typeof vi.fn>;
  disable: ReturnType<typeof vi.fn>;
  setCaptureExtraInfo: ReturnType<typeof vi.fn>;
} {
  let enabled = false;
  let captureExtraInfo = false;
  return {
    enable: vi.fn(async () => {
      enabled = true;
    }),
    disable: vi.fn(async () => {
      enabled = false;
    }),
    isEnabled: () => enabled,
    getStatus: () => ({
      enabled,
      requestCount: 0,
      responseCount: 0,
      listenerCount: 0,
      cdpSessionActive: true,
    }),
    getRequests: () => [],
    getResponses: () => [],
    getActivity: () => ({}),
    getResponseBody: async () => null,
    getExtraInfo: () => undefined,
    setCaptureExtraInfo: vi.fn((flag: boolean) => {
      captureExtraInfo = flag;
    }),
    isCaptureExtraInfoEnabled: () => enabled && captureExtraInfo,
    listExtraInfo: () => [],
    getAllJavaScriptResponses: async () => [],
    clearRecords: () => {},
    clearInjectedBuffers: async () => ({ xhrCleared: 0, fetchCleared: 0 }),
    resetInjectedInterceptors: async () => ({ xhrReset: false, fetchReset: false }),
    getStats: () => ({
      totalRequests: 0,
      totalResponses: 0,
      byMethod: {},
      byStatus: {},
      byType: {},
    }),
    injectXHRInterceptor: async () => {},
    injectFetchInterceptor: async () => {},
    getXHRRequests: async () => [],
    getFetchRequests: async () => [],
  };
}

describe('modules/cdp leaf utilities and NetworkMonitorFactory port', () => {
  it('re-exports leaf CDP helpers identically from legacy browser and monitor paths', () => {
    expect(legacyAttachToFlatTarget).toBe(attachToFlatTarget);
    expect(legacyDetachFromFlatTarget).toBe(detachFromFlatTarget);
    expect(legacyToChromeCompatibleWaitUntil).toBe(toChromeCompatibleWaitUntil);
    expect(legacyBuildXHRInterceptorCode).toBe(buildXHRInterceptorCode);
    expect(legacyBuildFetchInterceptorCode).toBe(buildFetchInterceptorCode);
  });

  it('maps waitUntil values consistently', () => {
    expect(toChromeCompatibleWaitUntil('networkidle')).toBe('networkidle2');
    expect(toChromeCompatibleWaitUntil('commit')).toBe('load');
    expect(toChromeCompatibleWaitUntil('domcontentloaded')).toBe('domcontentloaded');
    expect(toChromeCompatibleWaitUntil('load')).toBe('load');
  });

  it('does not enable a late monitor after its session has detached', async () => {
    const childSession: CDPSessionLike = {
      send: vi.fn(async () => ({})),
      on() {
        return this;
      },
      off() {
        return this;
      },
      detach: vi.fn(async () => {}),
      id: () => 'child-session-1',
    };

    const browserSession = {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargets') {
          return {
            targetInfos: [
              {
                targetId: 'target-1',
                type: 'page',
                title: 'Test',
                url: buildTestUrl('example', { suffix: 'test' }),
                attached: false,
              },
            ],
          };
        }
        if (method === 'Target.attachToTarget') {
          return { sessionId: 'child-session-1' };
        }
        return {};
      }),
      on: vi.fn(),
      off: vi.fn(),
      detach: vi.fn(async () => {}),
      connection: () => ({
        session: (id: string) => (id === 'child-session-1' ? childSession : null),
      }),
    };

    const browser = {
      target: () => ({
        createCDPSession: vi.fn(async () => browserSession),
      }),
    };

    const stubMonitor = createStubMonitor();
    const started = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<NetworkMonitorLike>();
    const manager = new BrowserTargetSessionManager(() => browser as never, {
      networkMonitorFactory: () => {
        started.resolve();
        return ready.promise;
      },
    });
    const pending = manager.enable();
    await started.promise;
    const detach = browserSession.on.mock.calls.find(
      ([name]) => name === 'Target.detachedFromTarget',
    );
    if (!detach) throw new Error('Missing detach listener');
    await detach[1]({ sessionId: 'child-session-1' });
    await Promise.resolve();
    ready.resolve(stubMonitor);
    await pending;
    expect(stubMonitor.enable).not.toHaveBeenCalled();
    await manager.dispose();
  });
  it('uses an injected NetworkMonitorFactory in BrowserTargetSessionManager', async () => {
    const childSession: CDPSessionLike = {
      send: vi.fn(async () => ({})),
      on() {
        return this;
      },
      off() {
        return this;
      },
      detach: vi.fn(async () => {}),
      id: () => 'child-session-1',
    };

    const browserSession = {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargets') {
          return {
            targetInfos: [
              {
                targetId: 'target-1',
                type: 'page',
                title: 'Test',
                url: buildTestUrl('example', { suffix: 'test' }),
                attached: false,
              },
            ],
          };
        }
        if (method === 'Target.attachToTarget') {
          return { sessionId: 'child-session-1' };
        }
        return {};
      }),
      on: vi.fn(),
      off: vi.fn(),
      detach: vi.fn(async () => {}),
      connection: () => ({
        session: (id: string) => (id === 'child-session-1' ? childSession : null),
      }),
    };

    const browser = {
      target: () => ({
        createCDPSession: vi.fn(async () => browserSession),
      }),
    };

    const stubMonitor = createStubMonitor();
    const networkMonitorFactory = vi.fn<NetworkMonitorFactory>(() => stubMonitor);

    const manager = new BrowserTargetSessionManager(() => browser as never, {
      networkMonitorFactory,
    });

    manager.setCaptureExtraInfo(true);
    await manager.enable();

    expect(networkMonitorFactory).toHaveBeenCalledWith(childSession, {
      sessionId: 'child-session-1',
      targetId: 'target-1',
      targetType: 'page',
      requestIdPrefix: 'target-1',
    });
    expect(stubMonitor.setCaptureExtraInfo).toHaveBeenCalledWith(true);
    expect(stubMonitor.enable).toHaveBeenCalledOnce();

    await manager.dispose();
    expect(stubMonitor.disable).toHaveBeenCalledOnce();
  });
});
