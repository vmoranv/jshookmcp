import { describe, expect, it, vi } from 'vitest';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type { DevtoolsConsoleMessage, DevtoolsContext } from '@server/domains/devtools/cdp';
import { consoleToolDefinitions } from '@server/domains/devtools/definitions.console';
import { handleDevtoolsGetConsoleMessage } from '@server/domains/devtools/handlers/console';
import type { ToolResponse } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';

interface MessagePayload {
  id: string;
  type: string;
  text: string;
  timestamp: number;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  args?: unknown[];
  stackTrace?: unknown[];
}

interface Payload {
  success: boolean;
  code?: string;
  error?: string;
  message?: MessagePayload;
}

const CAPTURED: DevtoolsConsoleMessage = {
  id: 'msg-3',
  type: 'error',
  text: 'boom',
  timestamp: 1234,
  url: `${TEST_URLS.root}/app.js`,
  lineNumber: 7,
  columnNumber: 2,
  args: [{ kind: 'value', value: 'boom' }],
  stackTrace: [
    { functionName: 'f', url: `${TEST_URLS.root}/app.js`, lineNumber: 7, columnNumber: 2 },
  ],
};

function createContext(
  getConsoleMessage?: (id: string) => Promise<DevtoolsConsoleMessage | null>,
): DevtoolsContext {
  return {
    deps: {
      getPage: async () => {
        throw new Error('getPage must not be called by the console message tool');
      },
      ...(getConsoleMessage ? { getConsoleMessage } : {}),
    },
    state: createDevtoolsState(),
  };
}

function body(response: ToolResponse): Payload {
  return parseJson<Payload>(getResponseText(response));
}

describe('devtools_get_console_message', () => {
  it('returns the captured message without optional payloads by default', async () => {
    const lookup = vi.fn(async () => CAPTURED);
    const result = body(
      await handleDevtoolsGetConsoleMessage(createContext(lookup), { id: 'msg-3' }),
    );

    expect(lookup).toHaveBeenCalledWith('msg-3');
    expect(result).toMatchObject({
      success: true,
      message: {
        id: 'msg-3',
        type: 'error',
        text: 'boom',
        timestamp: 1234,
        url: `${TEST_URLS.root}/app.js`,
        lineNumber: 7,
        columnNumber: 2,
      },
    });
    expect(result.message).not.toHaveProperty('args');
    expect(result.message).not.toHaveProperty('stackTrace');
  });

  it('includes args and stack trace only when requested', async () => {
    const lookup = vi.fn(async () => CAPTURED);
    const result = body(
      await handleDevtoolsGetConsoleMessage(createContext(lookup), {
        id: 'msg-3',
        includeArgs: true,
        includeStackTrace: true,
      }),
    );

    expect(result.message?.args).toEqual(CAPTURED.args);
    expect(result.message?.stackTrace).toEqual(CAPTURED.stackTrace);
  });

  it('returns NOT_FOUND for an unknown id', async () => {
    const lookup = vi.fn(async () => null);
    const result = body(
      await handleDevtoolsGetConsoleMessage(createContext(lookup), { id: 'msg-404' }),
    );

    expect(lookup).toHaveBeenCalledWith('msg-404');
    expect(result.success).toBe(false);
    expect(result.code).toBe('NOT_FOUND');
    expect(result.error).toContain('msg-404');
    expect(result.error).toContain('console_get_logs');
  });

  it('returns PREREQUISITE when console monitoring is unavailable', async () => {
    const result = body(await handleDevtoolsGetConsoleMessage(createContext(), { id: 'msg-1' }));

    expect(result.success).toBe(false);
    expect(result.code).toBe('PREREQUISITE');
    expect(result.error).toContain('console_monitor');
  });

  it('registers a read-only tool definition', () => {
    const definition = consoleToolDefinitions.find(
      (entry) => entry.name === 'devtools_get_console_message',
    );

    expect(definition).toBeDefined();
    expect(definition?.annotations?.readOnlyHint).toBe(true);
  });
});
