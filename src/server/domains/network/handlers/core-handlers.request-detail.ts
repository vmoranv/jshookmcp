/**
 * Single captured-request detail: metadata, headers, parsed cookies, and the
 * optional response body. Complements network_get_requests (list) and
 * network_get_response_body (body only).
 */

import { R } from '@server/domains/shared/ResponseBuilder';
import type { ToolResponse } from '@server/types';
import { NETWORK_SMART_HANDLE_THRESHOLD_BYTES } from '@src/constants';
import { ToolError } from '@errors/ToolError';
import type { NetworkHandlerDeps } from './shared';
import { parseBooleanArg, parseNumberArg } from './shared';
import { asOptionalString, isObjectRecord, type NetworkRequestPayload } from './network-types';

const DEFAULT_BODY_MAX_SIZE = 100000;
const MAX_BODY_MAX_SIZE = 20 * 1024 * 1024;

interface CookiePair {
  name: string;
  value: string;
}

interface ResponseCookie extends CookiePair {
  domain?: string;
  path?: string;
  expires?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
}

type HeaderMap = Record<string, string>;

function toHeaderMap(value: unknown): HeaderMap {
  if (!isObjectRecord(value)) return {};
  const headers: HeaderMap = {};
  for (const [name, headerValue] of Object.entries(value)) {
    if (typeof headerValue === 'string') {
      headers[name] = headerValue;
    } else if (
      Array.isArray(headerValue) &&
      headerValue.every((item) => typeof item === 'string')
    ) {
      // Some non-CDP capture layers expose repeated headers as arrays.
      headers[name] = headerValue.join('\n');
    }
  }
  return headers;
}

function getHeader(headers: HeaderMap, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

/** Parse a Cookie request header (`a=1; b=2`) into name/value pairs. */
function parseRequestCookies(cookieHeader: string | undefined): CookiePair[] {
  if (!cookieHeader) return [];
  const cookies: CookiePair[] = [];
  for (const line of cookieHeader.split('\n')) {
    for (const part of line.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const equals = trimmed.indexOf('=');
      if (equals <= 0) continue;
      cookies.push({
        name: trimmed.slice(0, equals).trim(),
        value: trimmed.slice(equals + 1).trim(),
      });
    }
  }
  return cookies;
}

/**
 * Parse every Set-Cookie line into a cookie object. CDP joins repeated
 * Set-Cookie headers with newlines; each line carries its own attributes.
 * Attributes absent from the header are omitted from the result.
 */
function parseResponseCookies(setCookieHeader: string | undefined): ResponseCookie[] {
  if (!setCookieHeader) return [];
  const cookies: ResponseCookie[] = [];
  for (const line of setCookieHeader.split('\n')) {
    const parts = line
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    const head = parts[0];
    if (!head) continue;
    const equals = head.indexOf('=');
    if (equals <= 0) continue;

    const cookie: ResponseCookie = {
      name: head.slice(0, equals).trim(),
      value: head.slice(equals + 1).trim(),
    };

    for (const attribute of parts.slice(1)) {
      const attrEquals = attribute.indexOf('=');
      const attrName = (
        attrEquals === -1 ? attribute : attribute.slice(0, attrEquals)
      ).toLowerCase();
      const attrValue = attrEquals === -1 ? '' : attribute.slice(attrEquals + 1).trim();

      switch (attrName) {
        case 'domain':
          if (attrValue) cookie.domain = attrValue;
          break;
        case 'path':
          if (attrValue) cookie.path = attrValue;
          break;
        case 'expires':
          if (attrValue) cookie.expires = attrValue;
          break;
        case 'samesite':
          if (attrValue) cookie.sameSite = attrValue;
          break;
        case 'httponly':
          cookie.httpOnly = true;
          break;
        case 'secure':
          cookie.secure = true;
          break;
      }
    }

    cookies.push(cookie);
  }
  return cookies;
}

function readActivity(
  deps: NetworkHandlerDeps,
  requestId: string,
): { request?: Record<string, unknown>; response?: Record<string, unknown> } {
  try {
    const activity = deps.consoleMonitor.getNetworkActivity(requestId);
    if (!isObjectRecord(activity)) return {};
    return {
      request: isObjectRecord(activity.request) ? activity.request : undefined,
      response: isObjectRecord(activity.response) ? activity.response : undefined,
    };
  } catch {
    // Activity lookup is best-effort; the merged capture list still has the
    // request metadata and headers in most capture modes.
    return {};
  }
}

function getNestedResponse(
  record: NetworkRequestPayload | undefined,
): Record<string, unknown> | undefined {
  const nested = record?.response;
  return isObjectRecord(nested) ? nested : undefined;
}

function getStatus(
  record: NetworkRequestPayload | undefined,
  request: Record<string, unknown> | undefined,
  response: Record<string, unknown> | undefined,
): number | undefined {
  if (typeof response?.status === 'number') return response.status;
  if (typeof record?.status === 'number') return record.status;
  const nested = getNestedResponse(record);
  if (typeof nested?.status === 'number') return nested.status;
  if (typeof request?.status === 'number') return request.status;
  return undefined;
}

interface ResolvedRequestFields {
  url: string;
  method: string;
  status: number | null;
  mimeType: string | null;
  resourceType: string | null;
  timing: unknown;
  timestamp: unknown;
  requestHeaders: HeaderMap;
  responseHeaders: HeaderMap;
  requestCookies: CookiePair[];
  responseCookies: ResponseCookie[];
}

function resolveRequestFields(
  record: NetworkRequestPayload | undefined,
  activity: { request?: Record<string, unknown>; response?: Record<string, unknown> },
): ResolvedRequestFields {
  const nestedResponse = getNestedResponse(record);
  const requestHeaders = pickRequestHeaders(record, activity.request);
  const responseHeaders = pickResponseHeaders(record, activity.response);
  return {
    url:
      asOptionalString(activity.request?.url) ??
      asOptionalString(record?.url) ??
      asOptionalString(activity.response?.url) ??
      '',
    method: asOptionalString(activity.request?.method) ?? asOptionalString(record?.method) ?? '',
    status: getStatus(record, activity.request, activity.response) ?? null,
    mimeType:
      asOptionalString(activity.response?.mimeType) ??
      asOptionalString(record?.mimeType) ??
      asOptionalString(nestedResponse?.mimeType) ??
      null,
    resourceType:
      asOptionalString(record?.type) ??
      asOptionalString(activity.request?.type) ??
      asOptionalString(activity.response?.type) ??
      null,
    timing: activity.response?.timing ?? record?.timing ?? nestedResponse?.timing ?? null,
    timestamp: record?.timestamp ?? activity.request?.timestamp ?? null,
    requestHeaders,
    responseHeaders,
    requestCookies: parseRequestCookies(getHeader(requestHeaders, 'cookie')),
    responseCookies: parseResponseCookies(getHeader(responseHeaders, 'set-cookie')),
  };
}

function pickResponseHeaders(
  record: NetworkRequestPayload | undefined,
  response: Record<string, unknown> | undefined,
): HeaderMap {
  const activityHeaders = toHeaderMap(response?.headers);
  if (Object.keys(activityHeaders).length > 0) return activityHeaders;

  const direct = toHeaderMap(record?.responseHeaders);
  if (Object.keys(direct).length > 0) return direct;

  return toHeaderMap(getNestedResponse(record)?.headers);
}

function pickRequestHeaders(
  record: NetworkRequestPayload | undefined,
  request: Record<string, unknown> | undefined,
): HeaderMap {
  const activityHeaders = toHeaderMap(request?.headers);
  if (Object.keys(activityHeaders).length > 0) return activityHeaders;

  const merged = toHeaderMap(record?.headers);
  if (Object.keys(merged).length > 0) return merged;

  return toHeaderMap(record?.requestHeaders);
}

function truncateToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
}

