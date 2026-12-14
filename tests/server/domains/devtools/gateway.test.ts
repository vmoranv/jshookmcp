import { describe, expect, it, vi } from 'vitest';
import { DevtoolsToolHandlers } from '@server/domains/devtools/handlers';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';
import type { DevtoolsCdpSession, DevtoolsPage } from '@server/domains/devtools/cdp';

interface Payload {
  success: boolean;
  method?: string;
  domain?: string;
  destructive?: boolean;
  result?: unknown;
  scope?: 'page' | 'browser';
  protocolVersion?: unknown;
  domains?: unknown[];
  code?: string;
  error?: string;
  events?: string[];
  durationMs?: number;
  count?: number;
  dropped?: number;
  truncated?: boolean;
  collected?: Array<{ event: string; params: unknown }>;
}

function createSession(send: DevtoolsCdpSession['send']): DevtoolsCdpSession {
  return {
    send,
    on: vi.fn(),
    detach: vi.fn(async () => undefined),
  };
}

/** Session whose `on` records listeners so a test can fire them by hand. */
function createEventSession(send: DevtoolsCdpSession['send'] = vi.fn(async () => ({}))) {
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  const session: DevtoolsCdpSession & {
    fire(event: string, payload: unknown): void;
    offCalls: Array<[string, unknown]>;
  } = {
    send,
    on: vi.fn((event: string, listener: (payload: unknown) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    }),
    off: vi.fn((event: string, listener: (payload: unknown) => void) => {
      session.offCalls.push([event, listener]);
    }),
    detach: vi.fn(async () => undefined),
    offCalls: [],
    fire: (event, payload) => {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
  };
  return session;
}

function createPage(
  session: DevtoolsCdpSession,
  browserSession?: DevtoolsCdpSession,
  wsEndpoint?: string,
): DevtoolsPage {
  const browser =
    browserSession === undefined && wsEndpoint === undefined
      ? undefined
      : () => ({
          ...(wsEndpoint === undefined ? {} : { wsEndpoint: () => wsEndpoint }),
          ...(browserSession === undefined
            ? {}
            : { target: () => ({ createCDPSession: async () => browserSession }) }),
        });
  return {
    url: () => TEST_URLS.root,
    createCDPSession: async () => session,
    evaluate: async () => undefined,
    ...(browser === undefined ? {} : { browser }),
  };
}

function handlersWith(
  session: DevtoolsCdpSession,
  browserSession?: DevtoolsCdpSession,
  wsEndpoint?: string,
) {
  return new DevtoolsToolHandlers({
    getPage: async () => createPage(session, browserSession, wsEndpoint),
  });
}

async function call(
  handlers: DevtoolsToolHandlers,
  args: Record<string, unknown>,
): Promise<Payload> {
  return parseJson<Payload>(getResponseText(await handlers.handleDevtoolsCdpSend(args)));
}

async function callProtocol(
  handlers: DevtoolsToolHandlers,
  args: Record<string, unknown>,
): Promise<Payload> {
  return parseJson<Payload>(getResponseText(await handlers.handleDevtoolsCdpProtocol(args)));
}

async function callSubscribe(
  handlers: DevtoolsToolHandlers,
  args: Record<string, unknown>,
): Promise<Payload> {
  return parseJson<Payload>(getResponseText(await handlers.handleDevtoolsCdpSubscribe(args)));
}

describe('devtools_cdp_send', () => {
  it('forwards allowlisted read-only methods and returns the CDP result', async () => {
    const send = vi.fn(async () => ({ nodes: [{ nodeId: 1 }] }));
    const session = createSession(send);
    const handlers = handlersWith(session);

    const payload = await call(handlers, {
      method: 'Accessibility.getFullAXTree',
      params: { depth: 2 },
    });

    expect(payload.success).toBe(true);
    expect(payload.method).toBe('Accessibility.getFullAXTree');
    expect(payload.domain).toBe('Accessibility');
    expect(payload.destructive).toBe(false);
    expect(payload.result).toEqual({ nodes: [{ nodeId: 1 }] });
    expect(send).toHaveBeenCalledWith('Accessibility.getFullAXTree', { depth: 2 });
    expect(session.detach).toHaveBeenCalled();
  });

  it('sends browser-scoped protocol methods through the browser target', async () => {
    const pageSend = vi.fn(async () => ({}));
    const browserSend = vi.fn(async () => ({ product: 'Chrome/135.0.0.0' }));
    const pageSession = createSession(pageSend);
    const browserSession = createSession(browserSend);
    const handlers = handlersWith(pageSession, browserSession);

    const payload = await call(handlers, {
      method: 'Browser.getVersion',
    });

    expect(payload.success).toBe(true);
    expect(payload.scope).toBe('browser');
    expect(payload.result).toEqual({ product: 'Chrome/135.0.0.0' });
    expect(browserSend).toHaveBeenCalledWith('Browser.getVersion', {});
    expect(pageSend).not.toHaveBeenCalled();
    expect(browserSession.detach).toHaveBeenCalled();
    expect(pageSession.detach).not.toHaveBeenCalled();
  });

  it('rejects browser scope when the page has no browser-level target', async () => {
    const handlers = handlersWith(createSession(vi.fn()));

    const payload = await call(handlers, {
      method: 'Browser.getVersion',
      scope: 'browser',
    });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('PREREQUISITE');
  });

  it('rejects page scope for browser-only protocol domains', async () => {
    const getPage = vi.fn();
    const handlers = new DevtoolsToolHandlers({ getPage });

    const payload = await call(handlers, {
      method: 'Target.getTargets',
      scope: 'page',
    });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(getPage).not.toHaveBeenCalled();
  });

  it('rejects invalid timeout values before opening a CDP session', async () => {
    const getPage = vi.fn();
    const handlers = new DevtoolsToolHandlers({ getPage });

    for (const timeoutMs of [99, 120001, 15000.5, '15000']) {
      const payload = await call(handlers, {
        method: 'Page.getFrameTree',
        timeoutMs,
      });

      expect(payload.success).toBe(false);
      expect(payload.code).toBe('VALIDATION');
    }

    expect(getPage).not.toHaveBeenCalled();
  });

  it('accepts timeout boundary values', async () => {
    const session = createSession(vi.fn(async () => ({})));
    const handlers = handlersWith(session);

    for (const timeoutMs of [100, 120000]) {
      const payload = await call(handlers, {
        method: 'Page.getFrameTree',
        timeoutMs,
      });
      expect(payload.success).toBe(true);
    }

    expect(session.detach).toHaveBeenCalledTimes(2);
  });

  it('rejects methods outside the allowlist', async () => {
    const handlers = handlersWith(createSession(vi.fn()));

    const payload = await call(handlers, { method: 'DOM.removeNode' });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('PERMISSION');
  });

  it('treats Runtime and HeapProfiler as raw passthrough domains', async () => {
    const send = vi.fn(async () => ({ result: { type: 'object' } }));
    const handlers = handlersWith(createSession(send));

    const denied = await call(handlers, {
      method: 'Runtime.evaluate',
      params: { expression: '1 + 1' },
    });
    expect(denied.success).toBe(false);
    expect(denied.code).toBe('PERMISSION');

    const allowed = await call(handlers, {
      method: 'Runtime.evaluate',
      params: { expression: '1 + 1' },
      allowDestructive: true,
    });
    expect(allowed.success).toBe(true);
    expect(allowed.destructive).toBe(true);
    expect(send).toHaveBeenCalledWith('Runtime.evaluate', { expression: '1 + 1' });

    const peek = await call(handlers, {
      method: 'HeapProfiler.getHeapObjectId',
      params: { objectId: '1' },
    });
    expect(peek.success).toBe(true);
    expect(peek.destructive).toBe(false);

    const future = await call(handlers, {
      method: 'HeapProfiler.futureMethod',
      allowDestructive: true,
    });
    expect(future.success).toBe(true);
    expect(future.destructive).toBe(true);
  });

  it('requires allowDestructive for state-changing methods', async () => {
    const send = vi.fn(async () => ({}));
    const handlers = handlersWith(createSession(send));

    const denied = await call(handlers, { method: 'Network.clearBrowserCookies' });
    expect(denied.success).toBe(false);
    expect(denied.code).toBe('PERMISSION');
    expect(send).not.toHaveBeenCalled();

    const allowed = await call(handlers, {
      method: 'Network.clearBrowserCookies',
      allowDestructive: true,
    });
    expect(allowed.success).toBe(true);
    expect(allowed.destructive).toBe(true);
    expect(send).toHaveBeenCalledWith('Network.clearBrowserCookies', {});
  });

  it('rejects malformed method names before touching the page', async () => {
    const getPage = vi.fn();
    const handlers = new DevtoolsToolHandlers({ getPage });

    const payload = await call(handlers, { method: 'Accessibility getFullAXTree' });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(getPage).not.toHaveBeenCalled();
  });

  it('detaches the session when the CDP call rejects', async () => {
    const session = createSession(async () => {
      throw new Error('session closed');
    });
    const handlers = handlersWith(session);

    const payload = await call(handlers, { method: 'Page.getFrameTree' });

    expect(payload.success).toBe(false);
    expect(session.detach).toHaveBeenCalled();
  });
});

describe('devtools_cdp_protocol', () => {
  it('lists live CDP domains and returns full definitions by domain', async () => {
    const protocol = {
      version: { major: '1', minor: '3' },
      domains: [
        {
          domain: 'Network',
          version: '1.3',
          commands: [{ name: 'enable', parameters: [{ name: 'maxTotalBufferSize' }] }],
          events: [{ name: 'requestWillBeSent' }],
          types: [{ id: 'RequestId', type: 'string' }],
        },
        {
          domain: 'Runtime',
          version: '1.3',
          commands: [{ name: 'evaluate' }],
          events: [],
          types: [],
        },
      ],
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(protocol)));
    vi.stubGlobal('fetch', fetchMock);
    const handlers = handlersWith(
      createSession(vi.fn()),
      undefined,
      'ws://127.0.0.1:9222/devtools/browser/test',
    );

    try {
      const summary = await callProtocol(handlers, {});
      expect(summary.success).toBe(true);
      expect(summary.protocolVersion).toEqual({ major: '1', minor: '3' });
      expect(summary.domains).toEqual([
        {
          domain: 'Network',
          version: '1.3',
          deprecated: false,
          commandNames: ['enable'],
          eventNames: ['requestWillBeSent'],
        },
        {
          domain: 'Runtime',
          version: '1.3',
          deprecated: false,
          commandNames: ['evaluate'],
          eventNames: [],
        },
      ]);

      const selected = await callProtocol(handlers, { domain: 'Network' });
      expect(selected.success).toBe(true);
      expect(selected.domain).toEqual(protocol.domains[0]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects a protocol schema larger than the response limit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { headers: { 'content-length': '8388609' } })),
    );
    const handlers = handlersWith(
      createSession(vi.fn()),
      undefined,
      'ws://127.0.0.1:9222/devtools/browser/test',
    );

    try {
      const payload = await callProtocol(handlers, {});
      expect(payload.success).toBe(false);
      expect(payload.code).toBe('RUNTIME');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('requires a browser WebSocket endpoint for live protocol discovery', async () => {
    const handlers = handlersWith(createSession(vi.fn()));

    const payload = await callProtocol(handlers, {});

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('PREREQUISITE');
  });
});

describe('devtools_cdp_subscribe', () => {
  it('collects raw events verbatim for the window and detaches listeners', async () => {
    const session = createEventSession();
    const handlers = handlersWith(session);

    const pending = callSubscribe(handlers, {
      events: ['Network.requestWillBeSent'],
      durationMs: 60,
    });
    await vi.waitFor(() => expect(session.on).toHaveBeenCalled());
    session.fire('Network.requestWillBeSent', { requestId: '1', request: { url: TEST_URLS.root } });

    const payload = await pending;
    expect(payload.success).toBe(true);
    expect(payload.count).toBe(1);
    expect(payload.dropped).toBe(0);
    expect(payload.truncated).toBe(false);
    expect(payload.collected).toEqual([
      {
        event: 'Network.requestWillBeSent',
        params: { requestId: '1', request: { url: TEST_URLS.root } },
      },
    ]);
    expect(session.offCalls).toHaveLength(1);
    expect(session.detach).toHaveBeenCalled();
  });

  it('runs enableMethod before collecting', async () => {
    const send = vi.fn(async () => ({}));
    const session = createEventSession(send);
    const handlers = handlersWith(session);

    await callSubscribe(handlers, {
      events: ['Network.responseReceived'],
      enableMethod: 'Network.enable',
      durationMs: 50,
    });

    expect(send).toHaveBeenCalledWith('Network.enable');
  });

  it('rejects destructive enable methods before opening a session', async () => {
    const getPage = vi.fn();
    const handlers = new DevtoolsToolHandlers({ getPage });

    for (const enableMethod of [
      'Browser.close',
      'Network.clearBrowserCookies',
      'Runtime.evaluate',
    ]) {
      const payload = await callSubscribe(handlers, {
        events: ['Network.requestWillBeSent'],
        enableMethod,
        durationMs: 50,
      });
      expect(payload.success).toBe(false);
      expect(payload.code).toBe('PERMISSION');
    }
    expect(getPage).not.toHaveBeenCalled();
  });

  it('cleans up listeners and the session when enabling times out', async () => {
    vi.useFakeTimers();
    try {
      const session = createEventSession(vi.fn(() => new Promise(() => {})));
      const pending = callSubscribe(handlersWith(session), {
        events: ['Network.requestWillBeSent'],
        enableMethod: 'Network.enable',
        durationMs: 50,
      });
      await vi.advanceTimersByTimeAsync(15_000);
      const payload = await pending;
      expect(payload.success).toBe(false);
      expect(payload.code).toBe('TIMEOUT');
      expect(session.offCalls).toHaveLength(1);
      expect(session.detach).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts events past the limit as dropped instead of retaining them', async () => {
    const session = createEventSession();
    const handlers = handlersWith(session);

    const pending = callSubscribe(handlers, {
      events: ['Runtime.consoleAPICalled'],
      durationMs: 60,
      limit: 2,
    });
    await vi.waitFor(() => expect(session.on).toHaveBeenCalled());
    for (let i = 0; i < 5; i += 1) session.fire('Runtime.consoleAPICalled', { index: i });

    const payload = await pending;
    expect(payload.count).toBe(2);
    expect(payload.dropped).toBe(3);
    expect(payload.truncated).toBe(true);
  });

  it('rejects malformed event names before opening a session', async () => {
    const getPage = vi.fn();
    const handlers = new DevtoolsToolHandlers({ getPage });

    const payload = await callSubscribe(handlers, { events: ['Network requestWillBeSent'] });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(getPage).not.toHaveBeenCalled();
  });

  it('rejects an empty event list and out-of-range windows', async () => {
    const getPage = vi.fn();
    const handlers = new DevtoolsToolHandlers({ getPage });

    for (const args of [
      { events: [] },
      { events: ['Page.loadEventFired'], durationMs: 10 },
      { events: ['Page.loadEventFired'], durationMs: 60000 },
      { events: ['Page.loadEventFired'], limit: 0 },
    ]) {
      const payload = await callSubscribe(handlers, args);
      expect(payload.success).toBe(false);
      expect(payload.code).toBe('VALIDATION');
    }

    expect(getPage).not.toHaveBeenCalled();
  });
});
