import { R } from '@server/domains/shared/ResponseBuilder';
import { NETWORK_SMART_HANDLE_THRESHOLD_BYTES } from '@src/constants';
import type { ToolResponse } from '@server/types';
import {
  STATIC_RESOURCE_TYPES,
  TYPE_SORT_PRIORITY,
  DEFAULT_SORT_PRIORITY,
  isFiniteNumber,
  asOptionalString,
  asOptionalStringArray,
  type NetworkRequestPayload,
} from './network-types';
import { parseNumberArg, parseBooleanArg } from './shared';
import { ToolError } from '@errors/ToolError';
import { compileSafeRegex } from '@utils/safeRegExp';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const LONG_HEX_RE = /\/[0-9a-f]{16,}(?=[/?#]|$)/gi;
const NUMERIC_ID_RE = /\/\d{2,}(?=[/?#]|$)/g;

/** Numeric argument that stays `undefined` when truly absent (defaults must not apply). */
function parseOptionalFiniteNumber(value: unknown): number | undefined {
  if (isFiniteNumber(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function normalizeUrlToPattern(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    let path = url.pathname;
    path = path.replace(UUID_RE, '{id}');
    path = path.replace(LONG_HEX_RE, '/{id}');
    path = path.replace(NUMERIC_ID_RE, '/{id}');
    return `${url.origin}${path}`;
  } catch {
    return rawUrl;
  }
}

/**
 * Extract the HTTP response status from a captured request payload. The merged
 * payload carries the CDP/Playwright NetworkRequest shape (response.status) via
 * its index signature; some captures also surface status at the top level.
 * Returns undefined when no response status was captured (request in flight or
 * blocked before headers arrived) — callers filtering by status exclude these.
 */
function getRequestStatus(req: NetworkRequestPayload): number | undefined {
  const response = req.response;
  if (response !== null && typeof response === 'object') {
    const status = (response as Record<string, unknown>).status;
    if (typeof status === 'number') return status;
  }
  if (typeof req.status === 'number') return req.status;
  return undefined;
}

/**
 * Match a captured status against a statusCode filter expression.
 * - Exact: "404" → status === 404
 * - Class: "4xx" / "5xx" / "2xx" → status in [N00, N00+100)
 * Unparseable filters match nothing; undefined status never matches.
 */
function matchesStatusCode(status: number | undefined, filter: string): boolean {
  if (status === undefined) return false;
  const trimmed = filter.trim();
  const classMatch = /^(\d)xx$/i.exec(trimmed);
  if (classMatch) {
    const hundred = Number.parseInt(classMatch[1]!, 10) * 100;
    return status >= hundred && status < hundred + 100;
  }
  const exact = Number.parseInt(trimmed, 10);
  if (Number.isNaN(exact)) return false;
  return status === exact;
}

export interface RequestFilterOptions {
  url?: string;
  urlRegex?: string;
  method?: string;
  sinceTimestamp?: number;
  sinceRequestId?: string;
  tail?: number;
  limit: number;
  offset: number;
  autoEnabled: boolean;
  fields?: string[];
  statusCode?: string;
  deduplicateUrls?: boolean;
  /** Case-insensitive resource types to keep (e.g. ['xhr', 'fetch']). */
  resourceTypes?: string[];
  /** When false, drop every static resource type regardless of other filters. */
  includeStatic?: boolean;
  /** When true, the request list already includes preserved-navigation records. */
  includePreservedRequests?: boolean;
}

function hasAnyRequestFilter(filters: RequestFilterOptions): boolean {
  return !!(
    filters.url ||
    filters.urlRegex ||
    (filters.method && filters.method.toUpperCase() !== 'ALL') ||
    filters.sinceTimestamp ||
    filters.sinceRequestId ||
    filters.tail ||
    filters.statusCode ||
    filters.includeStatic === false ||
    (filters.resourceTypes && filters.resourceTypes.length > 0)
  );
}

/** Apply the ordered filter chain (type default, cursor/time, url, method, status, tail, sort). */
function filterRequestList(
  requests: NetworkRequestPayload[],
  filters: RequestFilterOptions,
): { filtered: NetworkRequestPayload[]; excludedStaticCount: number } {
  let filtered = requests;
  let excludedStaticCount = 0;

  // Static resources are part of an audit trail, so they are included by
  // default. Only an explicit includeStatic=false drops them; this keeps the
  // documented default (includeStatic=true) and `network_get_stats` counts in
  // agreement.
  if (filters.includeStatic === false) {
    const beforeTypeFilter = filtered.length;
    filtered = filtered.filter((r) => !STATIC_RESOURCE_TYPES[(r.type ?? '').toLowerCase()]);
    excludedStaticCount = beforeTypeFilter - filtered.length;
  }

  if (filters.resourceTypes && filters.resourceTypes.length > 0) {
    const wanted = new Set(filters.resourceTypes.map((type) => type.trim().toLowerCase()));
    filtered = filtered.filter((req) => wanted.has((req.type ?? '').toLowerCase()));
  }

  // sinceRequestId filter
  if (filters.sinceRequestId) {
    const idx = filtered.findIndex((r) => r.requestId === filters.sinceRequestId);
    if (idx >= 0) {
      filtered = filtered.slice(idx + 1);
    }
  }

  // sinceTimestamp filter
  if (filters.sinceTimestamp !== undefined) {
    filtered = filtered.filter((r) => (r.timestamp ?? 0) > filters.sinceTimestamp!);
  }

  // URL filter: regex takes precedence over substring
  if (filters.urlRegex) {
    if (filters.urlRegex.length > 500) {
      throw new ToolError('VALIDATION', 'urlRegex too long (max 500 characters)');
    }
    // User-supplied by design; the shared guard caps the length and rejects
    // nested quantifiers, so no per-URL timing probe is needed — a probe on the
    // first URL cannot bound the cost of the remaining 1000+ URLs anyway.
    let re: RegExp;
    try {
      re = compileSafeRegex(filters.urlRegex, 'i');
    } catch (error) {
      // `compileSafeRegex` throws a plain Error; re-classify so the failure is
      // not surfaced as an unclassified runtime error.
      throw new ToolError('VALIDATION', error instanceof Error ? error.message : String(error), {
        cause: error instanceof Error ? error : undefined,
      });
    }
    filtered = filtered.filter((req) => re.test(req.url));
  } else if (filters.url) {
    const urlLower = filters.url.toLowerCase();
    filtered = filtered.filter((req) => req.url.toLowerCase().includes(urlLower));
  }

  if (filters.method && filters.method.toUpperCase() !== 'ALL') {
    const method = filters.method.toUpperCase();
    filtered = filtered.filter((req) => req.method.toUpperCase() === method);
  }

  // statusCode filter: exact ("404") or class ("4xx"/"5xx"). Requests without a
  // captured response status are excluded when this filter is set.
  if (filters.statusCode) {
    const statusCode = filters.statusCode;
    filtered = filtered.filter((req) => matchesStatusCode(getRequestStatus(req), statusCode));
  }

  // tail filter
  if (filters.tail !== undefined && filtered.length > filters.tail) {
    filtered = filtered.slice(-filters.tail);
  }

  // Smart sort
  filtered.sort(
    (a, b) =>
      (TYPE_SORT_PRIORITY[a.type ?? ''] ?? DEFAULT_SORT_PRIORITY) -
      (TYPE_SORT_PRIORITY[b.type ?? ''] ?? DEFAULT_SORT_PRIORITY),
  );

  return { filtered, excludedStaticCount };
}

/** Group paginated requests into endpoint patterns for the deduplicated view. */
function deduplicateRequestUrls(
  requests: NetworkRequestPayload[],
): Array<{ pattern: string; method: string; count: number; example: string }> {
  const patternMap = new Map<
    string,
    { pattern: string; method: string; count: number; example: string }
  >();
  for (const req of requests) {
    const pattern = normalizeUrlToPattern(req.url);
    const key = `${req.method.toUpperCase()} ${pattern}`;
    const existing = patternMap.get(key);
    if (existing) {
      existing.count++;
    } else {
      patternMap.set(key, {
        pattern,
        method: req.method.toUpperCase(),
        count: 1,
        example: req.url,
      });
    }
  }
  return [...patternMap.values()].toSorted((a, b) => b.count - a.count);
}

/** Strip every field not explicitly requested (used to shrink large payloads). */
function pickRequestFields(
  requests: NetworkRequestPayload[],
  fields: string[] | undefined,
): Array<NetworkRequestPayload | Record<string, unknown>> {
  if (!fields) return requests;
  return requests.map((r) => {
    const picked: Record<string, unknown> = {};
    for (const f of fields) {
      if (f in r) picked[f] = r[f];
    }
    return picked;
  });
}

export function applyRequestFilters(
  requests: NetworkRequestPayload[],
  filters: RequestFilterOptions,
) {
  const {
    url,
    urlRegex,
    method,
    sinceTimestamp,
    sinceRequestId,
    tail,
    limit,
    offset,
    autoEnabled,
    fields,
    statusCode,
    deduplicateUrls,
    resourceTypes,
    includeStatic,
  } = filters;
  const originalCount = requests.length;
  const allUrls = requests.map((r) => r.url);
  const hasAnyFilter = hasAnyRequestFilter(filters);

  const { filtered, excludedStaticCount } = filterRequestList(requests, filters);
  const beforeLimit = filtered.length;
  const paged = filtered.slice(offset, offset + limit);
  const hasMore = offset + paged.length < beforeLimit;

  const filterMiss =
    beforeLimit === 0 && originalCount > 0 && !!(url || (method && method.toUpperCase() !== 'ALL'));
  const urlSamples = filterMiss ? allUrls.slice(0, 10).map((u) => u.substring(0, 120)) : undefined;

  // URL deduplication: normalize URLs to endpoint patterns
  if (deduplicateUrls) {
    const endpoints = deduplicateRequestUrls(paged);
    return {
      finalPayload: {
        message: ` Deduplicated ${paged.length} requests into ${endpoints.length} unique endpoint(s)`,
        endpoints,
        totalRequests: paged.length,
        uniqueEndpoints: endpoints.length,
        stats: {
          totalCaptured: originalCount,
          afterFilter: beforeLimit,
        },
        filtered: hasAnyFilter,
        monitoring: { autoEnabled },
      },
    };
  }

  const finalRequests = pickRequestFields(paged, fields);

  return {
    finalPayload: {
      message: ` Retrieved ${paged.length} network request(s)`,
      requests: finalRequests,
      total: paged.length,
      page: {
        offset,
        limit,
        returned: paged.length,
        totalAfterFilter: beforeLimit,
        hasMore,
        nextOffset: hasMore ? offset + paged.length : null,
      },
      stats: {
        totalCaptured: originalCount,
        afterFilter: beforeLimit,
        returned: paged.length,
        truncated: beforeLimit > offset + limit,
      },
      filtered: hasAnyFilter,
      filters: {
        url,
        urlRegex,
        method,
        statusCode,
        sinceTimestamp,
        sinceRequestId,
        tail,
        limit,
        offset,
        ...(resourceTypes && resourceTypes.length > 0 ? { resourceTypes } : {}),
        ...(includeStatic === false ? { includeStatic } : {}),
        ...(filters.includePreservedRequests ? { includePreservedRequests: true } : {}),
      },
      monitoring: {
        autoEnabled,
      },
      ...(filterMiss && {
        filterMiss: true,
        hint:
          `URL filter "${url}" matched 0 of ${originalCount} captured requests. Check urlSamples to verify the ` +
          `correct filter substring.`,
        urlSamples,
      }),
      tip:
        paged.length > 0
          ? 'Use network_get_response_body(requestId) to get response content'
          : undefined,
      ...(excludedStaticCount > 0 && {
        staticResourcesExcluded: excludedStaticCount,
        staticFilterNote:
          `${excludedStaticCount} static resources ` +
          `(Image/Font/Stylesheet/Media/Manifest/Ping/TextTrack/Other) ` +
          `excluded because includeStatic=false.`,
      }),
      ...(originalCount > 100 &&
        !hasAnyFilter && {
          optimizationHint: `${originalCount} requests captured. Use url/method filters to reduce payload size.`,
        }),
    },
  };
}

function buildEmptyRequestsResponse(
  autoEnabled: boolean,
  preservedNavigationCount = 0,
): ToolResponse {
  return R.ok()
    .merge({
      message: 'No network requests captured yet',
      requests: [],
      total: 0,
      preservedNavigationCount,
      hint: 'Network monitoring is enabled, but no requests have been captured',
      possibleReasons: [
        "1. You haven't navigated to any page yet (use page_navigate)",
        '2. The page has already loaded before network monitoring was enabled',
        "3. The page doesn't make any network requests",
        '4. The page uses frontend-wrapped fetch/XHR not captured by CDP',
      ],
      recommended_actions: [
        'console_inject_fetch_interceptor() — capture frontend-wrapped fetch calls (SPAs, React, Vue)',
        'console_inject_xhr_interceptor() — capture XMLHttpRequest calls',
        'page_navigate(url, enableNetworkMonitoring=true) — re-navigate with monitoring enabled',
      ],
      nextAction:
        'Call console_inject_fetch_interceptor(), then re-navigate or trigger the target action',
      monitoring: { autoEnabled },
    })
    .json();
}

export async function handleNetworkGetRequests(
  getMergedRequests: (options?: {
    includePreservedRequests?: boolean;
  }) => Promise<NetworkRequestPayload[]>,
  ensureNetworkEnabled: (options: { autoEnable: boolean; enableExceptions: boolean }) => Promise<{
    enabled: boolean;
    autoEnabled: boolean;
    error?: string;
  }>,
  buildNotEnabledResponse: (autoEnable: boolean, error?: string) => ToolResponse,
  detailedDataManager: { smartHandle: (data: unknown, threshold: number) => unknown },
  args: Record<string, unknown>,
  getPreservedNavigationCount?: () => number,
): Promise<ToolResponse> {
  try {
    const autoEnable = parseBooleanArg(args.autoEnable, true);
    const enableExceptions = parseBooleanArg(args.enableExceptions, true);
    const includePreservedRequests = parseBooleanArg(args.includePreservedRequests, false);
    const networkState = await ensureNetworkEnabled({
      autoEnable,
      enableExceptions,
    });

    if (!networkState.enabled) {
      return buildNotEnabledResponse(autoEnable, networkState.error);
    }

    const url = asOptionalString(args.url);
    const urlRegex = asOptionalString(args.urlRegex);
    const method = asOptionalString(args.method);
    const sinceTimestamp = isFiniteNumber(args.sinceTimestamp) ? args.sinceTimestamp : undefined;
    const sinceRequestId = asOptionalString(args.sinceRequestId);
    const tail = isFiniteNumber(args.tail) && args.tail > 0 ? Math.floor(args.tail) : undefined;
    const statusCode = asOptionalString(args.statusCode);
    const deduplicateUrls = parseBooleanArg(args.deduplicateUrls, false);
    const includeStatic = parseBooleanArg(args.includeStatic, true);
    const resourceTypes = asOptionalStringArray(args.resourceTypes)
      ?.map((type) => type.trim().toLowerCase())
      .filter((type) => type.length > 0);
    const rawFields = args.fields;
    const fields: string[] | undefined =
      Array.isArray(rawFields) && rawFields.length > 0
        ? rawFields.filter((f): f is string => typeof f === 'string')
        : undefined;

    // pageIdx/pageSize are aliases for offset/limit. When both forms are
    // present the page form wins; pageIdx is interpreted against the effective
    // page size, matching the upstream 0-based page contract.
    const pageSize = parseOptionalFiniteNumber(args.pageSize);
    const pageIdx = parseOptionalFiniteNumber(args.pageIdx);
    const limit =
      pageSize !== undefined
        ? Math.min(1000, Math.max(1, Math.trunc(pageSize)))
        : parseNumberArg(args.limit, {
            defaultValue: 100,
            min: 1,
            max: 1000,
            integer: true,
          });
    const offset =
      pageIdx !== undefined
        ? Math.max(0, Math.trunc(pageIdx)) * limit
        : parseNumberArg(args.offset, {
            defaultValue: 0,
            min: 0,
            integer: true,
          });

    const requests = await getMergedRequests({ includePreservedRequests });
    const preservedNavigationCount = getPreservedNavigationCount?.() ?? 0;

    if (requests.length === 0) {
      return buildEmptyRequestsResponse(networkState.autoEnabled, preservedNavigationCount);
    }

    const result = applyRequestFilters(requests as NetworkRequestPayload[], {
      url,
      urlRegex,
      method,
      statusCode,
      sinceTimestamp,
      sinceRequestId,
      tail,
      limit,
      offset,
      autoEnabled: networkState.autoEnabled,
      fields,
      deduplicateUrls,
      resourceTypes,
      includeStatic,
      includePreservedRequests,
    });

    const processedResult = await detailedDataManager.smartHandle(
      { ...result.finalPayload, preservedNavigationCount },
      NETWORK_SMART_HANDLE_THRESHOLD_BYTES,
    );
    return R.ok()
      .merge(processedResult as Record<string, unknown>)
      .merge(
        preservedNavigationCount > 0 && !includePreservedRequests
          ? {
              preservedNavigationHint:
                `${preservedNavigationCount} archived main-frame navigation(s) are omitted. ` +
                'Set includePreservedRequests=true to include document/redirect chains ' +
                '(each request carries hopCount and redirectChain).',
            }
          : {},
      )
      .json();
  } catch (error) {
    return R.fail(error).json();
  }
}
