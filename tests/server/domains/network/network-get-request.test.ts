import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CodeCollectorMirror,
  ConsoleMonitorMirror,
} from '@tests/server/domains/shared/mock-factories';
import {
  createCodeCollectorMock,
  createConsoleMonitorMock,
  parseJson,
} from '@tests/server/domains/shared/mock-factories';
import { TEST_URLS, withPath } from '@tests/shared/test-urls';

const smartHandleThresholds = vi.hoisted(() => ({ values: [] as number[] }));

vi.mock('@src/utils/DetailedDataManager', () => ({
  DetailedDataManager: {
    getInstance: () => ({
      smartHandle: (payload: unknown, threshold?: number) => {
        if (threshold !== undefined) smartHandleThresholds.values.push(threshold);
        return payload;
      },
    }),
  },
}));

vi.mock('@modules/monitor/PerformanceMonitor', () => ({ PerformanceMonitor: vi.fn() }));

import { NETWORK_SMART_HANDLE_THRESHOLD_BYTES } from '@src/constants';
import { CoreHandlers } from '@server/domains/network/handlers/core-handlers';
import type { NetworkHandlerDeps } from '@server/domains/network/handlers/shared';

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

interface RequestDetailResponse {
  success: boolean;
  error?: string;
  message?: string;
  available?: boolean;
  requestId?: string;
  url?: string;
  method?: string;
  status?: number | null;
  mimeType?: string | null;
  resourceType?: string | null;
  timing?: unknown;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestCookies?: CookiePair[];
  responseCookies?: ResponseCookie[];
  body?: string;
  bodySize?: number;
  truncated?: boolean;
  base64Encoded?: boolean;
  bodyUnavailable?: boolean;
  bodyUnavailableReason?: string;
}

interface RequestsResponse {
  success: boolean;
  requests: Array<{ requestId?: string; url?: string; type?: string }>;
  total: number;
  page?: {
    offset: number;
    limit: number;
    returned: number;
    totalAfterFilter: number;
    hasMore: boolean;
    nextOffset: number | null;
  };
  staticResourcesExcluded?: number;
  staticFilterNote?: string;
  filters?: Record<string, unknown>;
}

function requestRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: 'req-1',
    url: withPath(TEST_URLS.root, 'api/users?page=1'),
    method: 'GET',
    type: 'XHR',
    timestamp: 1_700_000_000,
    ...overrides,
  };
}

