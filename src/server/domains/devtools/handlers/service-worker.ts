/**
 * `devtools_service_workers`: list extension/service workers, read their
 * captured console and network activity, evaluate in their global scope, and
 * attach/detach the flat CDP session that feeds those buffers.
 *
 * The worker ids (`sw-1`, `sw-2`, …) are stable for the page's monitor, so an
 * id returned by `list` keeps working across tool calls until the worker goes
 * away.
 */

import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { ToolError } from '@errors/ToolError';
import {
  argBool,
  argEnum,
  argNumber,
  argString,
  argStringArray,
} from '@server/domains/shared/parse-args';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import { getServiceWorkerMonitor } from '@modules/monitor/ServiceWorkerMonitor';
import { getSafeOutputRoots } from '@utils/outputPaths';
import { writeOutputFile } from '@utils/safeOutput';
import type { ToolArgs, ToolResponse } from '@server/types';
import { withSession, type DevtoolsContext } from '../cdp';

const ACTIONS = new Set(['list', 'console', 'network', 'evaluate', 'attach', 'detach'] as const);
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;

function invalid(message: string): ToolError {
  return new ToolError('VALIDATION', message);
}

async function readSourceFile(path: string): Promise<string> {
  const absolutePath = isAbsolute(path) ? path : resolve(path);
  let size: number;
  try {
    size = (await stat(absolutePath)).size;
  } catch {
    throw invalid(`Cannot read sourcePath "${absolutePath}".`);
  }
  if (size > MAX_SOURCE_BYTES) {
    throw invalid(`sourcePath exceeds the ${MAX_SOURCE_BYTES} byte limit.`);
  }
  try {
    const source = await readFile(absolutePath, 'utf8');
    if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
      throw invalid(`sourcePath exceeds the ${MAX_SOURCE_BYTES} byte limit.`);
    }
    return source;
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw invalid(`Cannot read sourcePath "${absolutePath}".`);
  }
}

/** Resolve the one source argument `evaluate` accepts into an expression. */
async function resolveExpression(args: ToolArgs): Promise<string> {
  const expression = argString(args, 'expression')?.trim();
  const inline = argString(args, 'function');
  const sourcePath = argString(args, 'sourcePath')?.trim();
  const provided = [expression, inline, sourcePath].filter(
    (value): value is string => value !== undefined && value !== '',
  );
  if (provided.length === 0) {
    throw invalid('Provide one of "expression", "function", or "sourcePath".');
  }
  if (provided.length > 1) {
    throw invalid('Provide exactly one of "expression", "function", or "sourcePath".');
  }
  if (expression !== undefined) return expression;

  const source = inline ?? (await readSourceFile(sourcePath as string));
  if (source.trim() === '') throw invalid('The evaluation source must not be empty.');
  return `(${source.trim().replace(/;+\s*$/, '')})()`;
}

async function writeResult(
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
      `Failed to write the evaluation result: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error instanceof Error ? error : undefined },
    );
  }
}

export async function handleDevtoolsServiceWorkers(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = argEnum(args, 'action', ACTIONS);
    if (action === undefined) {
      throw invalid(
        '"action" is required: one of list, console, network, evaluate, attach, detach.',
      );
    }
    const rawId = argString(args, 'serviceWorkerId')?.trim();
    if (action !== 'list' && (rawId === undefined || rawId === '')) {
      throw invalid(`"serviceWorkerId" is required for action "${action}".`);
    }
    const id = rawId ?? '';

    return withSession(ctx.deps, async (_session, page) => {
      const monitor = getServiceWorkerMonitor(page);
      switch (action) {
        case 'list': {
          const serviceWorkers = await monitor.list(argBool(args, 'includeWorkers', false));
          return { serviceWorkers, total: serviceWorkers.length };
        }
        case 'attach': {
          const serviceWorker = await monitor.attach(id);
          return { serviceWorkerId: id, serviceWorker, attached: true };
        }
        case 'detach': {
          return { serviceWorkerId: id, detached: await monitor.detach(id) };
        }
        case 'console': {
          const messages = await monitor.console(id, {
            limit: argNumber(args, 'limit'),
            types: argStringArray(args, 'types'),
          });
          return { serviceWorkerId: id, messages, total: messages.length };
        }
        case 'network': {
          const requests = await monitor.network(id, {
            limit: argNumber(args, 'limit'),
            url: argString(args, 'url'),
          });
          return { serviceWorkerId: id, requests, total: requests.length };
        }
        case 'evaluate': {
          const expression = await resolveExpression(args);
          const timeoutMs = argNumber(args, 'timeoutMs');
          if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
            throw invalid('"timeoutMs" must be a positive number of milliseconds.');
          }
          const value = await monitor.evaluate(id, expression, { timeoutMs });
          const result = value === undefined ? null : value;
          const requestedPath = argString(args, 'filePath')?.trim();
          if (requestedPath === undefined || requestedPath === '') {
            return { serviceWorkerId: id, result };
          }
          return { serviceWorkerId: id, ...(await writeResult(requestedPath, result)) };
        }
        default:
          throw invalid(`Unsupported action "${String(action)}".`);
      }
    });
  });
}
