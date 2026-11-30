import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi, type Mock } from 'vitest';
import type { CDPSessionLike } from '@modules/browser/CDPSessionLike';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type {
  DevtoolsCdpSession,
  DevtoolsContext,
  DevtoolsPage,
} from '@server/domains/devtools/cdp';
import { handleDevtoolsEvaluateScript } from '@server/domains/devtools/handlers/script';
import { handleDevtoolsServiceWorkers } from '@server/domains/devtools/handlers/service-worker';
import type { ToolArgs } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS, withPath } from '@tests/shared/test-urls';

type Listener = (payload: unknown) => void;
type SendHandler = (method: string, params?: Record<string, unknown>) => unknown;

interface FakeSession {
  readonly session: CDPSessionLike;
  readonly send: Mock;
  emit(event: string, payload: unknown): void;
}

interface Harness {
  readonly ctx: DevtoolsContext;
  readonly page: DevtoolsPage;
  readonly attached: Map<string, FakeSession>;
  readonly targets: Array<Record<string, unknown>>;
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
    emit: (event, payload) => {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
  };
}

const DEFAULT_CHILD_HANDLER: SendHandler = (method, params) =>
  method === 'Runtime.evaluate' ? { result: { value: params?.['expression'] } } : {};

interface HarnessOptions {
  readonly raw?: unknown;
  readonly childHandler?: SendHandler;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const targets: Array<Record<string, unknown>> = [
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
      const targetId = String(params?.['targetId'] ?? '');
      const sessionId = `cdp:${targetId}`;
      let child = attached.get(sessionId);
      if (child === undefined) {
        child = createFakeSession(sessionId, options.childHandler ?? DEFAULT_CHILD_HANDLER);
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
  const parentSession = Object.assign(parent.session, {
    connection: () => ({
      session: (sessionId: string): CDPSessionLike | null =>
        attached.get(sessionId)?.session ?? null,
    }),
  });

  const pageSession = createFakeSession('page-session');
  const page: DevtoolsPage = {
    url: () => TEST_URLS.root,
    createCDPSession: async () => pageSession.session as unknown as DevtoolsCdpSession,
    evaluate: async () => undefined,
    raw:
      options.raw ??
      ({
        browser: () => ({
          target: () => ({ createCDPSession: async () => parentSession }),
        }),
      } as unknown),
  };

  return {
    ctx: { deps: { getPage: async () => page }, state: createDevtoolsState() },
    page,
    attached,
    targets,
  };
}

async function callServiceWorkers(
  ctx: DevtoolsContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return parseJson<Record<string, unknown>>(
    getResponseText(await handleDevtoolsServiceWorkers(ctx, args as ToolArgs)),
  );
}

async function callEvaluateScript(
  ctx: DevtoolsContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return parseJson<Record<string, unknown>>(
    getResponseText(await handleDevtoolsEvaluateScript(ctx, args as ToolArgs)),
  );
}

const SW_URL = withPath(TEST_URLS.root, 'sw.js');

describe('devtools_service_workers', () => {
  it('lists service workers with stable ids', async () => {
    const harness = createHarness();

    const first = await callServiceWorkers(harness.ctx, { action: 'list' });
    expect(first['success']).toBe(true);
    expect(first['serviceWorkers']).toEqual([
      {
        id: 'sw-1',
        targetId: 'sw-a',
        type: 'service_worker',
        url: SW_URL,
        title: 'ServiceWorker',
      },
    ]);
    expect(first['total']).toBe(1);

    const second = await callServiceWorkers(harness.ctx, { action: 'list' });
    expect(
      (second['serviceWorkers'] as Array<Record<string, unknown>>).map((target) => target['id']),
    ).toEqual(['sw-1']);

    const withWorkers = await callServiceWorkers(harness.ctx, {
      action: 'list',
      includeWorkers: true,
    });
    expect(
      (withWorkers['serviceWorkers'] as Array<Record<string, unknown>>).map(
        (target) => target['id'],
      ),
    ).toEqual(['sw-1', 'sw-2']);
  });

  it('attaches a worker and reads its console buffer', async () => {
    const harness = createHarness();
    await callServiceWorkers(harness.ctx, { action: 'list' });

    const attached = await callServiceWorkers(harness.ctx, {
      action: 'attach',
      serviceWorkerId: 'sw-1',
    });
    expect(attached['attached']).toBe(true);
    expect(attached['serviceWorker']).toMatchObject({ id: 'sw-1', targetId: 'sw-a' });

    const child = harness.attached.get('cdp:sw-a');
    child?.emit('Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ value: 'worker says hi' }],
      timestamp: 1_700_000_000_000,
    });
    child?.emit('Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ value: 'worker says bye' }],
      timestamp: 1_700_000_001_000,
    });

    const payload = await callServiceWorkers(harness.ctx, {
      action: 'console',
      serviceWorkerId: 'sw-1',
      types: ['error'],
      limit: 10,
    });
    expect(payload['serviceWorkerId']).toBe('sw-1');
    expect(payload['messages']).toEqual([
      { type: 'error', text: 'worker says bye', timestamp: 1_700_000_001_000 },
    ]);

    const detached = await callServiceWorkers(harness.ctx, {
      action: 'detach',
      serviceWorkerId: 'sw-1',
    });
    expect(detached['detached']).toBe(true);
  });

  it('reads the network buffer', async () => {
    const harness = createHarness();
    await callServiceWorkers(harness.ctx, { action: 'list' });
    await callServiceWorkers(harness.ctx, { action: 'attach', serviceWorkerId: 'sw-1' });
    const child = harness.attached.get('cdp:sw-a');
    child?.emit('Network.requestWillBeSent', {
      requestId: 'req-1',
      request: { url: withPath(TEST_URLS.root, 'api/worker'), method: 'GET' },
      wallTime: 1_700_000_000,
      type: 'Fetch',
    });
    child?.emit('Network.responseReceived', {
      requestId: 'req-1',
      response: { url: withPath(TEST_URLS.root, 'api/worker'), status: 204 },
    });
    child?.emit('Network.loadingFinished', { requestId: 'req-1', encodedDataLength: 12 });

    const payload = await callServiceWorkers(harness.ctx, {
      action: 'network',
      serviceWorkerId: 'sw-1',
      url: 'api/worker',
      limit: 5,
    });
    expect(payload['requests']).toEqual([
      expect.objectContaining({
        requestId: 'req-1',
        url: withPath(TEST_URLS.root, 'api/worker'),
        method: 'GET',
        status: 204,
        encodedDataLength: 12,
      }),
    ]);
  });

  it('evaluates an expression and an invoked function in the worker', async () => {
    const harness = createHarness();
    await callServiceWorkers(harness.ctx, { action: 'list' });

    const expression = await callServiceWorkers(harness.ctx, {
      action: 'evaluate',
      serviceWorkerId: 'sw-1',
      expression: 'self.location.href',
      timeoutMs: 250,
    });
    expect(expression['result']).toBe('self.location.href');

    const invoked = await callServiceWorkers(harness.ctx, {
      action: 'evaluate',
      serviceWorkerId: 'sw-1',
      function: '() => 41 + 1',
    });
    expect(invoked['result']).toBe('(() => 41 + 1)()');

    const child = harness.attached.get('cdp:sw-a');
    expect(child?.send).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: 'self.location.href',
      awaitPromise: true,
      returnByValue: true,
      timeout: 250,
    });
  });

  it('evaluates a sourcePath and writes the result to filePath', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sw-evaluate-'));
    try {
      const sourcePath = join(directory, 'source.js');
      const filePath = join(directory, 'result.json');
      await writeFile(sourcePath, '() => ({ from: "file" });\n', 'utf8');
      const harness = createHarness({
        childHandler: (method) =>
          method === 'Runtime.evaluate' ? { result: { value: { ok: true } } } : {},
      });
      await callServiceWorkers(harness.ctx, { action: 'list' });

      const payload = await callServiceWorkers(harness.ctx, {
        action: 'evaluate',
        serviceWorkerId: 'sw-1',
        sourcePath,
        filePath,
      });
      expect(payload['serviceWorkerId']).toBe('sw-1');
      expect(typeof payload['filePath']).toBe('string');
      expect(payload['sizeBytes']).toBeGreaterThan(0);
      expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual({ ok: true });

      const child = harness.attached.get('cdp:sw-a');
      const evaluateCall = child?.send.mock.calls.find(([method]) => method === 'Runtime.evaluate');
      expect(evaluateCall?.[1]).toMatchObject({
        expression: '(() => ({ from: "file" }))()',
        awaitPromise: true,
        returnByValue: true,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('validates actions, ids, sources and timeouts', async () => {
    const harness = createHarness();
    await callServiceWorkers(harness.ctx, { action: 'list' });

    expect(await callServiceWorkers(harness.ctx, {})).toMatchObject({
      success: false,
      code: 'VALIDATION',
    });
    expect(await callServiceWorkers(harness.ctx, { action: 'console' })).toMatchObject({
      success: false,
      code: 'VALIDATION',
    });
    expect(
      await callServiceWorkers(harness.ctx, {
        action: 'evaluate',
        serviceWorkerId: 'sw-1',
        expression: '1',
        function: '() => 1',
      }),
    ).toMatchObject({ success: false, code: 'VALIDATION' });
    expect(
      await callServiceWorkers(harness.ctx, {
        action: 'evaluate',
        serviceWorkerId: 'sw-1',
        function: '() => 1',
        timeoutMs: 0,
      }),
    ).toMatchObject({ success: false, code: 'VALIDATION' });
    expect(
      await callServiceWorkers(harness.ctx, {
        action: 'console',
        serviceWorkerId: 'sw-99',
      }),
    ).toMatchObject({ success: false, code: 'NOT_FOUND' });
  });

  it('reports a missing Puppeteer page surface as PREREQUISITE', async () => {
    const harness = createHarness({ raw: {} });
    const payload = await callServiceWorkers(harness.ctx, { action: 'list' });
    expect(payload).toMatchObject({ success: false, code: 'PREREQUISITE' });
  });

  it('reports a vanished worker as NOT_FOUND', async () => {
    const harness = createHarness();
    await callServiceWorkers(harness.ctx, { action: 'list' });
    harness.targets.length = 1;

    const payload = await callServiceWorkers(harness.ctx, {
      action: 'console',
      serviceWorkerId: 'sw-1',
    });
    expect(payload).toMatchObject({ success: false, code: 'NOT_FOUND' });
  });
});

describe('devtools_evaluate_script with serviceWorkerId', () => {
  it('routes to the worker monitor and ignores page-only options', async () => {
    const harness = createHarness();
    await callServiceWorkers(harness.ctx, { action: 'list' });

    const payload = await callEvaluateScript(harness.ctx, {
      function: '() => 7',
      serviceWorkerId: 'sw-1',
      dialogAction: 'dismiss',
      waitForStableDom: true,
    });
    expect(payload['success']).toBe(true);
    expect(payload['serviceWorkerId']).toBe('sw-1');
    expect(payload['result']).toBe('(() => 7)()');

    const child = harness.attached.get('cdp:sw-a');
    expect(child?.send).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: '(() => 7)()',
      awaitPromise: true,
      returnByValue: true,
    });
    expect(child?.send).not.toHaveBeenCalledWith('Page.enable');
  });

  it('evaluates script-format source verbatim in the worker', async () => {
    const harness = createHarness();
    await callServiceWorkers(harness.ctx, { action: 'list' });

    await callEvaluateScript(harness.ctx, {
      function: 'const answer = 42; answer',
      format: 'script',
      serviceWorkerId: 'sw-1',
    });

    const child = harness.attached.get('cdp:sw-a');
    expect(child?.send).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: 'const answer = 42; answer',
      awaitPromise: true,
      returnByValue: true,
    });
  });

  it('rejects uid args when a service worker target is selected', async () => {
    const harness = createHarness();
    await callServiceWorkers(harness.ctx, { action: 'list' });

    const payload = await callEvaluateScript(harness.ctx, {
      function: '(el) => el.innerText',
      args: ['node-1'],
      serviceWorkerId: 'sw-1',
    });
    expect(payload).toMatchObject({ success: false, code: 'VALIDATION' });

    expect(harness.attached.size).toBe(0);
  });

  it('writes worker evaluation results to filePath', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sw-script-'));
    try {
      const filePath = join(directory, 'worker-result.json');
      const harness = createHarness({
        childHandler: (method) =>
          method === 'Runtime.evaluate' ? { result: { value: [1, 2, 3] } } : {},
      });
      await callServiceWorkers(harness.ctx, { action: 'list' });

      const payload = await callEvaluateScript(harness.ctx, {
        function: '() => [1, 2, 3]',
        serviceWorkerId: 'sw-1',
        filePath,
      });
      expect(payload['serviceWorkerId']).toBe('sw-1');
      expect(payload['filePath']).toBe(filePath);
      expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual([1, 2, 3]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps existing page evaluation behavior when no worker id is given', async () => {
    const pageSession = createFakeSession('page-session', (method, params) => {
      if (method === 'Runtime.evaluate') {
        const expression = String(params?.['expression'] ?? '');
        if (expression === 'globalThis') return { result: { objectId: 'global-1' } };
        return { result: { value: 'page-value' } };
      }
      if (method === 'Runtime.callFunctionOn') return { result: { value: 'page-value' } };
      return {};
    });
    const harness = createHarness();
    harness.page.createCDPSession = async () =>
      pageSession.session as unknown as DevtoolsCdpSession;

    const payload = await callEvaluateScript(harness.ctx, {
      function: '() => "page-value"',
      format: 'function',
      waitForStableDom: false,
    });
    expect(payload['success']).toBe(true);
    expect(payload['result']).toBe('page-value');
    expect(pageSession.send).toHaveBeenCalledWith('Page.enable');
    expect(pageSession.send).toHaveBeenCalledWith('Runtime.callFunctionOn', expect.anything());
  });
});
