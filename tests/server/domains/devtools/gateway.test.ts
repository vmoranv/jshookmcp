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
  code?: string;
  error?: string;
}

function createSession(send: DevtoolsCdpSession['send']): DevtoolsCdpSession {
  return {
    send,
    on: vi.fn(),
    detach: vi.fn(async () => undefined),
  };
}

function createPage(session: DevtoolsCdpSession): DevtoolsPage {
  return {
    url: () => TEST_URLS.root,
    createCDPSession: async () => session,
    evaluate: async () => undefined,
  };
}

function handlersWith(session: DevtoolsCdpSession) {
  return new DevtoolsToolHandlers({ getPage: async () => createPage(session) });
}

async function call(
  handlers: DevtoolsToolHandlers,
  args: Record<string, unknown>,
): Promise<Payload> {
  return parseJson<Payload>(getResponseText(await handlers.handleDevtoolsCdpSend(args)));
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
