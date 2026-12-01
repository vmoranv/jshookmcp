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

interface ListenerEntry {
  type: string;
  useCapture: boolean;
  passive?: boolean;
  once?: boolean;
  inline?: boolean;
  originalHandler?: Record<string, unknown>;
  handlerSource?: string;
  functionLocation?: {
    scriptId: string;
    lineNumber: number;
    columnNumber: number;
  } | null;
  removeReason?: string;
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

  const document = asRecord(await sendCdp(session, 'DOM.getDocument', { depth: 0 }));
  const rootNodeId = readNumber(asRecord(document.root), 'nodeId');
  if (rootNodeId === undefined) {
    throw new ToolError('NOT_FOUND', 'CDP could not resolve the document root node.');
  }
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
        nodeCount: documents.reduce(
          (sum: number, doc) =>
            sum + asArray(asRecord(asRecord(doc.nodes ?? {}).values ?? [])).length,
          0,
        ),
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

  const originalHandler = asRecord(record.originalHandler);
  if (Object.keys(originalHandler).length > 0) {
    entry.originalHandler = {
      type: readString(originalHandler, 'type'),
      description: readString(originalHandler, 'description'),
      className: readString(originalHandler, 'className'),
      objectId: readString(originalHandler, 'objectId'),
    };
  }
  return entry;
}

function functionLocationFrom(
  record: Record<string, unknown>,
): { scriptId: string; lineNumber: number; columnNumber: number } | undefined {
  const location = asRecord(record['[[FunctionLocation]]']);
  const scriptId = readString(location, 'scriptId');
  const lineNumber = readNumber(location, 'lineNumber');
  const columnNumber = readNumber(location, 'columnNumber');
  if (scriptId === undefined || lineNumber === undefined || columnNumber === undefined) {
    return undefined;
  }
  return { scriptId, lineNumber, columnNumber };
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

    return withSession(ctx.deps, async (session, page) => {
      const nodeId = await resolveTargetNodeId(ctx, session, page, args);

      const params: Record<string, unknown> = { nodeId, depth: depth ?? 0, pierce };
      if (depth === undefined) delete params['depth'];

      const result = asRecord(await sendCdp(session, 'DOMDebugger.getEventListeners', params));
      const rawListeners = asArray(result.listeners);

      const listeners: ListenerEntry[] = [];
      for (const raw of rawListeners) {
        const entry = toListenerEntry(raw);
        const objectId = entry.originalHandler?.objectId;
        if (objectId === undefined) {
          listeners.push(entry);
          continue;
        }

        // Describe the handler to expose its [[FunctionLocation]] (and to get
        // a stable object id we can evaluate the source from). One round trip
        // per listener only when asked for.
        const described = asRecord(
          await sendCdp(session, 'Runtime.getProperties', {
            objectId,
            generatePreview: false,
            ownProperties: false,
          }),
        );
        const location = functionLocationFrom(described);
        if (includeLocation) entry.functionLocation = location ?? null;

        if (includeHandlerSource) {
          try {
            const source = await sendCdp(session, 'Runtime.callFunctionOn', {
              objectId,
              functionDeclaration: 'function() { return this.toString(); }',
              returnByValue: true,
            });
            const value = asRecord(source).result;
            const text = readString(asRecord(value), 'value');
            if (text !== undefined) entry.handlerSource = text;
          } catch {
            entry.removeReason = 'handler source unavailable (runtime evaluation failed)';
          }
        }
        listeners.push(entry);
      }

      return { nodeId, count: listeners.length, listeners };
    });
  });
}
