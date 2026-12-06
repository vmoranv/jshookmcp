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
  objectId?: string;
  count?: number;
  detailLimit?: number;
  detailsAvailable?: number;
  detailsFetched?: number;
  detailsTruncated?: boolean;
  listeners?: Array<{
    type: string;
    useCapture: boolean;
    handler?: { type?: string; objectId?: string };
    originalHandler?: { type?: string; objectId?: string };
    handlerSource?: string;
    handlerSourceError?: string;
    functionLocation?: { scriptId: string; lineNumber: number; columnNumber: number } | null;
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
        // Real DOMSnapshot documents carry parallel arrays per document
        // (parentIndex/nodeType/nodeName/...), never a `.values` list.
        documents: [
          {
            nodes: {
              parentIndex: [-1, 0, 1],
              nodeType: [9, 1, 3],
              nodeName: ['#document', 'HTML', '#text'],
              backendNodeId: [1, 2, 3],
            },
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

  it('counts nodes from the parallel arrays of each document', async () => {
    const fake = createFakeSession(async () => ({
      documents: [
        { nodes: { parentIndex: [-1, 0], nodeType: [9, 1] }, layout: { nodes: [] } },
        { nodes: { parentIndex: [-1], nodeType: [9] }, layout: { nodes: [] } },
      ],
      strings: [],
    }));
    const { ctx } = createContext(fake.session);

    const payload = await call<SnapshotPayload>(handleDevtoolsDomSnapshot, ctx, {});
    expect(payload.success).toBe(true);
    expect(payload.documentCount).toBe(2);
    expect(payload.nodeCount).toBe(3);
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

  it('resolves a selector to an objectId and returns shaped listeners', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'DOM.getDocument') {
        return { root: { nodeId: 1 } };
      }
      if (method === 'DOM.querySelector') {
        return { nodeId: 7 };
      }
      if (method === 'DOM.resolveNode') {
        return { object: { objectId: 'node-7' } };
      }
      if (method === 'DOMDebugger.getEventListeners') {
        return {
          listeners: [
            {
              type: 'click',
              useCapture: true,
              handler: { type: 'function', objectId: 'h1' },
              originalHandler: { type: 'function', objectId: 'o1' },
            },
            { type: 'mouseover', useCapture: false },
          ],
        };
      }
      if (method === 'Runtime.getProperties') {
        // [[FunctionLocation]] lives in internalProperties, not top level.
        return {
          result: [],
          internalProperties: [
            {
              name: '[[FunctionLocation]]',
              value: {
                type: 'object',
                value: { scriptId: '9', lineNumber: 10, columnNumber: 20 },
              },
            },
          ],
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
    expect(payload.objectId).toBe('node-7');
    expect(payload.count).toBe(2);
    // getEventListeners must receive objectId — nodeId is not a valid param.
    const listenersCall = fake.send.mock.calls.find(
      (invocation) => invocation[0] === 'DOMDebugger.getEventListeners',
    );
    expect(asParams(listenersCall?.[1]).objectId).toBe('node-7');
    expect(asParams(listenersCall?.[1]).nodeId).toBeUndefined();
    expect(payload.listeners?.[0]?.type).toBe('click');
    expect(payload.listeners?.[0]?.handler?.objectId).toBe('h1');
    expect(payload.listeners?.[0]?.originalHandler?.objectId).toBe('o1');
    expect(payload.listeners?.[0]?.functionLocation).toEqual({
      scriptId: '9',
      lineNumber: 10,
      columnNumber: 20,
    });
    expect(payload.listeners?.[1]?.type).toBe('mouseover');
    expect(payload.listeners?.[1]?.functionLocation).toBeUndefined();
    expect(fake.detach).toHaveBeenCalledTimes(1);
  });

  it('keeps the handler summary when only handler (no originalHandler) is returned', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 7 };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'node-7' } };
      if (method === 'DOMDebugger.getEventListeners') {
        return { listeners: [{ type: 'input', useCapture: false, handler: { objectId: 'h9' } }] };
      }
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call<ListenersPayload>(handleDevtoolsGetEventListeners, ctx, {
      selector: '#input',
    });

    expect(payload.success).toBe(true);
    expect(payload.listeners?.[0]?.handler?.objectId).toBe('h9');
    expect(payload.listeners?.[0]?.originalHandler).toBeUndefined();
  });

  it('resolves an accessibility uid through the backend-node bridge', async () => {
    const fake = createFakeSession(async (method) => {
      // DOM.pushNodesByBackendIdsToFrontend operates on "the current document",
      // so the bridge must ask for one first on the fresh ephemeral session.
      if (method === 'DOM.getDocument') {
        return { root: { nodeId: 1 } };
      }
      if (method === 'DOM.pushNodesByBackendIdsToFrontend') {
        return { nodeIds: [42] };
      }
      if (method === 'DOM.resolveNode') {
        return { object: { objectId: 'node-42' } };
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
    expect(payload.objectId).toBe('node-42');
    expect(payload.count).toBe(0);

    const methods = fake.send.mock.calls.map((invocation) => invocation[0]);
    expect(methods.indexOf('DOM.getDocument')).toBeGreaterThanOrEqual(0);
    expect(methods.indexOf('DOM.getDocument')).toBeLessThan(
      methods.indexOf('DOM.pushNodesByBackendIdsToFrontend'),
    );
    // Without an objectGroup the listener handlers are dropped as ephemeral.
    const resolveCall = fake.send.mock.calls.find(
      (invocation) => invocation[0] === 'DOM.resolveNode',
    );
    expect(typeof asParams(resolveCall?.[1]).objectGroup).toBe('string');
    expect(String(asParams(resolveCall?.[1]).objectGroup).length).toBeGreaterThan(0);
  });

  it('asks for the document before bridging a backendNodeId too', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.pushNodesByBackendIdsToFrontend') return { nodeIds: [99] };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'node-99' } };
      if (method === 'DOMDebugger.getEventListeners') return { listeners: [] };
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call<ListenersPayload>(handleDevtoolsGetEventListeners, ctx, {
      backendNodeId: 555,
    });

    expect(payload.success).toBe(true);
    expect(payload.nodeId).toBe(99);
    const methods = fake.send.mock.calls.map((invocation) => invocation[0]);
    // indexOf() is -1 for a missing call, and -1 < 0 would satisfy the
    // ordering assertion without either method having run — pin presence first.
    const documentIndex = methods.indexOf('DOM.getDocument');
    const bridgeIndex = methods.indexOf('DOM.pushNodesByBackendIdsToFrontend');
    expect(documentIndex).toBeGreaterThanOrEqual(0);
    expect(bridgeIndex).toBeGreaterThanOrEqual(0);
    expect(documentIndex).toBeLessThan(bridgeIndex);
  });

  it('reports NOT_FOUND when CDP cannot expose a document root', async () => {
    const fake = createFakeSession();
    const { ctx, page } = createContext(fake.session);

    const payload = await call<ListenersPayload>(
      handleDevtoolsGetEventListeners,
      withUidMap(ctx, page),
      { uid: 'ax-1' },
    );

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
    // Never attempt the bridge without a document.
    expect(fake.send).toHaveBeenCalledWith('DOM.getDocument', { depth: 0 });
    expect(fake.send).not.toHaveBeenCalledWith(
      'DOM.pushNodesByBackendIdsToFrontend',
      expect.anything(),
    );
  });

  it('fails when the node cannot be resolved to a runtime object', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 7 };
      if (method === 'DOM.resolveNode') return { object: {} };
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call<ListenersPayload>(handleDevtoolsGetEventListeners, ctx, {
      selector: '#gone',
    });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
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

  it('limits optional listener details while preserving every summary', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 7 };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'node-7' } };
      if (method === 'DOMDebugger.getEventListeners') {
        return {
          listeners: [
            { type: 'click', useCapture: false, handler: { objectId: 'h1' } },
            { type: 'keydown', useCapture: false, handler: { objectId: 'h2' } },
            { type: 'submit', useCapture: false },
          ],
        };
      }
      if (method === 'Runtime.callFunctionOn') {
        return { result: { type: 'string', value: 'function () {}' } };
      }
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call<ListenersPayload>(handleDevtoolsGetEventListeners, ctx, {
      selector: '#submit',
      includeHandlerSource: true,
      detailLimit: 1,
    });

    expect(payload.success).toBe(true);
    expect(payload.count).toBe(3);
    expect(payload.listeners).toHaveLength(3);
    expect(payload.listeners?.[0]?.handlerSource).toBe('function () {}');
    expect(payload.listeners?.[1]?.handlerSource).toBeUndefined();
    expect(payload.listeners?.[2]?.type).toBe('submit');
    expect(payload.detailLimit).toBe(1);
    expect(payload.detailsAvailable).toBe(2);
    expect(payload.detailsFetched).toBe(1);
    expect(payload.detailsTruncated).toBe(true);
    expect(
      fake.send.mock.calls.filter((invocation) => invocation[0] === 'Runtime.callFunctionOn'),
    ).toHaveLength(1);
  });

  it('rejects detail limits outside the supported range before opening CDP', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const payload = await call<ListenersPayload>(handleDevtoolsGetEventListeners, ctx, {
      selector: '#submit',
      detailLimit: 101,
    });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(fake.send).not.toHaveBeenCalled();
  });

  it('fetches handler source when includeHandlerSource is set and degrades softly', async () => {
    let callFunctionOnCount = 0;
    let sourceFunctionDeclaration: unknown;
    const fake = createFakeSession(async (method, params) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 7 };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'node-7' } };
      if (method === 'DOMDebugger.getEventListeners') {
        return {
          listeners: [
            { type: 'click', useCapture: false, handler: { objectId: 'h1' } },
            { type: 'keydown', useCapture: false, handler: { objectId: 'h2' } },
          ],
        };
      }
      if (method === 'Runtime.callFunctionOn') {
        callFunctionOnCount += 1;
        if (callFunctionOnCount === 1) {
          sourceFunctionDeclaration = asParams(params).functionDeclaration;
        }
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
    expect(payload.listeners?.[1]?.handlerSourceError).toContain('evaluate failed');
    // Page-controlled toString() must not be invoked from a read-only tool.
    expect(String(sourceFunctionDeclaration)).not.toContain('this.toString()');
    expect(String(sourceFunctionDeclaration)).toContain('Function.prototype.toString.call');
  });
});

/** Narrow helper for assertions on sent params. */
function asParams(params: unknown): Record<string, unknown> {
  return (params ?? {}) as Record<string, unknown>;
}
