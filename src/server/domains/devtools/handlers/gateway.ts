/**
 * Generic CDP gateway — allowlisted escape hatch over every protocol domain.
 */

import { ToolError } from '@errors/ToolError';
import { DESTRUCTIVE_CDP_METHODS, RAW_CDP_DOMAINS, READ_ONLY_CDP_METHODS } from '../cdp-allowlist';
import {
  argBool,
  argEnum,
  argNumber,
  argObject,
  argStringRequired,
} from '@server/domains/shared/parse-args';
import { handleSafe, R } from '@server/domains/shared/ResponseBuilder';
import { logger } from '@utils/logger';
import type { DevtoolsContext, DevtoolsSessionScope } from '../cdp';
import { asArray, asRecord, withSession } from '../cdp';
import type { ToolResponse } from '@server/types';

const CDP_SCOPES = new Set<DevtoolsSessionScope>(['page', 'browser']);
const BROWSER_SCOPED_DOMAINS = new Set(['Browser', 'SystemInfo', 'Target']);

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, method: string): Promise<T> {
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    reject(new ToolError('TIMEOUT', `CDP ${method} timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

export async function handleDevtoolsCdpSend(
  ctx: DevtoolsContext,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const method = argStringRequired(args, 'method').trim();
    if (!/^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/.test(method)) {
      throw new ToolError('VALIDATION', `Invalid CDP method "${method}". Use "Domain.method".`);
    }
    const allowDestructive = argBool(args, 'allowDestructive', false);
    const timeoutArg = args.timeoutMs;
    if (timeoutArg !== undefined && typeof timeoutArg !== 'number') {
      throw new ToolError('VALIDATION', 'timeoutMs must be a number.');
    }
    const timeoutMs = argNumber(args, 'timeoutMs', 15000);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) {
      throw new ToolError('VALIDATION', 'timeoutMs must be an integer between 100 and 120000.');
    }
    const requestedScope = argEnum(args, 'scope', CDP_SCOPES);
    const params = argObject(args, 'params') ?? {};

    const domain = method.slice(0, method.indexOf('.'));
    const scope = requestedScope ?? (BROWSER_SCOPED_DOMAINS.has(domain) ? 'browser' : 'page');
    if (BROWSER_SCOPED_DOMAINS.has(domain) && scope !== 'browser') {
      throw new ToolError('VALIDATION', `CDP ${method} requires the browser target scope.`, {
        details: { method, scope },
      });
    }
    const readOnly = READ_ONLY_CDP_METHODS.has(method);
    // HeapProfiler and Runtime are raw-passthrough domains: every method is
    // reachable, but anything not explicitly read-only is gated as destructive.
    const destructive =
      DESTRUCTIVE_CDP_METHODS.has(method) || (!readOnly && RAW_CDP_DOMAINS.has(domain));
    if (!readOnly && !destructive) {
      throw new ToolError(
        'PERMISSION',
        `CDP method "${method}" is not on the gateway allowlist. ` +
          'Use a dedicated tool for this capability, or add the method to ' +
          'src/server/domains/devtools/cdp-allowlist.ts after review.',
        { details: { method } },
      );
    }
    if (destructive && !allowDestructive) {
      throw new ToolError(
        'PERMISSION',
        `CDP method "${method}" changes state. Re-run with allowDestructive=true to confirm.`,
        { details: { method } },
      );
    }

    const result = await withSession(
      ctx.deps,
      async (session) => withTimeout(session.send(method, params), timeoutMs, method),
      scope,
    );

    if (destructive) {
      logger.warn(`devtools_cdp_send executed destructive CDP method ${method}`);
    }

    return R.ok()
      .set('method', method)
      .set('domain', domain)
      .set('scope', scope)
      .set('destructive', destructive)
      .set('result', result === undefined ? null : result)
      .json();
  });
}

const MAX_CDP_PROTOCOL_SCHEMA_BYTES = 8 * 1024 * 1024;
const CDP_PROTOCOL_FETCH_TIMEOUT_MS = 15000;

function getProtocolSchemaUrl(page: Awaited<ReturnType<DevtoolsContext['deps']['getPage']>>): URL {
  const endpoint = page.browser?.()?.wsEndpoint?.();
  if (!endpoint) {
    throw new ToolError(
      'PREREQUISITE',
      'The active browser does not expose a remote-debugging WebSocket endpoint.',
    );
  }

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch (error) {
    throw new ToolError('CONNECTION', 'The browser returned an invalid CDP WebSocket endpoint.', {
      cause: error instanceof Error ? error : undefined,
    });
  }

  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new ToolError('CONNECTION', 'The browser returned an unsupported CDP endpoint scheme.');
  }
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  url.pathname = '/json/protocol';
  url.hash = '';
  return url;
}

async function readProtocolSchema(response: Response): Promise<Record<string, unknown>> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_CDP_PROTOCOL_SCHEMA_BYTES) {
    throw new ToolError(
      'RUNTIME',
      `The browser protocol schema exceeds the ${MAX_CDP_PROTOCOL_SCHEMA_BYTES}-byte limit.`,
    );
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new ToolError('CONNECTION', 'The browser returned an empty CDP protocol schema.');
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_CDP_PROTOCOL_SCHEMA_BYTES) {
        await reader.cancel();
        throw new ToolError(
          'RUNTIME',
          `The browser protocol schema exceeds the ${MAX_CDP_PROTOCOL_SCHEMA_BYTES}-byte limit.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'));
  } catch (error) {
    throw new ToolError('RUNTIME', 'The browser returned invalid CDP protocol JSON.', {
      cause: error instanceof Error ? error : undefined,
    });
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ToolError('RUNTIME', 'The browser returned an invalid CDP protocol schema.');
  }
  return parsed as Record<string, unknown>;
}

function protocolNames(items: unknown): string[] {
  return asArray(items).flatMap((item) => {
    const name = asRecord(item)['name'];
    return typeof name === 'string' ? [name] : [];
  });
}

export async function handleDevtoolsCdpProtocol(
  ctx: DevtoolsContext,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const domainArg = args['domain'];
    if (domainArg !== undefined && typeof domainArg !== 'string') {
      throw new ToolError('VALIDATION', 'domain must be a CDP domain name.');
    }
    const domain = domainArg?.trim();
    if (domain && !/^[A-Za-z][A-Za-z0-9]*$/.test(domain)) {
      throw new ToolError('VALIDATION', 'domain must be a valid CDP domain name.');
    }

    const page = await ctx.deps.getPage().catch((error: unknown) => {
      throw new ToolError('PREREQUISITE', 'No active browser page is available.', {
        cause: error instanceof Error ? error : undefined,
      });
    });
    const url = getProtocolSchemaUrl(page);

    let response: Response;
    try {
      response = await fetch(url, {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(CDP_PROTOCOL_FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new ToolError(
          'TIMEOUT',
          `Fetching the active browser protocol schema timed out after ${CDP_PROTOCOL_FETCH_TIMEOUT_MS}ms.`,
          { cause: error },
        );
      }
      throw new ToolError('CONNECTION', 'Failed to fetch the active browser protocol schema.', {
        cause: error instanceof Error ? error : undefined,
      });
    }

    if (!response.ok) {
      throw new ToolError(
        'CONNECTION',
        `The active browser protocol endpoint returned HTTP ${response.status}.`,
      );
    }

    let schema: Record<string, unknown>;
    try {
      schema = await readProtocolSchema(response);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new ToolError(
          'TIMEOUT',
          `Fetching the active browser protocol schema timed out after ${CDP_PROTOCOL_FETCH_TIMEOUT_MS}ms.`,
          { cause: error },
        );
      }
      throw new ToolError('CONNECTION', 'Failed to read the active browser protocol schema.', {
        cause: error instanceof Error ? error : undefined,
      });
    }

    const domains = asArray(schema['domains']);
    if (domains.length === 0) {
      throw new ToolError('RUNTIME', 'The browser protocol schema contains no domains.');
    }

    if (domain) {
      const selected = domains.find((entry) => asRecord(entry)['domain'] === domain);
      if (selected === undefined) {
        throw new ToolError(
          'NOT_FOUND',
          `CDP domain "${domain}" is not supported by this browser.`,
        );
      }
      return R.ok()
        .set('source', '/json/protocol')
        .set('protocolVersion', schema['version'] ?? null)
        .set('domain', selected)
        .json();
    }

    return R.ok()
      .set('source', '/json/protocol')
      .set('protocolVersion', schema['version'] ?? null)
      .set(
        'domains',
        domains.map((entry) => {
          const definition = asRecord(entry);
          return {
            domain: definition['domain'],
            version: definition['version'],
            deprecated: definition['deprecated'] ?? false,
            commandNames: protocolNames(definition['commands']),
            eventNames: protocolNames(definition['events']),
          };
        }),
      )
      .json();
  });
}
