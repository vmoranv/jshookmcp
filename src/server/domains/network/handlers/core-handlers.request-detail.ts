/**
 * Single captured-request detail: metadata, headers, parsed cookies, and the
 * optional response body. Complements network_get_requests (list) and
 * network_get_response_body (body only).
 */

import { R } from '@server/domains/shared/ResponseBuilder';
import type { ToolResponse } from '@server/types';
import { NETWORK_SMART_HANDLE_THRESHOLD_BYTES } from '@src/constants';
import { ToolError } from '@errors/ToolError';
import { getSafeOutputRoots } from '@utils/outputPaths';
import { writeOutputFile } from '@utils/safeOutput';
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

function redirectMetadata(
  record: NetworkRequestPayload | undefined,
  activityRequest: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const recordHop = record?.hopCount;
  const activityHop = activityRequest?.hopCount;
  const hopCount =
    typeof recordHop === 'number'
      ? recordHop
      : typeof activityHop === 'number'
        ? activityHop
        : undefined;
  const redirectChain = Array.isArray(record?.redirectChain)
    ? record.redirectChain
    : Array.isArray(activityRequest?.redirectChain)
      ? activityRequest.redirectChain
      : undefined;

  return {
    ...(hopCount !== undefined ? { hopCount } : {}),
    ...(redirectChain ? { redirectChain } : {}),
  };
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

type RawBody = { text: string; base64Encoded: boolean };

async function readResponseBody(
  deps: NetworkHandlerDeps,
  requestId: string,
): Promise<RawBody | { unavailableReason: string }> {
  try {
    const result = await deps.consoleMonitor.getResponseBody(requestId);
    if (!result) {
      return { unavailableReason: 'not_available_yet' };
    }
    return { text: result.body, base64Encoded: result.base64Encoded };
  } catch (error) {
    // A missing/expired/oversized body must not hide the request metadata.
    return { unavailableReason: getBodyUnavailableReason(error) };
  }
}

function buildBodyFields(
  result: RawBody | { unavailableReason: string },
  bodyMaxSize: number,
): BodyFields {
  if ('unavailableReason' in result) {
    return {
      bodyUnavailable: true,
      bodyUnavailableReason: result.unavailableReason,
    };
  }

  const bodySize = Buffer.byteLength(result.text, 'utf8');
  const truncated = bodySize > bodyMaxSize;
  return {
    body: truncated ? truncateToBytes(result.text, bodyMaxSize) : result.text,
    bodySize,
    sizeKB: (bodySize / 1024).toFixed(2),
    truncated,
    base64Encoded: result.base64Encoded,
  };
}

/**
 * Decode a CDP response body for text-file output. Base64 payloads are decoded
 * strictly: binary data is rejected instead of being written as replacement
 * characters. Inline output keeps the raw base64 string and flag.
 */
function decodeBodyForFile(body: RawBody): { text: string; sizeBytes: number } {
  if (!body.base64Encoded) {
    return { text: body.text, sizeBytes: Buffer.byteLength(body.text, 'utf8') };
  }

  const buffer = Buffer.from(body.text, 'base64');
  const text = buffer.toString('utf8');
  // Decoding replaces invalid sequences, so a byte-for-byte round-trip detects
  // non-UTF-8 content without relying on a platform text decoder.
  if (!Buffer.from(text, 'utf8').equals(buffer)) {
    throw new ToolError(
      'VALIDATION',
      'Response body is binary (not valid UTF-8) and cannot be written as a text file. ' +
        'Read it inline with network_get_response_body instead.',
      {
        toolName: 'network_get_request',
        details: { binaryBody: true, sizeBytes: buffer.length },
      },
    );
  }
  return { text, sizeBytes: buffer.length };
}

async function writeBodyFile(
  requestedPath: string,
  text: string,
  sizeBytes: number,
  bodyMaxSize: number,
): Promise<{ filePath: string; sizeBytes: number }> {
  if (sizeBytes > bodyMaxSize) {
    throw new ToolError(
      'VALIDATION',
      `Body is ${sizeBytes} bytes, exceeding bodyMaxSize (${bodyMaxSize}). ` +
        'Increase bodyMaxSize to write it to a file.',
      {
        toolName: 'network_get_request',
        details: { bodyTooLarge: true, sizeBytes, bodyMaxSize },
      },
    );
  }
  const filePath = await writeOutputFile(requestedPath, text, {
    allowedRoots: getSafeOutputRoots(),
    allowedRootsDescription: 'project root or system temp directory',
  });
  return { filePath, sizeBytes };
}

/** Newest captured request; ties keep the later entry. */
function pickLatestRequest(requests: NetworkRequestPayload[]): NetworkRequestPayload | undefined {
  let latest = requests[0];
  if (!latest) return undefined;
  let latestTimestamp =
    typeof latest.timestamp === 'number' ? latest.timestamp : Number.NEGATIVE_INFINITY;

  for (const request of requests) {
    const timestamp =
      typeof request.timestamp === 'number' ? request.timestamp : Number.NEGATIVE_INFINITY;
    if (timestamp >= latestTimestamp) {
      latest = request;
      latestTimestamp = timestamp;
    }
  }
  return latest;
}

async function attachRequestFile(
  payload: Record<string, unknown>,
  requestBody: string | undefined,
  requestFilePath: string | undefined,
  bodyMaxSize: number,
): Promise<void> {
  if (!requestFilePath) return;
  if (requestBody === undefined || requestBody.length === 0) {
    payload.requestFileUnavailable = true;
    payload.requestFileUnavailableReason = 'no_request_body';
    return;
  }
  payload.requestFile = await writeBodyFile(
    requestFilePath,
    requestBody,
    Buffer.byteLength(requestBody, 'utf8'),
    bodyMaxSize,
  );
}

async function attachResponseFile(
  payload: Record<string, unknown>,
  responseBody: RawBody | { unavailableReason: string } | undefined,
  responseFilePath: string | undefined,
  bodyMaxSize: number,
): Promise<void> {
  if (!responseFilePath || !responseBody) return;
  if ('unavailableReason' in responseBody) {
    payload.responseFileUnavailable = true;
    payload.responseFileUnavailableReason = responseBody.unavailableReason;
    return;
  }
  const decoded = decodeBodyForFile(responseBody);
  payload.responseFile = await writeBodyFile(
    responseFilePath,
    decoded.text,
    decoded.sizeBytes,
    bodyMaxSize,
  );
}

export async function handleNetworkGetRequest(
  deps: NetworkHandlerDeps,
  getMergedRequests: (options?: {
    includePreservedRequests?: boolean;
  }) => Promise<NetworkRequestPayload[]>,
  detailedDataManager: { smartHandle: (data: unknown, threshold: number) => unknown },
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  try {
    const requestedId = asOptionalString(args.requestId)?.trim();
    const includeBody = parseBooleanArg(args.includeBody, true);
    const bodyMaxSize = parseNumberArg(args.bodyMaxSize, {
      defaultValue: DEFAULT_BODY_MAX_SIZE,
      min: 1,
      max: MAX_BODY_MAX_SIZE,
      integer: true,
    });
    const requestFilePath = asOptionalString(args.requestFilePath)?.trim() || undefined;
    const responseFilePath = asOptionalString(args.responseFilePath)?.trim() || undefined;

    // Archived (previous-navigation) records are addressable by their stable
    // requestId, so detail lookup always sees the preserved ring too.
    const requests = await getMergedRequests({ includePreservedRequests: true });
    const latest = requestedId && requestedId.length > 0 ? undefined : pickLatestRequest(requests);
    const requestId =
      requestedId && requestedId.length > 0 ? requestedId : (latest?.requestId ?? '');

    if (!requestId) {
      return R.fail('No network requests captured yet')
        .merge({
          available: false,
          hint:
            'Enable network monitoring (network_enable), then navigate or trigger the target ' +
            'request before calling network_get_request without a requestId.',
        })
        .json();
    }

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
      ...(latest ? { selection: 'latest' } : {}),
      ...fields,
      ...redirectMetadata(record, activityRequest),
    };

    const requestBody =
      asOptionalString(activityRequest?.postData) ?? asOptionalString(record?.postData);
    await attachRequestFile(payload, requestBody, requestFilePath, bodyMaxSize);

    const responseBody =
      includeBody || responseFilePath ? await readResponseBody(deps, requestId) : undefined;
    await attachResponseFile(payload, responseBody, responseFilePath, bodyMaxSize);

    if (includeBody && responseBody) {
      Object.assign(payload, buildBodyFields(responseBody, bodyMaxSize));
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
