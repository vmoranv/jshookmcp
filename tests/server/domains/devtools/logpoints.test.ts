import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type {
  DevtoolsCdpSession,
  DevtoolsContext,
  DevtoolsPage,
} from '@server/domains/devtools/cdp';
import { handleDevtoolsSetLogpoints } from '@server/domains/devtools/handlers/logpoints';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';

type SendHandler = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

interface FakeSession {
  readonly session: DevtoolsCdpSession;
  readonly send: ReturnType<typeof vi.fn>;
  readonly detach: ReturnType<typeof vi.fn>;
  emit(event: string, payload: unknown): void;
}

function createFakeSession(handler?: SendHandler): FakeSession {
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) =>
    handler ? handler(method, params) : {},
  );
  const detach = vi.fn(async () => undefined);
  const listeners = new Map<string, (payload: unknown) => void>();
  const session: DevtoolsCdpSession = {
    send: (method, params) => (params === undefined ? send(method) : send(method, params)),
    on: (event, listener) => {
      listeners.set(event, listener);
    },
    detach: () => detach(),
  };
  return {
    session,
    send,
    detach,
    emit: (event, payload) => {
      listeners.get(event)?.(payload);
    },
  };
}

function createContext(
  session: DevtoolsCdpSession,
  extraDeps: Partial<DevtoolsContext['deps']> = {},
): {
  ctx: DevtoolsContext;
  page: DevtoolsPage;
} {
  const page: DevtoolsPage = {
    url: () => TEST_URLS.root,
    createCDPSession: async () => session,
    evaluate: async () => undefined,
  };
  return {
    ctx: {
      deps: { getPage: async () => page, ...extraDeps },
      state: createDevtoolsState(),
    },
    page,
  };
}

interface LogpointFailurePayload {
  index: number;
  error: string;
}

interface LogpointPayload {
  success: boolean;
  code?: string;
  error?: string;
  total?: number;
  applied?: number;
  failed?: LogpointFailurePayload[];
  breakpointIds?: string[];
}

function createBreakpointSession(): FakeSession {
  let installed = 0;
  return createFakeSession(async (method) => {
    if (method === 'Debugger.setBreakpointByUrl') {
      installed += 1;
      return { breakpointId: `bp-${installed}` };
    }
    return {};
  });
}

