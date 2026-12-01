import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolResponse } from '@server/types';
import { buildTestUrl, TEST_HOSTS, TEST_URLS } from '@tests/shared/test-urls';
import {
  handleNetworkGetCertStatus,
  handleNetworkGetCookieDecisions,
  handleNetworkGetRawHeaders,
  handleNetworkGetTimingDetails,
  handleNetworkReplayXhr,
  type ExtraInfoDeps,
  type ReplaySessionHandle,
} from '@server/domains/network/handlers/extra-info-handlers';

/** Fixture URLs for the list-form assertions (placeholder hosts live only in test-urls.ts). */
const URL_A_X = buildTestUrl('a', { path: 'x' });
const URL_A_Y = buildTestUrl('a', { path: 'y' });
const URL_A_API = buildTestUrl('a', { path: 'api' });
const URL_A_STATIC = buildTestUrl('a', { path: 'static' });
const URL_A_1 = buildTestUrl('a', { path: '1' });
const URL_A_2 = buildTestUrl('a', { path: '2' });
const URL_A_A = buildTestUrl('a', { path: 'a' });
const URL_A_B = buildTestUrl('a', { path: 'b' });
const URL_A_ROOT = buildTestUrl('a', { path: '/' });
const URL_A_HTTP_ROOT = buildTestUrl('a', { scheme: 'http', path: '/' });
const URL_B_C = buildTestUrl('b', { path: 'c' });

function parseBody(response: ToolResponse): Record<string, any> {
  const block = response.content.find((entry) => entry.type === 'text');
  if (!block || !('text' in block)) {
    throw new Error('response has no text block');
  }
  return JSON.parse(block.text);
}

interface FakeMonitor {
  activities: Map<string, any>;
  requests: Map<string, any>;
  responses: any[];
  extras: Map<string, any>;
  list: Array<{ requestId: string; url?: string; extra: any }>;
  captureCalls: boolean[];
  getActivity: (requestId: string) => any;
  getRequest: (requestId: string) => any;
  getExtraInfo: (requestId: string) => any;
  listExtraInfo: (filter?: { url?: string; limit?: number }) => any[];
  setCaptureExtraInfo: (enabled: boolean) => void;
  getResponses: (filter?: { url?: string; status?: number; limit?: number }) => any[];
}

function createMonitor(): FakeMonitor {
  const monitor: FakeMonitor = {
    activities: new Map(),
    requests: new Map(),
    responses: [],
    extras: new Map(),
    list: [],
    captureCalls: [],
    getActivity: (requestId: string) => monitor.activities.get(requestId) ?? {},
    getRequest: (requestId: string) => monitor.requests.get(requestId),
    getExtraInfo: (requestId: string) => monitor.extras.get(requestId),
    listExtraInfo: (filter) => {
      let records = [...monitor.list];
      if (filter?.url) {
        const needle = filter.url.toLowerCase();
        records = records.filter((record) => (record.url ?? '').toLowerCase().includes(needle));
      }
      return filter?.limit === undefined ? records : records.slice(0, filter.limit);
    },
    setCaptureExtraInfo: (enabled: boolean) => {
      monitor.captureCalls.push(enabled);
    },
    getResponses: (filter) => {
      let records = [...monitor.responses];
      if (filter?.url) {
        const needle = filter.url.toLowerCase();
        records = records.filter((record) => record.url.toLowerCase().includes(needle));
      }
      if (typeof filter?.limit === 'number') {
        records = records.slice(-filter.limit);
      }
      return records;
    },
  };
  return monitor;
}

function createDeps(
  monitor: FakeMonitor | null,
  overrides: Partial<ExtraInfoDeps> = {},
): ExtraInfoDeps {
  return {
    getNetworkMonitor: () => monitor as never,
    ...overrides,
  };
}

function createSession() {
  return {
    send: vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({})),
    detach: vi.fn(async () => {}),
  };
}

