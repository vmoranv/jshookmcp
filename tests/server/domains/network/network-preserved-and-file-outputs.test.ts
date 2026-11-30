import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

vi.mock('@src/utils/DetailedDataManager', () => ({
  DetailedDataManager: {
    getInstance: () => ({
      smartHandle: (payload: unknown) => payload,
    }),
  },
}));

vi.mock('@modules/monitor/PerformanceMonitor', () => ({ PerformanceMonitor: vi.fn() }));

import { CoreHandlers } from '@server/domains/network/handlers/core-handlers';
import type { NetworkHandlerDeps } from '@server/domains/network/handlers/shared';

interface RequestsPayload {
  success: boolean;
  requests: Array<{ requestId?: string; url?: string }>;
  total: number;
  preservedNavigationCount?: number;
  filters?: Record<string, unknown>;
}

interface RequestDetailPayload {
  success: boolean;
  error?: string;
  requestId?: string;
  selection?: string;
  available?: boolean;
  url?: string;
  requestCookies?: Array<{ name: string; value: string }>;
  body?: string;
  requestFile?: { filePath: string; sizeBytes: number };
  responseFile?: { filePath: string; sizeBytes: number };
  requestFileUnavailable?: boolean;
  responseFileUnavailable?: boolean;
}

function requestRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: 'req-1',
    url: withPath(TEST_URLS.root, 'api/users'),
    method: 'GET',
    type: 'XHR',
    timestamp: 1,
    ...overrides,
  };
}

