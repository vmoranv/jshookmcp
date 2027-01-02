import { TEST_URLS, withPath } from '@tests/shared/test-urls';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { CDPSessionLike } from '@modules/browser/CDPSessionLike';
import { getServiceWorkerMonitor } from '@modules/monitor/ServiceWorkerMonitor';

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolveFn: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

describe('ServiceWorkerMonitor single-flight attachment and page-close dispose', () => {
  it('coalesces concurrent attach calls and cleans up CDP sessions on page close', async () => {
    const attachGate = createDeferred<{ sessionId: string }>();
    let attachCalls = 0;
    const detachParent = vi.fn(async () => undefined);
    const detachWorker = vi.fn(async () => undefined);

    const workerSession: CDPSessionLike = {
      id: () => 'sw-sess-1',
      send: vi.fn(async () => ({})),
      on: vi.fn(() => workerSession),
      off: vi.fn(() => workerSession),
      detach: detachWorker,
    };

    const parentSend = vi.fn(async (method: string) => {
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [
            {
              targetId: 'target-sw-1',
              type: 'service_worker',
              title: 'SW',
              url: withPath(TEST_URLS.root, '/sw.js'),
              attached: false,
            },
          ],
        };
      }
      if (method === 'Target.attachToTarget') {
        attachCalls += 1;
        return attachGate.promise;
      }
      return {};
    });

    const parentSession = {
      id: () => 'parent-sess',
      send: parentSend,
      on: vi.fn(() => parentSession),
      off: vi.fn(() => parentSession),
      detach: detachParent,
      connection: () => ({
        session: (sid: string) => (sid === 'sw-sess-1' ? workerSession : null),
      }),
    };

    const pageEmitter = new EventEmitter();
    const page = Object.assign(pageEmitter, {
      browser: () => ({
        target: () => ({
          createCDPSession: async () => parentSession,
        }),
      }),
    });

    const monitor = getServiceWorkerMonitor(page);
    const workers = await monitor.list();
    const swId = workers.at(0)?.id ?? '';
    expect(swId).toBeTruthy();

    const p1 = monitor.attach(swId);
    const p2 = monitor.attach(swId);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(attachCalls).toBe(1);

    attachGate.resolve({ sessionId: 'sw-sess-1' });
    await Promise.all([p1, p2]);
    expect(attachCalls).toBe(1);

    pageEmitter.emit('close');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(monitor.isDisposed()).toBe(true);
    expect(detachParent).toHaveBeenCalledTimes(1);
    const replacement = getServiceWorkerMonitor(page);
    expect(replacement).not.toBe(monitor);
    expect(replacement.isDisposed()).toBe(false);
  });
});
