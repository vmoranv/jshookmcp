/** API probing with browser-session authentication and a pinned outbound transport. */

import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { argString, argBool, argNumber, argObject } from '@server/domains/shared/parse-args';
import { R, type ToolResponse } from '@server/domains/shared/ResponseBuilder';
import { requestPinnedText } from '@utils/network/pinned-request';
import { awaitWithSignal } from '@utils/async';
import type { WorkflowNetworkPolicy } from './network-policy';
import type { WorkflowBrowserSessionAuth, WorkflowSharedState } from './shared';
import { parseWorkflowNetworkPolicy, authorizeWorkflowUrl } from './network-policy';

interface ProbeResult {
  status: number;
  contentType?: string;
  snippet?: string | null;
  error?: string;
}

interface ProbeOptions {
  paths: string[];
  method: string;
  headers: Record<string, string>;
  body?: string;
  includeBodyStatuses: number[];
  maxSnippetLength: number;
  concurrency: number;
  delayMs: number;
  jitterMs: number;
}

interface ProbeContext {
  baseUrl: string;
  baseOrigin: string;
  policy: WorkflowNetworkPolicy;
  browserAuth?: WorkflowBrowserSessionAuth;
}

function isSuppressedResponseContentType(contentType: string): boolean {
  return contentType.includes('text/html') || contentType.includes('application/xml');
}

