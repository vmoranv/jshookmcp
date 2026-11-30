/**
 * Page-side JavaScript evaluation.
 *
 * Function-format sources run through `Runtime.callFunctionOn` on a
 * `globalThis` receiver so accessibility uids can be passed as element
 * arguments; script-format sources run through `Runtime.evaluate`. Both paths
 * return by value, handle page dialogs from a listener attached for the
 * duration of the call, and optionally wait for the DOM to settle.
 */

import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { ToolError } from '@errors/ToolError';
import { argBool, argEnum, argString } from '@server/domains/shared/parse-args';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import { getSafeOutputRoots } from '@utils/outputPaths';
import { writeOutputFile } from '@utils/safeOutput';
import { getServiceWorkerMonitor } from '@modules/monitor/ServiceWorkerMonitor';
import type { ToolArgs, ToolResponse } from '@server/types';
import type { DevtoolsCdpSession, DevtoolsContext, DevtoolsPage } from '../cdp';
import { asRecord, cdpError, readString, withSession } from '../cdp';

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const FORMATS = new Set(['function', 'script'] as const);
const STABLE_DOM_EXPRESSION = `new Promise((resolve) => {
  let settle;
  const finish = () => {
    observer.disconnect();
    clearTimeout(settle);
    clearTimeout(hard);
    resolve(true);
  };
  const observer = new MutationObserver(() => {
    clearTimeout(settle);
    settle = setTimeout(finish, 250);
  });
  observer.observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  settle = setTimeout(finish, 250);
  const hard = setTimeout(finish, 5000);
})`;

function invalid(message: string): ToolError {
  return new ToolError('VALIDATION', message);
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

function exceptionMessage(result: unknown): string | undefined {
  const details = asRecord(asRecord(result).exceptionDetails);
  if (Object.keys(details).length === 0) return undefined;
  const description = readString(asRecord(details.exception), 'description');
  const text = readString(details, 'text');
  return description ?? text ?? 'JavaScript evaluation threw an exception.';
}

function extractValue(result: unknown): unknown {
  const inner = asRecord(asRecord(result).result);
  if ('value' in inner) return inner.value;
  const unserializable = readString(inner, 'unserializableValue');
  if (unserializable !== undefined) return unserializable;
  return null;
}

async function resolveSource(args: ToolArgs): Promise<string> {
  const inline = argString(args, 'function');
  const rawPath = argString(args, 'sourcePath');
  const sourcePath = rawPath === undefined ? undefined : rawPath.trim();

  if (inline !== undefined && sourcePath !== undefined && sourcePath !== '') {
    throw invalid('Provide either "function" or "sourcePath", not both.');
  }
  if (inline === undefined && (sourcePath === undefined || sourcePath === '')) {
    throw invalid('Provide one of "function" or "sourcePath".');
  }
  if (inline !== undefined) {
    if (inline.trim() === '') throw invalid('"function" must not be empty.');
    return inline;
  }

  const absolutePath = isAbsolute(sourcePath ?? '')
    ? (sourcePath as string)
    : resolve(sourcePath ?? '');
  let size: number;
  try {
    size = (await stat(absolutePath)).size;
  } catch (error) {
    throw new ToolError('VALIDATION', `Cannot read sourcePath "${absolutePath}".`, {
      cause: error instanceof Error ? error : undefined,
    });
  }
  if (size > MAX_SOURCE_BYTES) {
    throw invalid(`sourcePath exceeds the ${MAX_SOURCE_BYTES} byte limit.`);
  }
  let source: string;
  try {
    source = await readFile(absolutePath, 'utf8');
  } catch (error) {
    throw new ToolError('VALIDATION', `Cannot read sourcePath "${absolutePath}".`, {
      cause: error instanceof Error ? error : undefined,
    });
  }
  if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
    throw invalid(`sourcePath exceeds the ${MAX_SOURCE_BYTES} byte limit.`);
  }
  return source;
}

function parseUidArgs(args: ToolArgs): string[] {
  const raw = args.args;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw invalid('"args" must be an array of accessibility uids.');
  }
  return raw.map((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw invalid('"args" entries must be non-empty accessibility uids.');
    }
    return entry;
  });
}

interface ResolvedArgument {
  readonly objectId: string;
}

