import { describe, expect, it, vi, type Mock } from 'vitest';
import type { CDPSessionLike } from '@modules/browser/CDPSessionLike';
import {
  getServiceWorkerMonitor,
  SERVICE_WORKER_BUFFER_LIMIT,
  ServiceWorkerMonitor,
} from '@modules/monitor/ServiceWorkerMonitor';
import { TEST_URLS, withPath } from '@tests/shared/test-urls';

type Listener = (payload: unknown) => void;
type SendHandler = (method: string, params?: Record<string, unknown>) => unknown;

interface FakeSession {
  readonly session: CDPSessionLike;
  readonly send: Mock;
  readonly listeners: Map<string, Set<Listener>>;
  emit(event: string, payload: unknown): void;
}

interface FakeParent {
  readonly session: CDPSessionLike & {
    connection(): { session(sessionId: string): CDPSessionLike | null };
  };
  readonly attached: Map<string, FakeSession>;
  readonly send: Mock;
}

function createFakeSession(id: string, handler: SendHandler = () => ({})): FakeSession {
  const listeners = new Map<string, Set<Listener>>();
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) =>
    handler(method, params),
  );
  const session: CDPSessionLike = {
    id: () => id,
    send: (method, params) => (params === undefined ? send(method) : send(method, params)),
    on(event, listener) {
      const group = listeners.get(event) ?? new Set<Listener>();
      group.add(listener);
      listeners.set(event, group);
      return session;
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener);
      return session;
    },
    detach: async () => undefined,
  };
  return {
    session,
    send,
    listeners,
    emit: (event, payload) => {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
  };
}

interface HarnessOptions {
  readonly targets?: Array<Record<string, unknown>>;
  readonly attachError?: Error;
  readonly childHandler?: SendHandler;
  readonly childSendError?: Error;
}

interface Harness {
  readonly parent: FakeParent;
  readonly send: Mock;
  readonly attached: Map<string, FakeSession>;
  readonly targets: Array<Record<string, unknown>>;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const targets = options.targets ?? [
    { targetId: 'page-1', type: 'page', url: TEST_URLS.root, title: 'Example' },
    {
      targetId: 'sw-a',
      type: 'service_worker',
      url: withPath(TEST_URLS.root, 'sw.js'),
      title: 'ServiceWorker',
    },
    {
      targetId: 'worker-b',
      type: 'worker',
      url: withPath(TEST_URLS.root, 'worker.js'),
      title: 'Worker',
    },
  ];
  const attached = new Map<string, FakeSession>();

  const parent = createFakeSession('parent-session', (method, params) => {
    if (method === 'Target.getTargets') return { targetInfos: targets };
    if (method === 'Target.attachToTarget') {
      if (options.attachError) throw options.attachError;
      const targetId = String(params?.['targetId'] ?? '');
      const sessionId = `cdp:${targetId}`;
      let child = attached.get(sessionId);
      if (child === undefined) {
        const childHandler: SendHandler = (childMethod, childParams) => {
          if (options.childSendError && childMethod === 'Runtime.evaluate') {
            throw options.childSendError;
          }
          return options.childHandler?.(childMethod, childParams) ?? {};
        };
        child = createFakeSession(sessionId, childHandler);
        attached.set(sessionId, child);
      }
      return { sessionId };
    }
    if (method === 'Target.detachFromTarget') {
      attached.delete(String(params?.['sessionId'] ?? ''));
      return {};
    }
    return {};
  });

  const session = Object.assign(parent.session, {
    connection: () => ({
      session: (sessionId: string): CDPSessionLike | null =>
        attached.get(sessionId)?.session ?? null,
    }),
  });

  return { parent: { session, attached, send: parent.send }, send: parent.send, attached, targets };
}

function createPage(parent: CDPSessionLike) {
  return {
    raw: {
      browser: () => ({
        target: () => ({ createCDPSession: async () => parent }),
      }),
    },
  };
}

function createMonitor(harness: Harness): ServiceWorkerMonitor {
  return new ServiceWorkerMonitor(createPage(harness.parent.session));
}

const SW_URL = withPath(TEST_URLS.root, 'sw.js');