describe('network preserved requests and body file outputs', () => {
  let collector: CodeCollectorMirror;
  let consoleMonitor: ConsoleMonitorMirror;
  let handler: CoreHandlers;

  beforeEach(() => {
    vi.clearAllMocks();
    collector = createCodeCollectorMock();
    consoleMonitor = createConsoleMonitorMock();
    consoleMonitor.getNetworkStatus.mockReturnValue({
      enabled: true,
      requestCount: 1,
      responseCount: 1,
      listenerCount: 1,
      cdpSessionActive: true,
      preservedNavigationCount: 0,
    });
    handler = new CoreHandlers({
      collector: collector as unknown as NetworkHandlerDeps['collector'],
      consoleMonitor: consoleMonitor as unknown as NetworkHandlerDeps['consoleMonitor'],
    });
  });

  it('merges preserved requests before live ones and reports the navigation count', async () => {
    const preserved = requestRecord({ requestId: 'old-1', timestamp: 1 });
    const live = requestRecord({ requestId: 'live-1', timestamp: 5 });
    consoleMonitor.getNetworkRequests
      .mockReturnValueOnce([live])
      .mockReturnValueOnce([preserved, live]);
    consoleMonitor.getNetworkStatus.mockReturnValue({
      enabled: true,
      requestCount: 1,
      responseCount: 1,
      listenerCount: 1,
      cdpSessionActive: true,
      preservedNavigationCount: 2,
    });

    const payload = parseJson<RequestsPayload>(
      await handler.handleNetworkGetRequests({ includePreservedRequests: true }),
    );

    expect(payload.success).toBe(true);
    expect(payload.requests.map((request) => request.requestId)).toEqual(['old-1', 'live-1']);
    expect(payload.preservedNavigationCount).toBe(2);
    expect(payload.filters?.includePreservedRequests).toBe(true);
  });

  it('excludes preserved requests by default', async () => {
    const live = requestRecord({ requestId: 'live-1', timestamp: 5 });
    consoleMonitor.getNetworkRequests.mockReturnValue([live]);

    const payload = parseJson<RequestsPayload>(await handler.handleNetworkGetRequests({}));

    expect(payload.requests.map((request) => request.requestId)).toEqual(['live-1']);
    expect(payload.filters?.includePreservedRequests).toBeUndefined();
  });

  it('returns the latest captured request when requestId is omitted and writes both bodies to files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'network-get-request-'));
    try {
      const requestPath = join(dir, 'request.bin');
      const responsePath = join(dir, 'response.bin');
      const record = requestRecord({
        requestId: 'req-latest',
        timestamp: 7,
        method: 'POST',
        postData: 'a=1&b=2',
      });
      consoleMonitor.getNetworkRequests.mockReturnValue([record]);
      consoleMonitor.getNetworkActivity.mockReturnValue({ response: { status: 200 } });
      consoleMonitor.getResponseBody.mockResolvedValue({
        body: Buffer.from('{"ok":true}').toString('base64'),
        base64Encoded: true,
      });

      const payload = parseJson<RequestDetailPayload>(
        await handler.handleNetworkGetRequest({
          requestFilePath: requestPath,
          responseFilePath: responsePath,
        }),
      );

      expect(payload.success).toBe(true);
      expect(payload.requestId).toBe('req-latest');
      expect(payload.selection).toBe('latest');
      expect(payload.requestFile).toEqual({
        filePath: requestPath,
        sizeBytes: Buffer.byteLength('a=1&b=2'),
      });
      expect(payload.responseFile).toEqual({
        filePath: responsePath,
        sizeBytes: Buffer.byteLength('{"ok":true}'),
      });
      await expect(readFile(requestPath, 'utf8')).resolves.toBe('a=1&b=2');
      await expect(readFile(responsePath, 'utf8')).resolves.toBe('{"ok":true}');
      // Inline body behavior is preserved alongside file output.
      expect(payload.body).toBe(Buffer.from('{"ok":true}').toString('base64'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports requestFileUnavailable when a request has no captured body', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'network-get-request-'));
    try {
      const record = requestRecord({ requestId: 'req-get' });
      consoleMonitor.getNetworkRequests.mockReturnValue([record]);

      const payload = parseJson<RequestDetailPayload>(
        await handler.handleNetworkGetRequest({
          requestId: 'req-get',
          includeBody: false,
          requestFilePath: join(dir, 'request.bin'),
        }),
      );

      expect(payload.success).toBe(true);
      expect(payload.requestFileUnavailable).toBe(true);
      expect(payload.requestFile).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects binary response bodies instead of writing corrupted text', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'network-get-request-'));
    try {
      const record = requestRecord({ requestId: 'req-binary' });
      consoleMonitor.getNetworkRequests.mockReturnValue([record]);
      consoleMonitor.getResponseBody.mockResolvedValue({
        body: Buffer.from([0xff, 0xfe, 0x00, 0x01]).toString('base64'),
        base64Encoded: true,
      });

      const payload = parseJson<RequestDetailPayload>(
        await handler.handleNetworkGetRequest({
          requestId: 'req-binary',
          includeBody: false,
          responseFilePath: join(dir, 'response.bin'),
        }),
      );

      expect(payload.success).toBe(false);
      expect(payload.error ?? '').toMatch(/binary/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('falls back to the latest preserved request when the live buffer is empty', async () => {
    const archived = requestRecord({ requestId: 'archived-latest', timestamp: 3 });
    consoleMonitor.getNetworkRequests.mockReturnValueOnce([]).mockReturnValueOnce([archived]);

    const payload = parseJson<RequestDetailPayload>(
      await handler.handleNetworkGetRequest({ includeBody: false }),
    );

    expect(payload.success).toBe(true);
    expect(payload.requestId).toBe('archived-latest');
    expect(payload.selection).toBe('latest');
  });

  it('resolves a preserved request from activity when it is absent from the live merge', async () => {
    const preserved = requestRecord({
      requestId: 'archived-1',
      url: withPath(TEST_URLS.root, 'api/archived'),
      headers: { cookie: 'sid=xyz' },
    });
    consoleMonitor.getNetworkRequests.mockReturnValue([]);
    // The test mirror types only the response side of activity; the handler also
    // reads `request`, so widen just this mocked value.
    consoleMonitor.getNetworkActivity.mockReturnValue({ request: preserved } as {
      response?: unknown;
    });

    const payload = parseJson<RequestDetailPayload>(
      await handler.handleNetworkGetRequest({ requestId: 'archived-1', includeBody: false }),
    );

    expect(payload.success).toBe(true);
    expect(payload.requestId).toBe('archived-1');
    expect(payload.url).toBe(withPath(TEST_URLS.root, 'api/archived'));
    expect(payload.requestCookies).toEqual([{ name: 'sid', value: 'xyz' }]);
  });
});