async function resolveArguments(
  ctx: DevtoolsContext,
  session: DevtoolsCdpSession,
  page: DevtoolsPage,
  uids: string[],
): Promise<ResolvedArgument[]> {
  const resolved: ResolvedArgument[] = [];
  for (const uid of uids) {
    const backendNodeId = ctx.state.uidMaps.get(page)?.get(uid);
    if (backendNodeId === undefined) {
      throw new ToolError('NOT_FOUND', `Accessibility uid "${uid}" is not known on this page.`, {
        details: { uid },
      });
    }
    const response = asRecord(
      await sendCdp(session, 'DOM.resolveNode', {
        backendNodeId,
        objectGroup: 'devtools-evaluate',
      }),
    );
    const objectId = readString(asRecord(response.object), 'objectId');
    if (objectId === undefined) {
      throw new ToolError('NOT_FOUND', `CDP could not resolve uid "${uid}" to a JS object.`, {
        details: { uid, backendNodeId },
      });
    }
    resolved.push({ objectId });
  }
  return resolved;
}

function dialogParams(action: string): Record<string, unknown> {
  const accept = action !== 'dismiss';
  if (action === 'accept' || action === 'dismiss') return { accept };
  return { accept, promptText: action };
}

interface PageDialogLike {
  accept(promptText?: string): Promise<void> | void;
  dismiss(): Promise<void> | void;
}

interface DialogCapablePage {
  on(event: 'dialog', listener: (dialog: PageDialogLike) => void): void;
  off?(event: 'dialog', listener: (dialog: PageDialogLike) => void): void;
}

interface DialogController {
  detach(): void;
}

/**
 * Puppeteer suppresses its own auto-dismiss once a `dialog` listener exists,
 * so dialogs must be answered through the page API when available; a raw CDP
 * listener races with Puppeteer's handler ("No dialog is showing"). The CDP
 * fallback only covers non-Puppeteer pages.
 */
function attachDialogHandler(
  session: DevtoolsCdpSession,
  page: DevtoolsPage,
  action: string,
  handleFailure: (error: unknown) => void,
): DialogController {
  const raw = page.raw as DialogCapablePage | undefined;
  if (raw !== undefined && typeof raw.on === 'function') {
    const listener = (dialog: PageDialogLike): void => {
      try {
        const promptText = action === 'accept' || action === 'dismiss' ? undefined : action;
        const handled =
          action === 'dismiss'
            ? dialog.dismiss()
            : (dialog.accept as (text?: string) => unknown)(promptText);
        void Promise.resolve(handled).catch(handleFailure);
      } catch (error) {
        handleFailure(error);
      }
    };
    raw.on('dialog', listener);
    return {
      detach: () => {
        raw.off?.('dialog', listener);
      },
    };
  }

  const listener = (): void => {
    void session.send('Page.handleJavaScriptDialog', dialogParams(action)).catch(handleFailure);
  };
  session.on('Page.javascriptDialogOpening', listener);
  return {
    detach: () => {
      session.off?.('Page.javascriptDialogOpening', listener);
    },
  };
}

async function evaluateFunction(
  session: DevtoolsCdpSession,
  source: string,
  objectIds: string[],
): Promise<unknown> {
  const globalResponse = asRecord(
    await sendCdp(session, 'Runtime.evaluate', {
      expression: 'globalThis',
      objectGroup: 'devtools-evaluate',
      returnByValue: false,
    }),
  );
  const globalObjectId = readString(asRecord(globalResponse.result), 'objectId');
  if (globalObjectId === undefined) {
    throw new ToolError('RUNTIME', 'CDP did not return a globalThis object handle.');
  }

  let response: unknown;
  try {
    response = await sendCdp(session, 'Runtime.callFunctionOn', {
      objectId: globalObjectId,
      functionDeclaration: `function() { return (${source})(...arguments); }`,
      arguments: objectIds.map((objectId) => ({ objectId })),
      awaitPromise: true,
      returnByValue: true,
      generatePreview: false,
    });
  } finally {
    await session
      .send('Runtime.releaseObject', { objectId: globalObjectId })
      .catch(() => undefined);
  }

  const exception = exceptionMessage(response);
  if (exception !== undefined) {
    throw new ToolError('RUNTIME', exception, { details: { method: 'Runtime.callFunctionOn' } });
  }
  return extractValue(response);
}