async function call(ctx: DevtoolsContext, args: Record<string, unknown>): Promise<LogpointPayload> {
  return parseJson<LogpointPayload>(getResponseText(await handleDevtoolsSetLogpoints(ctx, args)));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('devtools_set_logpoints', () => {
  it('builds the non-pausing condition and converts 1-based positions to 0-based', async () => {
    const fake = createBreakpointSession();
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, {
      logpoints: [{ url: TEST_URLS.root, lineNumber: 5, columnNumber: 3, expression: 'x + 1' }],
    });

    expect(payload).toEqual({
      success: true,
      total: 1,
      applied: 1,
      failed: [],
      breakpointIds: ['bp-1'],
    });
    expect(fake.send).toHaveBeenCalledWith('Debugger.enable');
    expect(fake.send).toHaveBeenCalledWith('Runtime.enable');
    expect(fake.send).toHaveBeenCalledWith('Debugger.setBreakpointByUrl', {
      url: TEST_URLS.root,
      lineNumber: 4,
      columnNumber: 2,
      condition: 'console.log("__jshook_logpoint__", x + 1), false',
    });
    // Breakpoints are session-scoped: the session must stay attached.
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it('removes every previously installed breakpoint id before applying a new set', async () => {
    const fake = createBreakpointSession();
    const { ctx } = createContext(fake.session);

    await call(ctx, {
      logpoints: [
        { url: TEST_URLS.root, lineNumber: 1, expression: 'a' },
        { urlRegex: '/app\\.js$/', lineNumber: 10, expression: 'b' },
      ],
    });
    const payload = await call(ctx, {
      logpoints: [{ url: TEST_URLS.root, lineNumber: 2, expression: 'c' }],
    });

    expect(payload.breakpointIds).toEqual(['bp-3']);
    expect(fake.send).toHaveBeenCalledWith('Debugger.removeBreakpoint', { breakpointId: 'bp-1' });
    expect(fake.send).toHaveBeenCalledWith('Debugger.removeBreakpoint', { breakpointId: 'bp-2' });
    expect(fake.send).toHaveBeenCalledWith('Debugger.setBreakpointByUrl', {
      urlRegex: '/app\\.js$/',
      lineNumber: 9,
      condition: 'console.log("__jshook_logpoint__", b), false',
    });
    // Debugger.enable runs once per persistent session.
    const enabled = fake.send.mock.calls.filter(([method]) => method === 'Debugger.enable');
    expect(enabled).toHaveLength(1);
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it('forwards marker-tagged logpoint output and ignores ordinary console events', async () => {
    const fake = createBreakpointSession();
    const recorded: Array<{ type: string; text: string; timestamp: number; args?: unknown[] }> = [];
    const { ctx } = createContext(fake.session, {
      recordConsoleMessage: (message) => recorded.push(message),
    });

    await call(ctx, { logpoints: [{ url: TEST_URLS.root, lineNumber: 1, expression: 'n' }] });
    fake.emit('Runtime.consoleAPICalled', {
      type: 'log',
      timestamp: 123,
      args: [
        { type: 'string', value: '__jshook_logpoint__' },
        { type: 'number', value: 7 },
      ],
    });
    fake.emit('Runtime.consoleAPICalled', {
      type: 'log',
      timestamp: 124,
      args: [{ type: 'string', value: 'ordinary page log' }],
    });

    expect(recorded).toEqual([
      {
        type: 'log',
        text: '7',
        timestamp: 123,
        args: [{ type: 'number', value: 7 }],
      },
    ]);
  });

  it('isolates per-entry failures without discarding the applied logpoints', async () => {
    const fake = createFakeSession(async (method, params) => {
      if (method === 'Debugger.setBreakpointByUrl') {
        if (params?.url === TEST_URLS.b) {
          throw new Error('No script for URL');
        }
        return { breakpointId: `bp-${String(params?.lineNumber)}` };
      }
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, {
      logpoints: [
        { url: TEST_URLS.root, lineNumber: 1, expression: 'a' },
        { url: TEST_URLS.b, lineNumber: 2, expression: 'b' },
        { url: TEST_URLS.root, lineNumber: 3, expression: 'c' },
      ],
    });

    expect(payload.success).toBe(true);
    expect(payload.total).toBe(3);
    expect(payload.applied).toBe(2);
    expect(payload.failed).toEqual([
      { index: 1, error: 'CDP Debugger.setBreakpointByUrl failed: No script for URL' },
    ]);
    expect(payload.breakpointIds).toEqual(['bp-0', 'bp-2']);
  });

  it('clears every breakpoint when given an empty list', async () => {
    const fake = createBreakpointSession();
    const { ctx } = createContext(fake.session);

    await call(ctx, {
      logpoints: [
        { url: TEST_URLS.root, lineNumber: 1, expression: 'a' },
        { url: TEST_URLS.root, lineNumber: 2, expression: 'b' },
      ],
    });
    const payload = await call(ctx, { logpoints: [] });

    expect(payload).toEqual({
      success: true,
      total: 0,
      applied: 0,
      failed: [],
      breakpointIds: [],
    });
    expect(fake.send).toHaveBeenCalledWith('Debugger.removeBreakpoint', { breakpointId: 'bp-1' });
    expect(fake.send).toHaveBeenCalledWith('Debugger.removeBreakpoint', { breakpointId: 'bp-2' });
    const sets = fake.send.mock.calls.filter(
      ([method]) => method === 'Debugger.setBreakpointByUrl',
    );
    expect(sets).toHaveLength(2);
  });

  it('reports entry validation failures per entry', async () => {
    const fake = createBreakpointSession();
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, {
      logpoints: [
        { url: TEST_URLS.root, lineNumber: 1, expression: 'a' },
        { url: TEST_URLS.root, urlRegex: '/app/', lineNumber: 2, expression: 'b' },
      ],
    });

    expect(payload.applied).toBe(1);
    expect(payload.failed).toEqual([
      { index: 1, error: 'Each logpoint needs exactly one of "url" or "urlRegex".' },
    ]);
  });

  it('rejects a non-array logpoints argument', async () => {
    const fake = createBreakpointSession();
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, { logpoints: 'nope' });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
  });
});
