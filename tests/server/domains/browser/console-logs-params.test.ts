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
}

interface FakeConsoleMessage {
  id: string;
  type: string;
  text: string;
  timestamp: number;
  stackTrace?: Array<Record<string, unknown>>;
  stack?: string;
}

function makeMessage(id: number, type: string, timestamp = id): FakeConsoleMessage {
  return { id: `msg-${id}`, type, text: `${type}-${id}`, timestamp };
}

function getPayload(response: unknown): LogsPayload {
  const body = parseJson<BrowserStatusResponse>(response);
  expect(body.success).toBe(true);
  return body.wrapped as LogsPayload;
}

describe('ConsoleHandlers console_get_logs params', () => {
  let consoleMonitor: { getLogs: Mock<() => FakeConsoleMessage[]> };
  let detailedDataManager: { smartHandle: Mock<(value: unknown) => { wrapped: unknown }> };
  let handlers: ConsoleHandlers;
  let messages: FakeConsoleMessage[];

  beforeEach(() => {
    vi.clearAllMocks();
    messages = [
      makeMessage(1, 'log'),
      makeMessage(2, 'warn'),
      makeMessage(3, 'error'),
      makeMessage(4, 'debug'),
      makeMessage(5, 'log'),
    ];
    consoleMonitor = {
      getLogs: vi.fn(() => messages),
    };
    detailedDataManager = {
      smartHandle: vi.fn((value: unknown) => ({ wrapped: value })),
    };
    handlers = new ConsoleHandlers({
      consoleMonitor: consoleMonitor as unknown as ConsoleMonitor,
      detailedDataManager: detailedDataManager as unknown as DetailedDataManager,
    });
  });

  it('filters by multiple types and unions them with the single type filter', async () => {
    const multi = getPayload(await handlers.handleConsoleGetLogs({ types: ['error', 'warn'] }));
    expect(multi.total).toBe(2);
    expect(multi.count).toBe(2);
    expect(multi.logs.map((log) => log.id)).toEqual(['msg-2', 'msg-3']);

    const union = getPayload(
      await handlers.handleConsoleGetLogs({ type: 'warn', types: ['error'] }),
    );
    expect(union.total).toBe(2);
    expect(union.logs.map((log) => log.id)).toEqual(['msg-2', 'msg-3']);
  });

  it('treats an empty types array as no type filter', async () => {
    const payload = getPayload(await handlers.handleConsoleGetLogs({ types: [] }));

    expect(payload.total).toBe(5);
    expect(payload.count).toBe(5);
    expect(payload.logs.map((log) => log.id)).toEqual([
      'msg-1',
      'msg-2',
      'msg-3',
      'msg-4',
      'msg-5',
    ]);
  });

  it('paginates with offset = pageIdx * pageSize and reports page metadata', async () => {
    const secondPage = getPayload(await handlers.handleConsoleGetLogs({ pageSize: 2, pageIdx: 1 }));
    expect(secondPage.total).toBe(5);
    expect(secondPage.count).toBe(2);
    expect(secondPage.pageIdx).toBe(1);
    expect(secondPage.pageSize).toBe(2);
    expect(secondPage.logs.map((log) => log.id)).toEqual(['msg-3', 'msg-4']);

    const lastPage = getPayload(await handlers.handleConsoleGetLogs({ pageSize: 2, pageIdx: 2 }));
    expect(lastPage.count).toBe(1);
    expect(lastPage.logs.map((log) => log.id)).toEqual(['msg-5']);

    const pastEnd = getPayload(await handlers.handleConsoleGetLogs({ pageSize: 2, pageIdx: 3 }));
    expect(pastEnd.count).toBe(0);
    expect(pastEnd.logs).toEqual([]);
  });

  it('keeps legacy limit semantics returning the most recent N messages', async () => {
    const payload = getPayload(await handlers.handleConsoleGetLogs({ limit: 2 }));

    expect(payload.total).toBe(5);
    expect(payload.count).toBe(2);
    expect(payload.pageIdx).toBe(0);
    expect(payload.pageSize).toBe(2);
    expect(payload.logs.map((log) => log.id)).toEqual(['msg-4', 'msg-5']);
  });

  it('lets pageSize/pageIdx win over limit', async () => {
    const payload = getPayload(
      await handlers.handleConsoleGetLogs({ limit: 2, pageSize: 2, pageIdx: 0 }),
    );

    expect(payload.logs.map((log) => log.id)).toEqual(['msg-1', 'msg-2']);
  });

  it('applies since before pagination so total reflects matched messages', async () => {
    const payload = getPayload(
      await handlers.handleConsoleGetLogs({ since: 3, pageSize: 2, pageIdx: 0 }),
    );

    expect(payload.total).toBe(3);
    expect(payload.count).toBe(2);
    expect(payload.logs.map((log) => log.id)).toEqual(['msg-3', 'msg-4']);
  });

  it('strips stack fields by default while keeping message ids', async () => {
    messages = [
      {
        ...makeMessage(1, 'error'),
        stackTrace: [{ functionName: 'boom', url: 'app.js', lineNumber: 1, columnNumber: 2 }],
        stack: 'boom\n    at app.js:1:2',
      },
    ];
    consoleMonitor.getLogs.mockReturnValue(messages);

    const payload = getPayload(await handlers.handleConsoleGetLogs({}));

    expect(payload.logs).toHaveLength(1);
    expect(payload.logs[0]).toMatchObject({ id: 'msg-1', type: 'error', text: 'error-1' });
    expect(payload.logs[0]).not.toHaveProperty('stackTrace');
    expect(payload.logs[0]).not.toHaveProperty('stack');
    // The monitor's own message objects are left untouched.
    expect(messages[0]?.stackTrace).toBeDefined();
  });

  it('preserves stack traces when includeStackTraces is true', async () => {
    messages = [
      {
        ...makeMessage(1, 'error'),
        stackTrace: [{ functionName: 'boom', url: 'app.js', lineNumber: 1, columnNumber: 2 }],
        stack: 'boom\n    at app.js:1:2',
      },
    ];
    consoleMonitor.getLogs.mockReturnValue(messages);

    const payload = getPayload(await handlers.handleConsoleGetLogs({ includeStackTraces: true }));

    expect(payload.logs[0]?.id).toBe('msg-1');
    expect(payload.logs[0]?.stackTrace).toEqual(messages[0]?.stackTrace);
    expect(payload.logs[0]?.stack).toBe('boom\n    at app.js:1:2');
  });

  it('rejects out-of-range pagination arguments before touching the monitor', async () => {
    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleConsoleGetLogs({ pageSize: 1001 }),
    );
    expect(body.success).toBe(false);
    expect(body.code).toBe('VALIDATION');

    const negative = parseJson<BrowserStatusResponse>(
      await handlers.handleConsoleGetLogs({ pageIdx: -1 }),
    );
    expect(negative.success).toBe(false);
    expect(negative.code).toBe('VALIDATION');
    expect(consoleMonitor.getLogs).not.toHaveBeenCalled();
  });
});