describe('extra-info handlers', () => {
  let monitor: FakeMonitor;

  beforeEach(() => {
    monitor = createMonitor();
  });

  describe('resolveMonitor / capture opt-in', () => {
    it('fails every outlet with the enable hint when no monitor exists', async () => {
      const deps = createDeps(null);

      for (const handler of [
        handleNetworkGetCookieDecisions,
        handleNetworkGetRawHeaders,
        handleNetworkGetTimingDetails,
        handleNetworkReplayXhr,
        handleNetworkGetCertStatus,
      ]) {
        const body = parseBody(await handler(deps, { requestId: 'r1' }));
        expect(body.success).toBe(false);
        expect(body.error).toContain('not active');
      }
    });

    it('forwards capture=true through the injected owner callback', async () => {
      const setCaptureExtraInfo = vi.fn();
      const deps = createDeps(monitor, { setCaptureExtraInfo });

      await handleNetworkGetCookieDecisions(deps, { capture: true });

      expect(setCaptureExtraInfo).toHaveBeenCalledWith(true);
      // The owner remembers it — no need to poke the live monitor as well.
      expect(monitor.captureCalls).toEqual([]);
    });

    it('falls back to the live monitor when no owner callback is injected', async () => {
      const deps = createDeps(monitor);

      await handleNetworkGetRawHeaders(deps, { capture: true });

      expect(monitor.captureCalls).toEqual([true]);
    });

    it('leaves capture alone when the arg is absent or not strictly true', async () => {
      const setCaptureExtraInfo = vi.fn();
      const deps = createDeps(monitor, { setCaptureExtraInfo });

      await handleNetworkGetCookieDecisions(deps, {});
      await handleNetworkGetCookieDecisions(deps, { capture: 'true' });

      expect(setCaptureExtraInfo).not.toHaveBeenCalled();
      expect(monitor.captureCalls).toEqual([]);
    });
  });

  describe('network_get_cookie_decisions', () => {
    it('returns the single record with cookie decisions and partition info', async () => {
      monitor.extras.set('req-1', {
        request: {
          associatedCookies: [{ cookie: { name: 'sid', value: 'abc' }, blockedReasons: [] }],
          cookiePartitionKey: { topLevelSite: TEST_URLS.root, hasCrossSiteAncestor: false },
          cookiePartitionKeyOpaque: false,
        },
        response: { blockedCookies: [{ name: 'tracker' }], exemptedCookies: [] },
      });

      const body = parseBody(
        await handleNetworkGetCookieDecisions(createDeps(monitor), {
          requestId: 'req-1',
        }),
      );

      expect(body.success).toBe(true);
      expect(body.requestId).toBe('req-1');
      expect(body.associatedCookies).toHaveLength(1);
      expect(body.cookiePartitionKey).toEqual({
        topLevelSite: TEST_URLS.root,
        hasCrossSiteAncestor: false,
      });
      expect(body.blockedCookies).toEqual([{ name: 'tracker' }]);
      expect(body.exemptedCookies).toEqual([]);
    });

    it('explains the capture window when the id has no ExtraInfo record', async () => {
      const body = parseBody(
        await handleNetworkGetCookieDecisions(createDeps(monitor), { requestId: 'unknown' }),
      );

      expect(body.success).toBe(false);
      expect(body.error).toContain('No ExtraInfo record captured for requestId: unknown');
    });

    it('lists recent records with their associated cookies', async () => {
      monitor.list = [
        {
          requestId: 'req-2',
          url: URL_A_X,
          extra: { request: { associatedCookies: [] } },
        },
        { requestId: 'req-1', url: URL_A_Y, extra: {} },
      ];

      const body = parseBody(await handleNetworkGetCookieDecisions(createDeps(monitor), {}));

      expect(body.success).toBe(true);
      expect(body.recordCount).toBe(2);
      expect(body.records[0]).toEqual({
        requestId: 'req-2',
        url: URL_A_X,
        associatedCookies: [],
      });
      expect(body.records[1].associatedCookies).toEqual([]);
    });

    it('defaults the list limit to 50 and passes url through', async () => {
      const listSpy = vi.spyOn(monitor, 'listExtraInfo');
      monitor.list = [
        { requestId: 'req-1', url: URL_A_API, extra: {} },
        { requestId: 'req-2', url: URL_A_STATIC, extra: {} },
      ];

      const body = parseBody(
        await handleNetworkGetCookieDecisions(createDeps(monitor), { url: 'API' }),
      );

      expect(listSpy).toHaveBeenCalledWith({ url: 'API', limit: 50 });
      expect(body.recordCount).toBe(1);
      expect(body.records[0].requestId).toBe('req-1');
    });
  });

  describe('network_get_raw_headers', () => {
    it('splits request and response header sources and includes redirect hops', async () => {
      monitor.extras.set('req-1', {
        request: {
          rawRequestHeaders: 'GET /api HTTP/1.1\r\nHost: a.test\r\n',
          headersText: 'GET /api HTTP/1.1\nHost: a.test\n',
        },
        requestHops: [{ rawRequestHeaders: 'GET /first HTTP/1.1\r\n' }],
        response: {
          rawResponseHeaders: 'HTTP/1.1 200 OK\r\n',
          headersText: 'HTTP/1.1 200 OK\n',
          statusCode: 200,
          resourceIPAddressSpace: 'Public',
        },
        responseHops: [{ statusCode: 302 }],
      });

      const body = parseBody(
        await handleNetworkGetRawHeaders(createDeps(monitor), { requestId: 'req-1' }),
      );

      expect(body.requestRawHeaders).toContain('Host: a.test');
      expect(body.requestHeadersText).toContain('Host: a.test');
      expect(body.responseRawHeaders).toBe('HTTP/1.1 200 OK\r\n');
      expect(body.responseHeadersText).toBe('HTTP/1.1 200 OK\n');
      expect(body.requestHops).toEqual([{ rawRequestHeaders: 'GET /first HTTP/1.1\r\n' }]);
      expect(body.responseHops).toEqual([{ statusCode: 302 }]);
      expect(body.statusCode).toBe(200);
      expect(body.resourceIPAddressSpace).toBe('Public');
      // The old collapsed field must be gone — request headers were never in it.
      expect(body).not.toHaveProperty('rawRequestHeaders');
      expect(body).not.toHaveProperty('headersText');
    });

    it('reports nulls and empty hop arrays when the sides are absent', async () => {
      monitor.extras.set('req-1', {});

      const body = parseBody(
        await handleNetworkGetRawHeaders(createDeps(monitor), { requestId: 'req-1' }),
      );

      expect(body.requestRawHeaders).toBeNull();
      expect(body.requestHeadersText).toBeNull();
      expect(body.responseRawHeaders).toBeNull();
      expect(body.responseHeadersText).toBeNull();
      expect(body.requestHops).toEqual([]);
      expect(body.responseHops).toEqual([]);
    });

    it('lists presence flags per request', async () => {
      monitor.list = [
        {
          requestId: 'req-1',
          url: URL_A_1,
          extra: {
            request: { rawRequestHeaders: 'raw', headersText: 'text' },
            response: { rawResponseHeaders: 'rraw' },
          },
        },
        { requestId: 'req-2', url: URL_A_2, extra: {} },
      ];

      const body = parseBody(await handleNetworkGetRawHeaders(createDeps(monitor), {}));

      expect(body.recordCount).toBe(2);
      expect(body.records[0]).toEqual({
        requestId: 'req-1',
        url: URL_A_1,
        hasRawRequestHeaders: true,
        hasRequestHeadersText: true,
        hasRawResponseHeaders: true,
        hasResponseHeadersText: false,
      });
      expect(body.records[1]).toEqual({
        requestId: 'req-2',
        url: URL_A_2,
        hasRawRequestHeaders: false,
        hasRequestHeadersText: false,
        hasRawResponseHeaders: false,
        hasResponseHeadersText: false,
      });
    });
  });

  describe('network_get_timing_details', () => {
    it('reads timing from the response half, never the request', async () => {
      monitor.activities.set('req-1', {
        request: { requestId: 'req-1', url: URL_A_X },
        response: {
          requestId: 'req-1',
          url: URL_A_X,
          status: 200,
          timing: { requestTime: 1, sendStart: 2, receiveHeadersEnd: 3 },
        },
      });

      const body = parseBody(
        await handleNetworkGetTimingDetails(createDeps(monitor), { requestId: 'req-1' }),
      );

      expect(body.url).toBe(URL_A_X);
      expect(body.status).toBe(200);
      expect(body.timing).toEqual({ requestTime: 1, sendStart: 2, receiveHeadersEnd: 3 });
      expect(body.hasTiming).toBe(true);
    });

    it('returns hasTiming=false for a request whose response never landed', async () => {
      monitor.activities.set('req-1', {
        request: { requestId: 'req-1', url: URL_A_X },
      });

      const body = parseBody(
        await handleNetworkGetTimingDetails(createDeps(monitor), { requestId: 'req-1' }),
      );

      expect(body.success).toBe(true);
      expect(body.url).toBe(URL_A_X);
      expect(body.status).toBeNull();
      expect(body.timing).toBeNull();
      expect(body.hasTiming).toBe(false);
    });

    it('fails when neither half was captured', async () => {
      const body = parseBody(
        await handleNetworkGetTimingDetails(createDeps(monitor), { requestId: 'missing' }),
      );

      expect(body.success).toBe(false);
      expect(body.error).toContain('No captured request found for requestId: missing');
    });

    it('lists response timings through the monitor filter', async () => {
      monitor.responses = [
        { requestId: 'r1', url: URL_A_A, status: 200, timing: { total: 30 } },
        { requestId: 'r2', url: URL_A_B, status: 404 },
        { requestId: 'r3', url: URL_B_C, status: 200, timing: { total: 10 } },
      ];

      const body = parseBody(
        await handleNetworkGetTimingDetails(createDeps(monitor), {
          url: TEST_HOSTS.a.toUpperCase(),
          limit: 10,
        }),
      );

      expect(body.recordCount).toBe(2);
      expect(body.records).toEqual([
        { requestId: 'r1', url: URL_A_A, status: 200, timing: { total: 30 } },
        { requestId: 'r2', url: URL_A_B, status: 404, timing: null },
      ]);
    });
  });

  describe('network_replay_xhr', () => {
    it('requires a requestId', async () => {
      const body = parseBody(await handleNetworkReplayXhr(createDeps(monitor), {}));

      expect(body.success).toBe(false);
      expect(body.error).toContain('requestId is required');
    });

    it('fails when no replay session factory is injected', async () => {
      const body = parseBody(
        await handleNetworkReplayXhr(createDeps(monitor), { requestId: 'r1' }),
      );

      expect(body.success).toBe(false);
      expect(body.error).toContain('CDP session unavailable');
    });

    it('sends the raw CDP id and detaches a session it opened itself', async () => {
      const session = createSession();
      monitor.activities.set('page-1:req-1', {
        request: { requestId: 'page-1:req-1', rawRequestId: 'req-1' },
      });
      const createReplaySession = vi.fn(
        async (_requestId: string): Promise<ReplaySessionHandle> => ({ session, borrowed: false }),
      );

      const body = parseBody(
        await handleNetworkReplayXhr(createDeps(monitor, { createReplaySession }), {
          requestId: 'page-1:req-1',
        }),
      );

      expect(createReplaySession).toHaveBeenCalledWith('page-1:req-1');
      expect(session.send).toHaveBeenCalledWith('Network.replayXHR', { requestId: 'req-1' });
      expect(session.detach).toHaveBeenCalledTimes(1);
      expect(body).toEqual(
        expect.objectContaining({
          success: true,
          replayed: true,
          sourceRequestId: 'page-1:req-1',
          requestId: 'req-1',
          cdpSessionBorrowed: false,
        }),
      );
    });

    it('falls back to getRequest for the raw id and leaves borrowed sessions open', async () => {
      const session = createSession();
      monitor.requests.set('req-2', { requestId: 'req-2', rawRequestId: 'raw-2' });
      const createReplaySession = vi.fn(
        async (_requestId: string): Promise<ReplaySessionHandle> => ({ session, borrowed: true }),
      );

      const body = parseBody(
        await handleNetworkReplayXhr(createDeps(monitor, { createReplaySession }), {
          requestId: 'req-2',
        }),
      );

      expect(session.send).toHaveBeenCalledWith('Network.replayXHR', { requestId: 'raw-2' });
      expect(session.detach).not.toHaveBeenCalled();
      expect(body.cdpSessionBorrowed).toBe(true);
    });

    it('replays the id as given when no raw id was recorded', async () => {
      const session = createSession();
      const createReplaySession = vi.fn(
        async (_requestId: string): Promise<ReplaySessionHandle> => ({ session, borrowed: true }),
      );

      await handleNetworkReplayXhr(createDeps(monitor, { createReplaySession }), {
        requestId: 'req-3',
      });

      expect(session.send).toHaveBeenCalledWith('Network.replayXHR', { requestId: 'req-3' });
    });

    it('still detaches a self-opened session when the replay itself fails', async () => {
      const session = createSession();
      session.send.mockRejectedValueOnce(new Error('No resource with given identifier'));
      const deps = createDeps(monitor, {
        createReplaySession: async () => ({ session, borrowed: false }),
      });

      const body = parseBody(await handleNetworkReplayXhr(deps, { requestId: 'req-1' }));

      expect(body.success).toBe(false);
      expect(body.error).toContain('No resource with given identifier');
      expect(session.detach).toHaveBeenCalledTimes(1);
    });

    it('swallows detach failures without masking the replay result', async () => {
      const session = createSession();
      session.detach.mockRejectedValueOnce(new Error('already detached'));
      const deps = createDeps(monitor, {
        createReplaySession: async () => ({ session, borrowed: false }),
      });

      const body = parseBody(await handleNetworkReplayXhr(deps, { requestId: 'req-1' }));

      expect(body.success).toBe(true);
      expect(session.detach).toHaveBeenCalledTimes(1);
    });
  });

  describe('network_get_cert_status', () => {
    it('returns the single response security details by requestId', async () => {
      monitor.activities.set('req-1', {
        response: {
          requestId: 'req-1',
          url: URL_A_ROOT,
          status: 200,
          protocol: 'h2',
          securityDetails: { protocol: 'TLS 1.3', keyExchangeGroup: 'X25519' },
        },
      });

      const body = parseBody(
        await handleNetworkGetCertStatus(createDeps(monitor), { requestId: 'req-1' }),
      );

      expect(body.success).toBe(true);
      expect(body.url).toBe(URL_A_ROOT);
      expect(body.status).toBe(200);
      expect(body.protocol).toBe('h2');
      expect(body.securityDetails).toEqual({ protocol: 'TLS 1.3', keyExchangeGroup: 'X25519' });
      expect(body.hasSecurityDetails).toBe(true);
    });

    it('reports hasSecurityDetails=false for a plaintext response', async () => {
      monitor.activities.set('req-1', {
        response: { requestId: 'req-1', url: URL_A_HTTP_ROOT, status: 200 },
      });

      const body = parseBody(
        await handleNetworkGetCertStatus(createDeps(monitor), { requestId: 'req-1' }),
      );

      expect(body.success).toBe(true);
      expect(body.securityDetails).toBeNull();
      expect(body.hasSecurityDetails).toBe(false);
    });

    it('explains the missing response half', async () => {
      monitor.activities.set('req-1', { request: { requestId: 'req-1' } });

      const body = parseBody(
        await handleNetworkGetCertStatus(createDeps(monitor), { requestId: 'req-1' }),
      );

      expect(body.success).toBe(false);
      expect(body.error).toContain('No captured response found for requestId: req-1');
    });

    it('lists only responses that actually carry security details', async () => {
      monitor.responses = [
        {
          requestId: 'r1',
          url: URL_A_ROOT,
          status: 200,
          protocol: 'h2',
          securityDetails: {},
        },
        { requestId: 'r2', url: URL_A_HTTP_ROOT, status: 200 },
      ];

      const body = parseBody(await handleNetworkGetCertStatus(createDeps(monitor), { limit: 5 }));

      expect(body.recordCount).toBe(1);
      expect(body.records).toEqual([
        {
          requestId: 'r1',
          url: URL_A_ROOT,
          status: 200,
          protocol: 'h2',
          securityDetails: {},
        },
      ]);
    });

    it('defaults the list limit to 20', async () => {
      const getResponses = vi.spyOn(monitor, 'getResponses');

      await handleNetworkGetCertStatus(createDeps(monitor), {});

      expect(getResponses).toHaveBeenCalledWith({ url: undefined, limit: 20 });
    });
  });
});