function getBodyUnavailableReason(error: unknown): string {
  if (error instanceof ToolError) {
    const details = error.details;
    if (details && typeof details.reason === 'string' && details.reason.length > 0) {
      return details.reason;
    }
  }
  if (error instanceof Error && error.message.length > 0) return error.message;
  return 'body_unavailable';
}

interface BodyFields {
  body?: string;
  bodySize?: number;
  sizeKB?: string;
  truncated?: boolean;
  base64Encoded?: boolean;
  bodyUnavailable?: boolean;
  bodyUnavailableReason?: string;
}

async function loadBody(
  deps: NetworkHandlerDeps,
  requestId: string,
  bodyMaxSize: number,
): Promise<BodyFields> {
  try {
    const result = await deps.consoleMonitor.getResponseBody(requestId);
    if (!result) {
      return {
        bodyUnavailable: true,
        bodyUnavailableReason: 'not_available_yet',
      };
    }

    const bodySize = Buffer.byteLength(result.body, 'utf8');
    const truncated = bodySize > bodyMaxSize;
    return {
      body: truncated ? truncateToBytes(result.body, bodyMaxSize) : result.body,
      bodySize,
      sizeKB: (bodySize / 1024).toFixed(2),
      truncated,
      base64Encoded: result.base64Encoded,
    };
  } catch (error) {
    // A missing/expired/oversized body must not hide the request metadata.
    return {
      bodyUnavailable: true,
      bodyUnavailableReason: getBodyUnavailableReason(error),
    };
  }
}

export async function handleNetworkGetRequest(
  deps: NetworkHandlerDeps,
  getMergedRequests: () => Promise<NetworkRequestPayload[]>,
  detailedDataManager: { smartHandle: (data: unknown, threshold: number) => unknown },
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  try {
    const requestId = asOptionalString(args.requestId)?.trim() ?? '';
    if (!requestId) {
      return R.fail('requestId parameter is required')
        .merge({
          available: false,
          hint: 'Get a requestId from network_get_requests',
        })
        .json();
    }

    const includeBody = parseBooleanArg(args.includeBody, true);
    const bodyMaxSize = parseNumberArg(args.bodyMaxSize, {
      defaultValue: DEFAULT_BODY_MAX_SIZE,
      min: 1,
      max: MAX_BODY_MAX_SIZE,
      integer: true,
    });

    const requests = await getMergedRequests();
    const record = requests.find((candidate) => candidate.requestId === requestId);
    const activity = readActivity(deps, requestId);

    if (!record && !activity.request && !activity.response) {
      return R.fail(`Network request not found: ${requestId}`)
        .merge({
          available: false,
          requestId,
          hint:
            'The request may have been evicted or monitoring was enabled after it was sent. ' +
            'Use network_get_requests to list currently captured requestIds.',
        })
        .json();
    }

    const activityRequest = activity.request;
    const activityResponse = activity.response;
    const fields = resolveRequestFields(record, {
      request: activityRequest,
      response: activityResponse,
    });

    const payload: Record<string, unknown> = {
      requestId,
      available: true,
      ...fields,
    };

    if (includeBody) {
      Object.assign(payload, await loadBody(deps, requestId, bodyMaxSize));
    }

    const processed = await detailedDataManager.smartHandle(
      payload,
      NETWORK_SMART_HANDLE_THRESHOLD_BYTES,
    );
    return R.ok()
      .merge(isObjectRecord(processed) ? processed : payload)
      .json();
  } catch (error) {
    return R.fail(error).json();
  }
}