describe('ServiceWorkerMonitor', () => {
  it('lists service workers with stable ids and can include dedicated workers', async () => {
    const harness = createHarness();
    const monitor = createMonitor(harness);

    const first = await monitor.list();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      id: 'sw-1',
      targetId: 'sw-a',
      type: 'service_worker',
      url: SW_URL,
      title: 'ServiceWorker',
    });

    const second = await monitor.list();
    expect(second[0]?.id).toBe('sw-1');

    const withWorkers = await monitor.list(true);
    expect(withWorkers.map((target) => target.id)).toEqual(['sw-1', 'sw-2']);
    expect(withWorkers[1]).toMatchObject({ targetId: 'worker-b', type: 'worker' });
    expect((await monitor.list())[0]?.id).toBe('sw-1');
  });

  it('reuses one monitor per page object', () => {
    const page = createPage(createHarness().parent.session);
    expect(getServiceWorkerMonitor(page)).toBe(getServiceWorkerMonitor(page));
    expect(getServiceWorkerMonitor(page)).not.toBe(
      getServiceWorkerMonitor(createPage(createHarness().parent.session)),
    );
  });

  it('accepts a raw Puppeteer page as the monitor target', async () => {
    const harness = createHarness();
    const rawPage = {
      browser: () => ({
        target: () => ({ createCDPSession: async () => harness.parent.session }),
      }),
    };
    const monitor = new ServiceWorkerMonitor(rawPage);
    await expect(monitor.list()).resolves.toEqual([
      expect.objectContaining({ id: 'sw-1', targetId: 'sw-a' }),
    ]);
  });

  it('attaches a flat session and enables Runtime, Log and Network', async () => {
    const harness = createHarness();
    const monitor = createMonitor(harness);
    await monitor.list();

    const target = await monitor.attach('sw-1');
    expect(target.id).toBe('sw-1');
    expect(harness.send).toHaveBeenCalledWith('Target.attachToTarget', {
      targetId: 'sw-a',
      flatten: true,
    });

    const child = harness.attached.get('cdp:sw-a');
    expect(child).toBeDefined();
    expect(child?.send).toHaveBeenCalledWith('Runtime.enable');
    expect(child?.send).toHaveBeenCalledWith('Log.enable');
    expect(child?.send).toHaveBeenCalledWith('Network.enable');
    expect(child?.listeners.has('Runtime.consoleAPICalled')).toBe(true);
    expect(child?.listeners.has('Runtime.exceptionThrown')).toBe(true);
    expect(child?.listeners.has('Log.entryAdded')).toBe(true);
    expect(child?.listeners.has('Network.requestWillBeSent')).toBe(true);
    expect(child?.listeners.has('Network.responseReceived')).toBe(true);
    expect(child?.listeners.has('Network.loadingFinished')).toBe(true);

    await monitor.attach('sw-1');
    const attachCalls = harness.send.mock.calls.filter(
      ([method]) => method === 'Target.attachToTarget',
    );
    expect(attachCalls).toHaveLength(1);
  });

  it('buffers console output with a bounded history and type filters', async () => {
    const harness = createHarness();
    const monitor = createMonitor(harness);
    await monitor.list();
    await monitor.attach('sw-1');
    const child = harness.attached.get('cdp:sw-a');
    expect(child).toBeDefined();

    for (let index = 0; index < SERVICE_WORKER_BUFFER_LIMIT + 5; index += 1) {
      child?.emit('Runtime.consoleAPICalled', {
        type: index % 2 === 0 ? 'log' : 'error',
        args: [{ value: `line-${index}` }],
        timestamp: 1_700_000_000_000 + index,
        stackTrace: { callFrames: [{ url: SW_URL, lineNumber: index }] },
      });
    }
    child?.emit('Log.entryAdded', {
      entry: { level: 'warning', text: 'from log', timestamp: 1_700_000_000 },
    });
    child?.emit('Runtime.exceptionThrown', {
      timestamp: 1_700_000_001_000,
      exceptionDetails: {
        text: 'Uncaught',
        url: SW_URL,
        lineNumber: 9,
        exception: { description: 'Error: boom' },
      },
    });

    const messages = await monitor.console('sw-1', { limit: SERVICE_WORKER_BUFFER_LIMIT });
    expect(messages).toHaveLength(SERVICE_WORKER_BUFFER_LIMIT);
    expect(messages[0]?.text).toBe('line-7');
    expect(messages.at(-1)).toMatchObject({
      type: 'exception',
      text: 'Error: boom',
      url: SW_URL,
      lineNumber: 9,
    });
    expect(messages.at(-2)).toMatchObject({ type: 'warning', text: 'from log' });

    const errors = await monitor.console('sw-1', { types: ['error'], limit: 3 });
    expect(errors).toHaveLength(3);
    expect(errors.every((entry) => entry.type === 'error')).toBe(true);
  });

  it('buffers network requests, merges lifecycle events, caps and filters by URL', async () => {
    const harness = createHarness();
    const monitor = createMonitor(harness);
    await monitor.list();
    await monitor.attach('sw-1');
    const child = harness.attached.get('cdp:sw-a');

    child?.emit('Network.requestWillBeSent', {
      requestId: 'req-1',
      request: { url: withPath(TEST_URLS.root, 'api/users'), method: 'GET' },
      wallTime: 1_700_000_000,
      type: 'Fetch',
    });
    child?.emit('Network.responseReceived', {
      requestId: 'req-1',
      response: {
        url: withPath(TEST_URLS.root, 'api/users'),
        status: 200,
        statusText: 'OK',
        mimeType: 'application/json',
      },
      type: 'Fetch',
    });
    child?.emit('Network.loadingFinished', { requestId: 'req-1', encodedDataLength: 42 });

    const requests = await monitor.network('sw-1');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      requestId: 'req-1',
      url: withPath(TEST_URLS.root, 'api/users'),
      method: 'GET',
      resourceType: 'Fetch',
      status: 200,
      statusText: 'OK',
      mimeType: 'application/json',
      encodedDataLength: 42,
    });
    expect(requests[0]?.startedAt).toBe(1_700_000_000_000);
    expect(typeof requests[0]?.finishedAt).toBe('number');

    child?.emit('Network.requestWillBeSent', {
      requestId: 'req-fail',
      request: { url: withPath(TEST_URLS.root, 'missing'), method: 'POST' },
      wallTime: 1_700_000_002,
    });
    child?.emit('Network.loadingFailed', { requestId: 'req-fail', errorText: 'net::ERR_FAILED' });
    const failed = await monitor.network('sw-1', { url: 'missing' });
    expect(failed[0]).toMatchObject({ failed: 'net::ERR_FAILED', method: 'POST' });

    for (let index = 0; index < SERVICE_WORKER_BUFFER_LIMIT + 5; index += 1) {
      child?.emit('Network.requestWillBeSent', {
        requestId: `bulk-${index}`,
        request: { url: withPath(TEST_URLS.root, `bulk/${index}`), method: 'GET' },
        wallTime: 1_700_001_000,
      });
    }
    const capped = await monitor.network('sw-1', { limit: SERVICE_WORKER_BUFFER_LIMIT });
    expect(capped).toHaveLength(SERVICE_WORKER_BUFFER_LIMIT);
    expect(capped[0]?.requestId).toBe('bulk-5');
  });

  it('evaluates in the attached worker with awaitPromise, by value and timeout', async () => {
    const harness = createHarness({
      childHandler: (method) =>
        method === 'Runtime.evaluate' ? { result: { value: { answer: 42 } } } : {},
    });
    const monitor = createMonitor(harness);
    await monitor.list();

    const value = await monitor.evaluate('sw-1', '({ answer: 42 })', { timeoutMs: 250 });
    expect(value).toEqual({ answer: 42 });

    const child = harness.attached.get('cdp:sw-a');
    expect(child?.send).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: '({ answer: 42 })',
      awaitPromise: true,
      returnByValue: true,
      timeout: 250,
    });
  });

  it('surfaces worker evaluation exceptions as RUNTIME errors', async () => {
    const harness = createHarness({
      childHandler: () => ({
        exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: boom' } },
      }),
    });
    const monitor = createMonitor(harness);
    await monitor.list();

    await expect(monitor.evaluate('sw-1', 'throw new Error("boom")')).rejects.toMatchObject({
      code: 'RUNTIME',
      message: 'Error: boom',
    });
  });

  it('reports unknown and vanished workers as NOT_FOUND', async () => {
    const harness = createHarness();
    const monitor = createMonitor(harness);

    await expect(monitor.attach('sw-99')).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await monitor.list();
    harness.targets.length = 1;
    await expect(monitor.attach('sw-1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('maps attachment failures to NOT_FOUND or PREREQUISITE', async () => {
    const missing = createHarness({ attachError: new Error('No target with given id found') });
    const missingMonitor = createMonitor(missing);
    await missingMonitor.list();
    await expect(missingMonitor.attach('sw-1')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    const broken = createHarness({ attachError: new Error('CDP connection lookup unavailable') });
    const monitor = createMonitor(broken);
    await monitor.list();
    await expect(monitor.attach('sw-1')).rejects.toMatchObject({ code: 'PREREQUISITE' });
  });

  it('requires a Puppeteer page surface', async () => {
    await expect(new ServiceWorkerMonitor({}).list()).rejects.toMatchObject({
      code: 'PREREQUISITE',
    });
    await expect(
      new ServiceWorkerMonitor({ raw: { browser: () => ({}) } }).list(),
    ).rejects.toMatchObject({ code: 'PREREQUISITE' });
  });

  it('drops a dead worker session and reports PREREQUISITE', async () => {
    const harness = createHarness({ childSendError: new Error('Session closed') });
    const monitor = createMonitor(harness);
    await monitor.list();
    await monitor.attach('sw-1');

    await expect(monitor.evaluate('sw-1', '1+1')).rejects.toMatchObject({
      code: 'PREREQUISITE',
    });
    await expect(monitor.detach('sw-1')).resolves.toBe(false);
  });

  it('detaches attached sessions and keeps ids for re-attachment', async () => {
    const harness = createHarness();
    const monitor = createMonitor(harness);
    await monitor.list();
    await monitor.attach('sw-1');

    await expect(monitor.detach('sw-1')).resolves.toBe(true);
    expect(harness.send).toHaveBeenCalledWith('Target.detachFromTarget', {
      sessionId: 'cdp:sw-a',
    });
    await expect(monitor.detach('sw-1')).resolves.toBe(false);
    const child = harness.attached.get('cdp:sw-a');
    expect(child).toBeUndefined();

    await monitor.attach('sw-1');
    const attachCalls = harness.send.mock.calls.filter(
      ([method]) => method === 'Target.attachToTarget',
    );
    expect(attachCalls).toHaveLength(2);
  });
});
