/**
 * DOM deep-inspection handlers: DOMSnapshot.captureSnapshot and
 * DOMDebugger.getEventListeners. Both run on an ephemeral session (they are
 * pure reads) and address nodes the way the rest of the devtools domain does:
 * accessibility uid, backendNodeId, or CSS selector.
 */

import { ToolError } from '@errors/ToolError';
import { argBool, argNumber, argString, argStringArray } from '@server/domains/shared/parse-args';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import type { ToolArgs, ToolResponse } from '@server/types';
import type { DevtoolsCdpSession, DevtoolsContext, DevtoolsPage } from '../cdp';
import { asArray, asRecord, cdpError, readNumber, readString, withSession } from '../cdp';

interface HandlerSummary {
  type?: string;
  description?: string;
  className?: string;
  objectId?: string;
}

interface ListenerEntry {
  type: string;
  useCapture: boolean;
  passive?: boolean;
  once?: boolean;
  inline?: boolean;
  /** RemoteObject summary of the listener the page actually installed. */
  handler?: HandlerSummary;
  /** RemoteObject summary of the unbound original (wrappers only). */
  originalHandler?: HandlerSummary;
  handlerSource?: string;
  handlerSourceError?: string;
  functionLocation?: {
    scriptId: string;
    lineNumber: number;
    columnNumber: number;
  } | null;
}

async function sendCdp(
  session: DevtoolsCdpSession,
  method: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  try {
    return params === undefined ? await session.send(method) : await session.send(method, params);
  } catch (error) {
    throw cdpError(method, error);
  }
}

/**
 * Every ephemeral CDP session starts without a document: DOM.pushNodesByBackendIdsToFrontend
 * is documented as "Returns node ids of current document" and fails with
 * "Document needs to be requested first" unless DOM.getDocument ran on the same
 * session. Selector lookups always did this; the backend-node bridge did not.
 */
async function ensureDocumentRoot(session: DevtoolsCdpSession): Promise<number> {
  const document = asRecord(await sendCdp(session, 'DOM.getDocument', { depth: 0 }));
  const rootNodeId = readNumber(asRecord(document.root), 'nodeId');
  if (rootNodeId === undefined) {
    throw new ToolError('NOT_FOUND', 'CDP could not resolve the document root node.');
  }
  return rootNodeId;
}

/**
 * Resolve the target DOM nodeId the same way devtools_get_css_styles does:
 * uid -> backendNodeId -> DOM.pushNodesByBackendIdsToFrontend; selector ->
 * DOM.getDocument + DOM.querySelector.
 */
async function resolveTargetNodeId(
  ctx: DevtoolsContext,
  session: DevtoolsCdpSession,
  page: DevtoolsPage,
  args: ToolArgs,
): Promise<number> {
  const uid = argString(args, 'uid')?.trim();
  const selector = argString(args, 'selector')?.trim();
  const backendNodeId = argNumber(args, 'backendNodeId');

  if (uid !== undefined && uid !== '') {
    const mapped = ctx.state.uidMaps.get(page)?.get(uid);
    if (mapped === undefined) {
      throw new ToolError('NOT_FOUND', `Accessibility uid "${uid}" is not known on this page.`, {
        details: { uid },
      });
    }
    // Ask for the document before the backend-node bridge; see ensureDocumentRoot.
    await ensureDocumentRoot(session);
    const result = asRecord(
      await sendCdp(session, 'DOM.pushNodesByBackendIdsToFrontend', {
        backendNodeIds: [mapped],
      }),
    );
    const nodeId = asArray(result.nodeIds)[0];
    const resolved = typeof nodeId === 'number' && Number.isInteger(nodeId) ? nodeId : undefined;
    if (resolved === undefined || resolved === 0) {
      throw new ToolError('NOT_FOUND', `CDP could not resolve uid "${uid}" to a DOM node.`, {
        details: { uid, backendNodeId: mapped },
      });
    }
    return resolved;
  }

  if (backendNodeId !== undefined) {
    if (!Number.isInteger(backendNodeId) || backendNodeId < 1) {
      throw new ToolError('VALIDATION', 'backendNodeId must be a positive integer.');
    }
    await ensureDocumentRoot(session);
    const result = asRecord(
      await sendCdp(session, 'DOM.pushNodesByBackendIdsToFrontend', {
        backendNodeIds: [backendNodeId],
      }),
    );
    const nodeId = asArray(result.nodeIds)[0];
    const resolved = typeof nodeId === 'number' && Number.isInteger(nodeId) ? nodeId : undefined;
    if (resolved === undefined || resolved === 0) {
      throw new ToolError('NOT_FOUND', `CDP could not resolve backendNodeId ${backendNodeId}.`, {
        details: { backendNodeId },
      });
    }
    return resolved;
  }

  if (selector === undefined || selector === '') {
    throw new ToolError('VALIDATION', 'Provide one of "uid", "backendNodeId" or "selector".');
  }

  const rootNodeId = await ensureDocumentRoot(session);
  const queried = asRecord(
    await sendCdp(session, 'DOM.querySelector', { nodeId: rootNodeId, selector }),
  );
  const nodeId = readNumber(queried, 'nodeId');
  if (nodeId === undefined || nodeId === 0) {
    throw new ToolError('NOT_FOUND', `No element matches selector "${selector}".`, {
      details: { selector },
    });
  }
  return nodeId;
}