describe('network_get_request', () => {
  let collector: CodeCollectorMirror;
  let consoleMonitor: ConsoleMonitorMirror;
  let handler: CoreHandlers;

  beforeEach(() => {
    vi.clearAllMocks();
    smartHandleThresholds.values.length = 0;
    collector = createCodeCollectorMock();
    consoleMonitor = createConsoleMonitorMock();
    handler = new CoreHandlers({
      collector: collector as unknown as NetworkHandlerDeps['collector'],
      consoleMonitor: consoleMonitor as unknown as NetworkHandlerDeps['consoleMonitor'],
    });
  });

  it('returns request metadata, headers, and parsed request/response cookies', async () => {
    const setCookie = [
      'sid=xyz; Path=/; Domain=example.test; Expires=Wed, 21 Oct 2025 07:28:00 GMT; HttpOnly; Secure; SameSite=Lax',
      'pref=light; Path=/; SameSite=Strict',
    ].join('\n');

    consoleMonitor.getNetworkRequests.mockReturnValue([
      requestRecord({
        headers: {
          Cookie: 'session=abc; theme=dark',
          Accept: 'application/json',
        },
      }),
    ]);
    consoleMonitor.getNetworkActivity.mockReturnValue({
      response: {
        status: 200,
        mimeType: 'application/json',
        timing: { receiveHeadersEnd: 42 },
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': setCookie,
        },
      },
    } as unknown as { response?: unknown });
    consoleMonitor.getResponseBody.mockResolvedValue({
      body: '{"ok":true}',
      base64Encoded: false,
    });

    const body = parseJson<RequestDetailResponse>(
      await handler.handleNetworkGetRequest({ requestId: 'req-1' }),
    );

    expect(body.success).toBe(true);
    expect(body.available).toBe(true);
    expect(body.requestId).toBe('req-1');
    expect(body.url).toBe(withPath(TEST_URLS.root, 'api/users?page=1'));
    expect(body.method).toBe('GET');
    expect(body.status).toBe(200);
    expect(body.mimeType).toBe('application/json');
    expect(body.resourceType).toBe('XHR');
    expect(body.timing).toEqual({ receiveHeadersEnd: 42 });
    expect(body.requestHeaders).toMatchObject({
      Cookie: 'session=abc; theme=dark',
      Accept: 'application/json',
    });
    expect(body.responseHeaders?.['Set-Cookie']).toBe(setCookie);
    expect(body.requestCookies).toEqual([
      { name: 'session', value: 'abc' },
      { name: 'theme', value: 'dark' },
    ]);
    expect(body.responseCookies).toEqual([
      {
        name: 'sid',
        value: 'xyz',
        domain: 'example.test',
        path: '/',
        expires: 'Wed, 21 Oct 2025 07:28:00 GMT',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
      },
      { name: 'pref', value: 'light', path: '/', sameSite: 'Strict' },
    ]);
    expect(body.body).toBe('{"ok":true}');
    expect(body.bodySize).toBe(11);
    expect(body.truncated).toBe(false);
    expect(body.base64Encoded).toBe(false);
    expect(smartHandleThresholds.values).toEqual([NETWORK_SMART_HANDLE_THRESHOLD_BYTES]);
  });

  it('omits the body when includeBody=false and does not fetch it', async () => {
    consoleMonitor.getNetworkRequests.mockReturnValue([requestRecord()]);
    consoleMonitor.getNetworkActivity.mockReturnValue({
      response: { status: 200, mimeType: 'text/plain', headers: {} },
    } as unknown as { response?: unknown });

    const body = parseJson<RequestDetailResponse>(
      await handler.handleNetworkGetRequest({ requestId: 'req-1', includeBody: false }),
    );

    expect(body.success).toBe(true);
    expect(body.body).toBeUndefined();
    expect(body.bodySize).toBeUndefined();
    expect(body.truncated).toBeUndefined();
    expect(consoleMonitor.getResponseBody).not.toHaveBeenCalled();
  });

  it('truncates the body at bodyMaxSize and reports the original size', async () => {
    consoleMonitor.getNetworkRequests.mockReturnValue([requestRecord()]);
    consoleMonitor.getNetworkActivity.mockReturnValue({
      response: { status: 200, mimeType: 'text/plain', headers: {} },
    } as unknown as { response?: unknown });
    consoleMonitor.getResponseBody.mockResolvedValue({
      body: 'x'.repeat(250),
      base64Encoded: false,
    });

    const body = parseJson<RequestDetailResponse>(
      await handler.handleNetworkGetRequest({ requestId: 'req-1', bodyMaxSize: 100 }),
    );

    expect(body.success).toBe(true);
    expect(body.body).toBe('x'.repeat(100));
    expect(body.bodySize).toBe(250);
    expect(body.truncated).toBe(true);
  });

  it('returns a soft failure for an unknown requestId', async () => {
    consoleMonitor.getNetworkRequests.mockReturnValue([]);
    consoleMonitor.getNetworkActivity.mockReturnValue({});

    const body = parseJson<RequestDetailResponse>(
      await handler.handleNetworkGetRequest({ requestId: 'missing-id' }),
    );

    expect(body.success).toBe(false);
    expect(body.available).toBe(false);
    expect(body.requestId).toBe('missing-id');
    expect(body.error).toContain('missing-id');
    expect(body.message).toContain('missing-id');
  });

  it('filters by case-insensitive resourceTypes', async () => {
    consoleMonitor.getNetworkRequests.mockReturnValue([
      requestRecord({ requestId: '1', type: 'XHR' }),
      requestRecord({ requestId: '2', type: 'Fetch' }),
      requestRecord({ requestId: '3', type: 'Document' }),
      requestRecord({ requestId: '4', type: 'Image' }),
    ]);

    const body = parseJson<RequestsResponse>(
      await handler.handleNetworkGetRequests({ resourceTypes: ['xhr', 'FETCH'] }),
    );

    expect(body.success).toBe(true);
    expect(body.total).toBe(2);
    expect(body.requests.map((request) => request.requestId)).toEqual(['1', '2']);
  });

  it('uses pageIdx/pageSize aliases and lets them win over offset/limit', async () => {
    consoleMonitor.getNetworkRequests.mockReturnValue(
      Array.from({ length: 6 }, (_, index) =>
        requestRecord({ requestId: String(index + 1), type: 'XHR' }),
      ),
    );

    const body = parseJson<RequestsResponse>(
      await handler.handleNetworkGetRequests({
        offset: 0,
        limit: 5,
        pageIdx: 1,
        pageSize: 2,
      }),
    );

    expect(body.total).toBe(2);
    expect(body.requests.map((request) => request.requestId)).toEqual(['3', '4']);
    expect(body.page).toMatchObject({
      offset: 2,
      limit: 2,
      returned: 2,
      hasMore: true,
      nextOffset: 4,
    });
  });

  it('excludes texttrack/other and the usual static types when includeStatic=false', async () => {
    consoleMonitor.getNetworkRequests.mockReturnValue([
      requestRecord({ requestId: 'xhr', type: 'XHR' }),
      requestRecord({ requestId: 'doc', type: 'Document' }),
      requestRecord({ requestId: 'script', type: 'Script' }),
      requestRecord({ requestId: 'img', type: 'Image' }),
      requestRecord({ requestId: 'font', type: 'Font' }),
      requestRecord({ requestId: 'css', type: 'Stylesheet' }),
      requestRecord({ requestId: 'media', type: 'Media' }),
      requestRecord({ requestId: 'manifest', type: 'Manifest' }),
      requestRecord({ requestId: 'ping', type: 'Ping' }),
      requestRecord({ requestId: 'track', type: 'TextTrack' }),
      requestRecord({ requestId: 'other', type: 'Other' }),
    ]);

    const body = parseJson<RequestsResponse>(
      await handler.handleNetworkGetRequests({ includeStatic: false }),
    );

    expect(body.success).toBe(true);
    expect(body.requests.map((request) => request.requestId)).toEqual(['xhr', 'doc', 'script']);
    expect(body.staticResourcesExcluded).toBe(8);
    expect(body.staticFilterNote).toContain('includeStatic=false');
  });

  it('leaves the default static-resource behavior unchanged when includeStatic is absent', async () => {
    consoleMonitor.getNetworkRequests.mockReturnValue([
      requestRecord({ requestId: 'xhr', type: 'XHR' }),
      requestRecord({ requestId: 'img', type: 'Image' }),
    ]);

    const body = parseJson<RequestsResponse>(await handler.handleNetworkGetRequests({}));

    expect(body.requests.map((request) => request.requestId)).toEqual(['xhr']);
    expect(body.staticResourcesExcluded).toBe(1);
  });
});
