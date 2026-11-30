import { parseJson } from '@tests/server/domains/shared/mock-factories';
import type { BrowserStatusResponse } from '@tests/shared/common-test-types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { ConsoleMonitor } from '@server/domains/shared/modules/collector';
import type { DetailedDataManager } from '@utils/DetailedDataManager';
import { ConsoleHandlers } from '@server/domains/browser/handlers/console-handlers';

interface LogsPayload {
  count: number;
  total: number;
  pageIdx: number;
  pageSize: number;
  logs: Array<Record<string, unknown>>;
  preservedNavigationCount?: number;
  navigationArchived?: boolean;
}

interface FakeConsoleMessage {
  id: string;
  type: string;
  text: string;
  timestamp: number;
  stackTrace?: Array<Record<string, unknown>>;
  stack?: string;
}

interface LogsQuery {
  includePreservedMessages?: boolean;
}

function makeMessage(id: number, type: string, timestamp = id): FakeConsoleMessage {
  return { id: `msg-${id}`, type, text: `${type}-${id}`, timestamp };
}

function getPayload(response: unknown): LogsPayload {
  const body = parseJson<BrowserStatusResponse>(response);
  expect(body.success).toBe(true);
  return body.wrapped as LogsPayload;
}

describe('ConsoleHandlers includePreservedMessages', () => {
  let consoleMonitor: {
    getLogs: Mock<(query?: LogsQuery) => FakeConsoleMessage[]>;
    getPreservedNavigationInfo: Mock<
      () => { preservedNavigationCount: number; navigationArchived: boolean }
    >;
  };
  let detailedDataManager: { smartHandle: Mock<(value: unknown) => { wrapped: unknown }> };
  let handlers: ConsoleHandlers;
  let preserved: FakeConsoleMessage[];
  let current: FakeConsoleMessage[];

  beforeEach(() => {
    vi.clearAllMocks();
    preserved = [makeMessage(1, 'log'), makeMessage(2, 'warn'), makeMessage(3, 'error')];
    current = [makeMessage(4, 'log'), makeMessage(5, 'warn')];
    consoleMonitor = {
      getLogs: vi.fn((query?: LogsQuery) =>
        query?.includePreservedMessages ? [...preserved, ...current] : current,
      ),
      getPreservedNavigationInfo: vi.fn(() => ({
        preservedNavigationCount: 2,
        navigationArchived: true,
      })),
    };
    detailedDataManager = {
      smartHandle: vi.fn((value: unknown) => ({ wrapped: value })),
    };
    handlers = new ConsoleHandlers({
      consoleMonitor: consoleMonitor as unknown as ConsoleMonitor,
      detailedDataManager: detailedDataManager as unknown as DetailedDataManager,
    });
  });

  it('keeps the default response unchanged when the flag is absent', async () => {
    const payload = getPayload(await handlers.handleConsoleGetLogs({}));

    expect(consoleMonitor.getLogs).toHaveBeenCalledWith();
    expect(consoleMonitor.getPreservedNavigationInfo).not.toHaveBeenCalled();
    expect(payload.total).toBe(2);
    expect(payload.logs.map((log) => log.id)).toEqual(['msg-4', 'msg-5']);
    expect(payload).not.toHaveProperty('preservedNavigationCount');
    expect(payload).not.toHaveProperty('navigationArchived');
  });

  it('merges preserved navigations oldest-first and reports navigation metadata', async () => {
    const payload = getPayload(
      await handlers.handleConsoleGetLogs({ includePreservedMessages: true }),
    );

    expect(consoleMonitor.getLogs).toHaveBeenCalledWith({ includePreservedMessages: true });
    expect(payload.total).toBe(5);
    expect(payload.count).toBe(5);
    expect(payload.logs.map((log) => log.id)).toEqual([
      'msg-1',
      'msg-2',
      'msg-3',
      'msg-4',
      'msg-5',
    ]);
    expect(payload.preservedNavigationCount).toBe(2);
    expect(payload.navigationArchived).toBe(true);
  });

  it('applies type filters and pagination to the merged list', async () => {
    const payload = getPayload(
      await handlers.handleConsoleGetLogs({
        includePreservedMessages: true,
        types: ['log', 'error'],
        pageSize: 2,
        pageIdx: 1,
      }),
    );

    expect(payload.total).toBe(3);
    expect(payload.count).toBe(1);
    expect(payload.pageIdx).toBe(1);
    expect(payload.pageSize).toBe(2);
    expect(payload.logs.map((log) => log.id)).toEqual(['msg-4']);
    expect(payload.preservedNavigationCount).toBe(2);
  });

  it('keeps legacy limit semantics on the merged list', async () => {
    const payload = getPayload(
      await handlers.handleConsoleGetLogs({ includePreservedMessages: true, limit: 2 }),
    );

    expect(payload.total).toBe(5);
    expect(payload.logs.map((log) => log.id)).toEqual(['msg-4', 'msg-5']);
  });

  it('strips stack fields from preserved messages by default', async () => {
    preserved = [
      {
        ...makeMessage(1, 'error'),
        stackTrace: [{ functionName: 'boom', url: 'app.js', lineNumber: 1, columnNumber: 2 }],
        stack: 'boom\n    at app.js:1:2',
      },
    ];
    consoleMonitor.getLogs.mockImplementation((query?: LogsQuery) =>
      query?.includePreservedMessages ? [...preserved, ...current] : current,
    );

    const payload = getPayload(
      await handlers.handleConsoleGetLogs({ includePreservedMessages: true }),
    );

    expect(payload.logs[0]).toMatchObject({ id: 'msg-1', type: 'error', text: 'error-1' });
    expect(payload.logs[0]).not.toHaveProperty('stackTrace');
    expect(payload.logs[0]).not.toHaveProperty('stack');
    expect(preserved[0]?.stackTrace).toBeDefined();
  });

  it('keeps stack traces when includeStackTraces is combined with the flag', async () => {
    preserved = [
      {
        ...makeMessage(1, 'error'),
        stackTrace: [{ functionName: 'boom', url: 'app.js', lineNumber: 1, columnNumber: 2 }],
      },
    ];
    consoleMonitor.getLogs.mockImplementation((query?: LogsQuery) =>
      query?.includePreservedMessages ? preserved : current,
    );

    const payload = getPayload(
      await handlers.handleConsoleGetLogs({
        includePreservedMessages: true,
        includeStackTraces: true,
      }),
    );

    expect(payload.logs).toHaveLength(1);
    expect(payload.logs[0]?.stackTrace).toEqual(preserved[0]?.stackTrace);
  });
});