async function evaluateScript(session: DevtoolsCdpSession, source: string): Promise<unknown> {
  const response = await sendCdp(session, 'Runtime.evaluate', {
    expression: source,
    awaitPromise: true,
    returnByValue: true,
  });
  const exception = exceptionMessage(response);
  if (exception !== undefined) {
    throw new ToolError('RUNTIME', exception, { details: { method: 'Runtime.evaluate' } });
  }
  return extractValue(response);
}

async function waitForStableDom(session: DevtoolsCdpSession): Promise<void> {
  const response = await sendCdp(session, 'Runtime.evaluate', {
    expression: STABLE_DOM_EXPRESSION,
    awaitPromise: true,
    returnByValue: true,
  });
  const exception = exceptionMessage(response);
  if (exception !== undefined) {
    throw new ToolError('RUNTIME', exception, { details: { method: 'Runtime.evaluate' } });
  }
}

async function writeScriptResult(
  requestedPath: string,
  value: unknown,
): Promise<{ filePath: string; sizeBytes: number }> {
  const json = JSON.stringify(value, null, 2);
  try {
    const filePath = await writeOutputFile(requestedPath, json, {
      allowedRoots: getSafeOutputRoots(),
      allowedRootsDescription: 'project root or system temp directory',
    });
    return { filePath, sizeBytes: Buffer.byteLength(json, 'utf8') };
  } catch (error) {
    throw new ToolError(
      'VALIDATION',
      `Failed to write the script result: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error instanceof Error ? error : undefined },
    );
  }
}

export async function handleDevtoolsEvaluateScript(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const source = await resolveSource(args);
    const format = argEnum(args, 'format', FORMATS, 'function');
    const uidArgs = parseUidArgs(args);
    if (format === 'script' && uidArgs.length > 0) {
      throw invalid('"args" cannot be used when format is "script".');
    }

    const rawAction = argString(args, 'dialogAction')?.trim() ?? '';
    const dialogAction = rawAction === '' ? 'accept' : rawAction;
    const waitForDom = argBool(args, 'waitForStableDom', true);
    const requestedPath = argString(args, 'filePath')?.trim();
    const serviceWorkerId = argString(args, 'serviceWorkerId')?.trim();

    if (serviceWorkerId !== undefined && serviceWorkerId !== '') {
      if (uidArgs.length > 0) {
        throw invalid('"args" cannot be used when "serviceWorkerId" is set.');
      }
      return withSession(ctx.deps, async (_session, page) => {
        const monitor = getServiceWorkerMonitor(page);
        const expression =
          format === 'function' ? `(${source.trim().replace(/;+\s*$/, '')})()` : source;
        const value = await monitor.evaluate(serviceWorkerId, expression);
        const result = value === undefined ? null : value;
        if (requestedPath === undefined || requestedPath === '') {
          return { serviceWorkerId, result };
        }
        return { serviceWorkerId, ...(await writeScriptResult(requestedPath, result)) };
      });
    }

    return withSession(ctx.deps, async (session, page) => {
      let dialogFailure: unknown;
      const dialog = attachDialogHandler(session, page, dialogAction, (error: unknown) => {
        dialogFailure = error;
      });
      try {
        await sendCdp(session, 'Page.enable');

        let value: unknown;
        if (format === 'function') {
          const resolved = await resolveArguments(ctx, session, page, uidArgs);
          try {
            value = await evaluateFunction(
              session,
              source,
              resolved.map((entry) => entry.objectId),
            );
          } finally {
            for (const entry of resolved) {
              await session
                .send('Runtime.releaseObject', { objectId: entry.objectId })
                .catch(() => undefined);
            }
          }
        } else {
          value = await evaluateScript(session, source);
        }

        if (waitForDom) {
          await waitForStableDom(session);
        }

        if (dialogFailure !== undefined) {
          throw cdpError('Page.handleJavaScriptDialog', dialogFailure);
        }

        const result = value === undefined ? null : value;
        if (requestedPath === undefined || requestedPath === '') {
          return { result };
        }
        return writeScriptResult(requestedPath, result);
      } finally {
        dialog.detach();
      }
    });
  });
}
