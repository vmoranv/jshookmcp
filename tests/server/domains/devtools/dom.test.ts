import { describe, expect, it, vi } from 'vitest';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type {
  DevtoolsCdpSession,
  DevtoolsContext,
  DevtoolsPage,
} from '@server/domains/devtools/cdp';
import {
  handleDevtoolsDomSnapshot,
  handleDevtoolsGetEventListeners,
} from '@server/domains/devtools/handlers/dom';
import type { ToolResponse } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';

type SendHandler = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

interface FakeSession {
  readonly session: DevtoolsCdpSession;
  readonly send: ReturnType<typeof vi.fn>;
  readonly detach: ReturnType<typeof vi.fn>;
}

function createFakeSession(handler?: SendHandler): FakeSession {
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) =>
    handler ? handler(method, params) : {},
  );
  const detach = vi.fn(async () => undefined);
  const session: DevtoolsCdpSession = {
    send: (method, params) => (params === undefined ? send(method) : send(method, params)),
    on: () => undefined,
    off: () => undefined,
    detach: () => detach(),
  };
  return { session, send, detach };
}

function createContext(session: DevtoolsCdpSession): {
  ctx: DevtoolsContext;
  page: DevtoolsPage;
} {
  const page: DevtoolsPage = {
    url: () => TEST_URLS.root,
    createCDPSession: async () => session,
    evaluate: async () => undefined,
  };
  return { ctx: { deps: { getPage: async () => page }, state: createDevtoolsState() }, page };
}

async function call<T>(
  handler: (ctx: DevtoolsContext, args: Record<string, unknown>) => Promise<ToolResponse>,
  ctx: DevtoolsContext,
  args: Record<string, unknown> = {},
): Promise<T> {
  return parseJson<T>(getResponseText(await handler(ctx, args)));
}

interface BasePayload {
  success: boolean;
  code?: string;
  error?: string;
}

interface SnapshotPayload extends BasePayload {
  nodeCount?: number;
  documentCount?: number;
  stringTableSize?: number;
  layoutTreeNodeCount?: number;
  computedStyles?: string[];
}

interface ListenersPayload extends BasePayload {
  nodeId?: number;
  count?: number;
  listeners?: Array<{
    type: string;
    useCapture: boolean;
    handlerSource?: string;
    functionLocation?: { scriptId: string; lineNumber: number; columnNumber: number } | null;
    removeReason?: string;
  }>;
}

const uidMap = new Map<string, number>([['ax-1', 42]]);

function withUidMap(ctx: DevtoolsContext, page: DevtoolsPage): DevtoolsContext {
  ctx.state.uidMaps.set(page, uidMap);
  return ctx;
}

describe('devtools_dom_snapshot', () => {
  it('forwards the computed-style whitelist and summarises the snapshot', async () => {
    const fake = createFakeSession(async (method, params) => {
      expect(method).toBe('DOMSnapshot.captureSnapshot');
      expect(asParams(params).computedStyles).toEqual(['display', 'position']);
      expect(asParams(params).includePaintOrder).toBe(true);
      return {
        documents: [
          {
            nodes: { values: [1, 2, 3] },
            layout: { nodes: [{}, {}] },
          },
        ],
        strings: ['a', 'b', 'c', 'd'],
      };
    });
    const { ctx } = createContext(fake.session);

    const payload = await call<SnapshotPayload>(handleDevtoolsDomSnapshot, ctx, {
      computedStyles: ['display', 'position'],
      includePaintOrder: true,
    });

    expect(payload.success).toBe(true);
    expect(payload.nodeCount).toBe(3);
    expect(payload.documentCount).toBe(1);
    expect(payload.stringTableSize).toBe(4);
    expect(payload.layoutTreeNodeCount).toBe(2);
    expect(payload.computedStyles).toEqual(['display', 'position']);
    expect(fake.detach).toHaveBeenCalledTimes(1);
  });

  it('defaults paint order and DOM rects off', async () => {
    const fake = createFakeSession(async (_method, params) => {
      const p = asParams(params);
      expect(p.includePaintOrder).toBe(false);
      expect(p.includeDOMRects).toBe(false);
      expect(p.computedStyles).toEqual([]);
      return { documents: [], strings: [] };
    });
    const { ctx } = createContext(fake.session);

    const payload = await call<SnapshotPayload>(handleDevtoolsDomSnapshot, ctx, {});
    expect(payload.success).toBe(true);
    expect(payload.nodeCount).toBe(0);
  });
});