function parseProbeOptions(args: Record<string, unknown>): ProbeOptions {
  let rawPaths: unknown = args.paths;
  if (typeof rawPaths === 'string') {
    try {
      rawPaths = JSON.parse(rawPaths);
    } catch {
      rawPaths = null;
    }
  }
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new Error('paths array is required and must contain non-empty string paths');
  }
  const paths = Array.from(rawPaths);
  if (paths.some((path) => typeof path !== 'string')) {
    throw new Error('paths array is required and must contain non-empty string paths');
  }
  const method = (argString(args, 'method') ?? 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'].includes(method)) {
    throw new Error('Unsupported HTTP method');
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  for (const [name, value] of Object.entries(argObject(args, 'headers') ?? {})) {
    if (typeof value !== 'string') throw new Error('headers must contain string values');
    // The URL is the authority for routing and virtual-host selection.
    if (name.toLowerCase() === 'host') throw new Error('Host header overrides are not supported');
    Object.defineProperty(headers, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return {
    paths: paths as string[],
    method,
    headers,
    body: ['POST', 'PUT', 'PATCH'].includes(method) ? argString(args, 'bodyTemplate') : undefined,
    includeBodyStatuses: Array.isArray(args.includeBodyStatuses)
      ? args.includeBodyStatuses.filter((value): value is number => typeof value === 'number')
      : [200, 201, 204],
    maxSnippetLength: Math.max(
      0,
      Math.min(Math.trunc(argNumber(args, 'maxBodySnippetLength', 500)), 10000),
    ),
    concurrency: Math.max(1, Math.min(Math.trunc(argNumber(args, 'concurrency', 6) || 6), 32)),
    delayMs: Math.max(0, Math.min(argNumber(args, 'delayMs', 0) || 0, 60_000)),
    jitterMs: Math.max(0, Math.min(argNumber(args, 'jitterMs', 0) || 0, 60_000)),
  };
}

async function injectBrowserAuth(
  state: WorkflowSharedState,
  args: Record<string, unknown>,
  headers: Record<string, string>,
  baseOrigin: string,
  signal: AbortSignal,
): Promise<WorkflowBrowserSessionAuth | undefined> {
  const hasAuthorization = Object.keys(headers).some(
    (name) => name.toLowerCase() === 'authorization',
  );
  const readToken = argBool(args, 'autoInjectAuth', true) && !hasAuthorization;
  const browserHandlers = state.deps.browserHandlers;
  const getSessionAuth = browserHandlers.getActiveSessionAuth;
  if (!getSessionAuth) return;
  const auth = await awaitWithSignal(() => getSessionAuth.call(browserHandlers, readToken), signal);
  if (auth.origin !== baseOrigin) return;
  if (readToken && auth.token) headers.Authorization = 'Bearer ' + auth.token;
  return auth;
}

async function getProbeHeaders(
  context: ProbeContext,
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  const requestHeaders = { ...headers };
  const auth = context.browserAuth;
  if (
    !auth ||
    auth.origin !== url.origin ||
    Object.keys(headers).some((name) => name.toLowerCase() === 'cookie')
  ) {
    return requestHeaders;
  }
  const cookies = await awaitWithSignal(() => auth.cookies(url.toString()), signal);
  if (cookies.length > 0) {
    requestHeaders.Cookie = cookies.map((cookie) => cookie.name + '=' + cookie.value).join('; ');
  }
  return requestHeaders;
}

async function probeEndpoint(
  path: string,
  options: ProbeOptions,
  context: ProbeContext,
): Promise<ProbeResult> {
  try {
    if (!path) throw new Error('Probe paths must not be empty');
    const targetUrl = new URL(context.baseUrl + path);
    if (targetUrl.origin !== context.baseOrigin)
      throw new Error('Probe path must remain on the baseUrl origin');
    if (options.delayMs > 0 || options.jitterMs > 0)
      await delay(options.delayMs + randomInt(Math.trunc(options.jitterMs) + 1));
    const signal = AbortSignal.timeout(10_000);
    const target = await awaitWithSignal(
      () => authorizeWorkflowUrl(targetUrl.toString(), context.policy, { label: 'probe URL' }),
      signal,
    );
    if (!target.resolvedIp) throw new Error('Probe URL did not resolve to a validated address');
    const headers = await getProbeHeaders(context, target.parsedUrl, options.headers, signal);
    let contentType = '';
    const response = await requestPinnedText(target.parsedUrl, {
      address: target.resolvedIp,
      signal,
      timeoutMs: 10_000,
      maxBytes: options.maxSnippetLength * 4 + 4,
      truncate: true,
      method: options.method,
      headers,
      ...(options.body ? { body: options.body } : {}),
      readBody: (status, responseHeaders) => {
        contentType = (String(responseHeaders['content-type'] ?? '').split(';', 1)[0] ?? '')
          .trim()
          .toLowerCase();
        return (
          options.includeBodyStatuses.includes(status) &&
          !isSuppressedResponseContentType(contentType) &&
          options.maxSnippetLength > 0
        );
      },
    });
    if (response.status >= 300 && response.status < 400)
      throw new Error('Redirects are disabled for API probes');
    let snippet: string | null = null;
    if (options.includeBodyStatuses.includes(response.status)) {
      snippet = isSuppressedResponseContentType(contentType)
        ? '[HTML/XML response suppressed]'
        : response.text.length > options.maxSnippetLength || response.truncated
          ? response.text.slice(0, options.maxSnippetLength) + '...[truncated]'
          : response.text;
    }
    return { status: response.status, contentType, snippet };
  } catch (error) {
    return { status: -1, error: error instanceof Error ? error.message : String(error) };
  }
}

export class ApiHandlers {
  private state: WorkflowSharedState;

  constructor(state: WorkflowSharedState) {
    this.state = state;
  }

  async handleApiProbeBatch(args: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const rawBaseUrl = typeof args.baseUrl === 'string' ? args.baseUrl.trim() : '';
      if (!rawBaseUrl) throw new Error('baseUrl is required and must be a non-empty string');
      const policyResult = parseWorkflowNetworkPolicy(args);
      if (!policyResult.policy) throw new Error(policyResult.error);
      const policy = policyResult.policy;
      const signal = AbortSignal.timeout(10_000);
      const target = await awaitWithSignal(
        () => authorizeWorkflowUrl(rawBaseUrl, policy, { label: 'baseUrl' }),
        signal,
      );
      const baseUrl = target.parsedUrl.toString().replace(/[/]$/, '');
      const options = parseProbeOptions(args);
      const browserAuth = await injectBrowserAuth(
        this.state,
        args,
        options.headers,
        target.parsedUrl.origin,
        signal,
      );
      const context: ProbeContext = {
        baseUrl,
        baseOrigin: target.parsedUrl.origin,
        policy,
        browserAuth,
      };
      const results = new Map<string, ProbeResult>();
      let nextIndex = 0;
      await Promise.all(
        Array.from({ length: Math.min(options.paths.length, options.concurrency) }, async () => {
          while (nextIndex < options.paths.length) {
            const path = options.paths[nextIndex] as string;
            nextIndex += 1;
            results.set(path, await probeEndpoint(path, options, context));
          }
        }),
      );
      return R.ok()
        .merge({
          probed: options.paths.length,
          method: options.method,
          baseUrl,
          concurrency: options.concurrency,
          delayMs: options.delayMs,
          jitterMs: options.jitterMs,
          results: Object.fromEntries(results),
        })
        .json();
    } catch (error) {
      return R.fail(error).json();
    }
  }
}