/**
 * DOMSnapshot.CaptureSnapshot nodes are parallel arrays (`nodeType`,
 * `parentIndex`, `nodeName`, `nodeValue`, `backendNodeId`, ...) — there is no
 * `.values` list. Each document contributes one entry per parallel-array slot.
 */
function snapshotNodeCount(doc: Record<string, unknown>): number {
  const nodes = asRecord(doc.nodes ?? {});
  const parentIndex = asArray(nodes.parentIndex).length;
  if (parentIndex > 0) return parentIndex;
  return asArray(nodes.nodeType).length;
}

/* ── devtools_dom_snapshot ──────────────────────────────────────────────── */

export async function handleDevtoolsDomSnapshot(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const computedStyles = argStringArray(args, 'computedStyles')
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    const includePaintOrder = argBool(args, 'includePaintOrder', false);
    const includeDOMRects = argBool(args, 'includeDOMRects', false);

    return withSession(ctx.deps, async (session) => {
      const params: Record<string, unknown> = {
        computedStyles,
        includePaintOrder,
        includeDOMRects,
      };
      const snapshot = asRecord(await sendCdp(session, 'DOMSnapshot.captureSnapshot', params));
      const documents = asArray(snapshot.documents).map((doc) => asRecord(doc));
      const strings = asArray(snapshot.strings);

      return {
        nodeCount: documents.reduce((sum: number, doc) => sum + snapshotNodeCount(doc), 0),
        documentCount: documents.length,
        stringTableSize: strings.length,
        layoutTreeNodeCount: documents.reduce(
          (sum: number, doc) => sum + asArray(asRecord(doc.layout ?? {}).nodes ?? []).length,
          0,
        ),
        snapshot,
        ...(computedStyles.length > 0 ? { computedStyles } : {}),
      };
    });
  });
}

/* ── devtools_get_event_listeners ───────────────────────────────────────── */