describe('devtools_get_event_listeners', () => {
  it('requires a node address', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const payload = await call<ListenersPayload>(handleDevtoolsGetEventListeners, ctx, {});
    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(fake.send).not.toHaveBeenCalled();
  });

  it('resolves a selector and returns shaped listeners', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'DOM.getDocument') {
        return { root: { nodeId: 1 } };
      }
      if (method === 'DOM.querySelector') {
        return { nodeId: 7 };
      }
      if (method === 'DOMDebugger.getEventListeners') {
        return {
          listeners: [
            {
              type: 'click',
              useCapture: true,
              originalHandler: { type: 'function', objectId: 'h1' },
            },
            { type: 'mouseover', useCapture: false },
          ],
        };
      }
      if (method === 'Runtime.getProperties') {
        return {
          '[[FunctionLocation]]': { scriptId: '9', lineNumber: 10, columnNumber: 20 },
        };
      }
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call<ListenersPayload>(handleDevtoolsGetEventListeners, ctx, {
      selector: '#submit',
      includeLocation: true,
    });

    expect(payload.success).toBe(true);
    expect(payload.nodeId).toBe(7);
    expect(payload.count).toBe(2);
    expect(payload.listeners?.[0]?.type).toBe('click');
    expect(payload.listeners?.[0]?.functionLocation).toEqual({
      scriptId: '9',
      lineNumber: 10,
      columnNumber: 20,
    });
    expect(payload.listeners?.[1]?.type).toBe('mouseover');
    expect(payload.listeners?.[1]?.functionLocation).toBeUndefined();
    expect(fake.detach).toHaveBeenCalledTimes(1);
  });

  it('resolves an accessibility uid through the backend-node bridge', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'DOM.pushNodesByBackendIdsToFrontend') {
        return { nodeIds: [42] };
      }
      if (method === 'DOMDebugger.getEventListeners') {
        return { listeners: [] };
      }
      return {};
    });
    const { ctx, page } = createContext(fake.session);

    const payload = await call<ListenersPayload>(
      handleDevtoolsGetEventListeners,
      withUidMap(ctx, page),
      { uid: 'ax-1' },
    );

    expect(payload.success).toBe(true);
    expect(payload.nodeId).toBe(42);
    expect(payload.count).toBe(0);
  });

  it('rejects an unknown uid without touching CDP', async () => {
    const fake = createFakeSession();
    const { ctx, page } = createContext(fake.session);

    const payload = await call<ListenersPayload>(
      handleDevtoolsGetEventListeners,
      withUidMap(ctx, page),
      { uid: 'ax-404' },
    );

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
    expect(fake.send).not.toHaveBeenCalled();
  });

  it('fetches handler source when includeHandlerSource is set and degrades softly', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 7 };
      if (method === 'DOMDebugger.getEventListeners') {
        return {
          listeners: [
            { type: 'click', useCapture: false, originalHandler: { objectId: 'h1' } },
            { type: 'keydown', useCapture: false, originalHandler: { objectId: 'h2' } },
          ],
        };
      }
      if (method === 'Runtime.callFunctionOn') {
        return { result: { type: 'string', value: 'function (e) { return e; }' } };
      }
      return {};
    });
    // Second call fails to simulate a runtime evaluation failure.
    let callFunctionOnCount = 0;
    fake.send.mockImplementation(async (method: string) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 7 };
      if (method === 'DOMDebugger.getEventListeners') {
        return {
          listeners: [
            { type: 'click', useCapture: false, originalHandler: { objectId: 'h1' } },
            { type: 'keydown', useCapture: false, originalHandler: { objectId: 'h2' } },
          ],
        };
      }
      if (method === 'Runtime.callFunctionOn') {
        callFunctionOnCount += 1;
        if (callFunctionOnCount >= 2) throw new Error('evaluate failed');
        return { result: { type: 'string', value: 'function (e) { return e; }' } };
      }
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call<ListenersPayload>(handleDevtoolsGetEventListeners, ctx, {
      selector: '#submit',
      includeHandlerSource: true,
    });

    expect(payload.success).toBe(true);
    expect(payload.listeners?.[0]?.handlerSource).toBe('function (e) { return e; }');
    expect(payload.listeners?.[1]?.removeReason).toContain('handler source unavailable');
  });
});

/** Narrow helper for assertions on sent params. */
function asParams(params: unknown): Record<string, unknown> {
  return (params ?? {}) as Record<string, unknown>;
}
