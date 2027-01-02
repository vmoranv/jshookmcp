import { PAGE_EVAL_MAX_SIZE_BYTES } from '@src/constants/browser';
import { parseJson } from '@tests/server/domains/shared/mock-factories';
import type { BrowserStatusResponse } from '@tests/shared/common-test-types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConsoleHandlers } from '@server/domains/browser/handlers/console-handlers';

describe('ConsoleHandlers', () => {
  let consoleMonitor: any;
  let detailedDataManager: any;
  let handlers: ConsoleHandlers;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleMonitor = {
      enable: vi.fn(),
      disable: vi.fn(),
      getLogs: vi.fn(),
      execute: vi.fn(),
    };
    detailedDataManager = {
      smartHandle: vi.fn((value: any) => ({ wrapped: value })),
    };
    handlers = new ConsoleHandlers({ consoleMonitor, detailedDataManager });
  });

  it('rejects an invalid action instead of silently disabling', async () => {
    const result = parseJson<BrowserStatusResponse>(
      await handlers.handleConsoleMonitor({ action: 'toggle' }),
    );
    expect(result.success).toBe(false);
    expect(consoleMonitor.enable).not.toHaveBeenCalled();
    expect(consoleMonitor.disable).not.toHaveBeenCalled();
  });

  it('enables console monitoring and returns a success payload', async () => {
    consoleMonitor.enable.mockResolvedValue(undefined);

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleConsoleMonitor({ action: 'enable' }),
    );

    expect(consoleMonitor.enable).toHaveBeenCalledOnce();
    expect(body).toEqual({
      success: true,
      message: 'Console monitoring enabled',
    });
  });

  it('filters logs locally and wraps the result with DetailedDataManager', async () => {
    consoleMonitor.getLogs.mockReturnValue([
      { type: 'error', text: 'boom', timestamp: 2000 },
      { type: 'warn', text: 'careful', timestamp: 500 },
    ]);

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleConsoleGetLogs({ type: 'error', limit: 25, since: 1000 }),
    );

    expect(consoleMonitor.getLogs).toHaveBeenCalledWith();
    expect(detailedDataManager.smartHandle).toHaveBeenCalledWith({
      count: 1,
      total: 1,
      pageIdx: 0,
      pageSize: 25,
      logs: [{ type: 'error', text: 'boom', timestamp: 2000 }],
    });
    expect(body.success).toBe(true);
    expect(body.wrapped).toEqual({
      count: 1,
      total: 1,
      pageIdx: 0,
      pageSize: 25,
      logs: [{ type: 'error', text: 'boom', timestamp: 2000 }],
    });
  });

  it('reads the full log buffer when log query args are omitted', async () => {
    consoleMonitor.getLogs.mockReturnValue([]);

    await handlers.handleConsoleGetLogs({});

    expect(consoleMonitor.getLogs).toHaveBeenCalledWith();
  });

  it('executes console expressions and returns the result payload', async () => {
    consoleMonitor.execute.mockResolvedValue({ value: 42 });

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleConsoleExecute({ expression: '6 * 7' }),
    );

    expect(consoleMonitor.execute).toHaveBeenCalledWith('6 * 7');
    expect(body).toEqual({
      success: true,
      result: { wrapped: { value: 42 } },
    });
  });

  it('returns failure response for console execution errors', async () => {
    consoleMonitor.execute.mockRejectedValue(new Error('execution failed'));

    const response = await handlers.handleConsoleExecute({ expression: 'throw new Error()' });
    const body = parseJson<BrowserStatusResponse>(response);
    expect(body.success).toBe(false);
    expect(body.message).toContain('execution failed');
  });

  it('defaults console_execute maxSize to the configured page evaluation limit', async () => {
    const oversized = 'a'.repeat(60 * 1024);
    consoleMonitor.execute.mockResolvedValue(oversized);

    const body = parseJson<Record<string, unknown>>(
      await handlers.handleConsoleExecute({ expression: 'bigString' }),
    );

    expect(body.success).toBe(true);
    expect(detailedDataManager.smartHandle).toHaveBeenCalledWith(
      oversized,
      PAGE_EVAL_MAX_SIZE_BYTES,
    );
  });
});