function summarizeHandler(value: unknown): HandlerSummary | undefined {
  const record = asRecord(value);
  const type = readString(record, 'type');
  const className = readString(record, 'className');
  const objectId = readString(record, 'objectId');
  const description = readString(record, 'description');
  if (type === undefined && className === undefined && objectId === undefined) {
    return undefined;
  }
  return {
    ...(type !== undefined ? { type } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(className !== undefined ? { className } : {}),
    ...(objectId !== undefined ? { objectId } : {}),
  };
}

function toListenerEntry(raw: unknown): ListenerEntry {
  const record = asRecord(raw);
  const entry: ListenerEntry = {
    type: readString(record, 'type') ?? 'unknown',
    useCapture: record['useCapture'] === true,
  };
  const passive = record['passive'];
  if (passive === true) entry.passive = true;
  const once = record['once'];
  if (once === true) entry.once = true;
  const inline = record['inline'];
  if (inline === true) entry.inline = true;

  // CDP returns both. `handler` is the listener the page installed (the bound
  // wrapper most event APIs create); `originalHandler` is the unbound original
  // and is only present when a wrapper exists. Reading only one of them loses
  // either the callable object id or the author's function.
  const handler = summarizeHandler(record['handler']);
  if (handler !== undefined) entry.handler = handler;
  const originalHandler = summarizeHandler(record['originalHandler']);
  if (originalHandler !== undefined) entry.originalHandler = originalHandler;
  return entry;
}

/**
 * [[FunctionLocation]] lives in Runtime.getProperties' `internalProperties`
 * array (`{name: '[[FunctionLocation]]', value: {value: {scriptId, ...}}}`),
 * never on the property description itself.
 */
function functionLocationFrom(
  described: Record<string, unknown>,
): { scriptId: string; lineNumber: number; columnNumber: number } | undefined {
  for (const entry of asArray(described.internalProperties)) {
    const internal = asRecord(entry);
    if (readString(internal, 'name') !== '[[FunctionLocation]]') continue;
    const location = asRecord(asRecord(internal.value).value);
    const scriptId = readString(location, 'scriptId');
    const lineNumber = readNumber(location, 'lineNumber');
    const columnNumber = readNumber(location, 'columnNumber');
    if (scriptId === undefined || lineNumber === undefined || columnNumber === undefined) {
      return undefined;
    }
    return { scriptId, lineNumber, columnNumber };
  }
  return undefined;
}

/** Object group for the resolved node; see resolveObjectId. */
const EVENT_LISTENER_OBJECT_GROUP = 'jshook-event-listeners';

/**
 * Node address -> objectId. DOMDebugger.getEventListeners only accepts
 * `objectId` (Runtime.RemoteObjectId); the node ids resolved above are
 * DOM.NodeId values and must be bridged through DOM.resolveNode first.
 *
 * `objectGroup` is load-bearing: without one the Runtime marks the object as
 * ephemeral and DOMDebugger.getEventListeners drops `handler` / `originalHandler`
 * from every listener it returns, so includeLocation and includeHandlerSource
 * silently have nothing to work on. The group also lets the whole set be
 * released together; the session detach in withSession does that implicitly.
 */
async function resolveObjectId(
  session: DevtoolsCdpSession,
  nodeId: number,
): Promise<string | undefined> {
  const resolved = asRecord(
    await sendCdp(session, 'DOM.resolveNode', {
      nodeId,
      objectGroup: EVENT_LISTENER_OBJECT_GROUP,
    }),
  );
  return readString(asRecord(resolved.object), 'objectId');
}

export async function handleDevtoolsGetEventListeners(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const depth = argNumber(args, 'depth');
    const pierce = argBool(args, 'pierce', false);
    const includeLocation = argBool(args, 'includeLocation', false);
    const includeHandlerSource = argBool(args, 'includeHandlerSource', false);
    const detailLimit = argNumber(args, 'detailLimit') ?? 20;
    if (!Number.isInteger(detailLimit) || detailLimit < 0 || detailLimit > 100) {
      throw new ToolError('VALIDATION', 'detailLimit must be an integer between 0 and 100');
    }

    return withSession(ctx.deps, async (session, page) => {
      const nodeId = await resolveTargetNodeId(ctx, session, page, args);
      const objectId = await resolveObjectId(session, nodeId);
      if (objectId === undefined) {
        throw new ToolError('NOT_FOUND', `CDP could not resolve nodeId ${nodeId} to an object.`, {
          details: { nodeId },
        });
      }

      const params: Record<string, unknown> = { objectId, pierce };
      if (depth !== undefined) params['depth'] = depth;

      const result = asRecord(await sendCdp(session, 'DOMDebugger.getEventListeners', params));
      const rawListeners = asArray(result.listeners);

      const listeners: ListenerEntry[] = [];
      let detailsAvailable = 0;
      let detailsFetched = 0;
      const detailsRequested = includeLocation || includeHandlerSource;
      for (const raw of rawListeners) {
        const entry = toListenerEntry(raw);
        const handlerObjectId = entry.handler?.objectId ?? entry.originalHandler?.objectId;
        if (handlerObjectId === undefined) {
          listeners.push(entry);
          continue;
        }
        detailsAvailable += 1;
        if (!detailsRequested || detailsFetched >= detailLimit) {
          listeners.push(entry);
          continue;
        }

        detailsFetched += 1;
        if (includeLocation) {
          const described = asRecord(
            await sendCdp(session, 'Runtime.getProperties', {
              objectId: handlerObjectId,
              generatePreview: false,
              ownProperties: false,
            }),
          );
          entry.functionLocation = functionLocationFrom(described) ?? null;
        }

        if (includeHandlerSource) {
          try {
            const source = await sendCdp(session, 'Runtime.callFunctionOn', {
              objectId: handlerObjectId,
              // Function.prototype.toString.call(this), not this.toString(): the
              // page can override a listener's own toString and we must not run
              // page-controlled code from a read-only inspection tool.
              functionDeclaration: 'function() { return Function.prototype.toString.call(this); }',
              returnByValue: true,
            });
            const value = asRecord(source).result;
            const text = readString(asRecord(value), 'value');
            if (text !== undefined) entry.handlerSource = text;
          } catch (error) {
            entry.handlerSourceError =
              error instanceof Error ? error.message : 'handler source unavailable';
          }
        }
        listeners.push(entry);
      }

      return {
        nodeId,
        objectId,
        count: listeners.length,
        listeners,
        detailLimit,
        detailsAvailable,
        detailsFetched,
        detailsTruncated: detailsRequested && detailsAvailable > detailsFetched,
      };
    });
  });
}
