import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type {
  DevtoolsCdpSession,
  DevtoolsContext,
  DevtoolsPage,
} from '@server/domains/devtools/cdp';
import { handleDevtoolsEvaluateScript } from '@server/domains/devtools/handlers/script';
import type { ToolArgs } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';

type SendHandler = (method: string, params?: Record<string, unknown>) => unknown;

interface FakeSession {
  readonly session: DevtoolsCdpSession;
  readonly listeners: Map<string, (payload: unknown) => void>;
  readonly send: ReturnType<typeof vi.fn>;
  readonly detach: ReturnType<typeof vi.fn>;
  emit(event: string, payload: unknown): void;
}

function createFakeSession(handler?: SendHandler): FakeSession {
  const listeners = new Map<string, (payload: unknown) => void>();
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) =>
    handler ? handler(method, params) : {},
  );
  const detach = vi.fn(async () => undefined);
  const session: DevtoolsCdpSession = {
    send: (method, params) => (params === undefined ? send(method) : send(method, params)),
    on: (event, listener) => {
      listeners.set(event, listener);
    },
    off: (event, listener) => {
      if (listeners.get(event) === listener) listeners.delete(event);
    },
    detach: () => detach(),
  };
  return {
    session,
    listeners,
    send,
    detach,
    emit: (event, payload) => {
      listeners.get(event)?.(payload);
    },
  };
}

function createContext(session: DevtoolsCdpSession): { ctx: DevtoolsContext; page: DevtoolsPage } {
  const page: DevtoolsPage = {
    url: () => TEST_URLS.root,
    createCDPSession: async () => session,
    evaluate: async () => undefined,
  };
  return {
    ctx: { deps: { getPage: async () => page }, state: createDevtoolsState() },
    page,
  };
}

async function call(
  ctx: DevtoolsContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return parseJson<Record<string, unknown>>(
    getResponseText(await handleDevtoolsEvaluateScript(ctx, args as ToolArgs)),
  );
}

const STABLE_DOM = 'MutationObserver';

function baseRoutes(
  overrides: Record<string, unknown> = {},
): (method: string, params?: Record<string, unknown>) => unknown {
  return (method, params) => {
    if (method === 'Runtime.evaluate') {
      const expression = String(params?.expression ?? '');
      if (expression === 'globalThis') return { result: { objectId: 'global-1' } };
      if (expression.includes(STABLE_DOM)) return { result: { value: true } };
      if (expression === 'document.title') return { result: { value: 'Example' } };
      return { result: { value: null } };
    }
    if (method === 'Runtime.callFunctionOn') return { result: { value: { answer: 42 } } };
    if (method === 'Runtime.releaseObject' || method === 'Page.enable') return {};
    return overrides[method] ?? {};
  };
}

describe('devtools_evaluate_script', () => {
  it('calls a function with resolved accessibility element arguments', async () => {
    const fake = createFakeSession(
      baseRoutes({ 'DOM.resolveNode': { object: { objectId: 'obj-500' } } }),
    );
    const { ctx, page } = createContext(fake.session);
    ctx.state.uidMaps.set(page, new Map([['node-1', 500]]));

    const payload = await call(ctx, {
      function: '(el) => el.innerText',
      args: ['node-1'],
    });

    expect(payload.success).toBe(true);
    expect(payload.result).toEqual({ answer: 42 });
    expect(fake.send).toHaveBeenCalledWith('Page.enable');
    expect(fake.send).toHaveBeenCalledWith('DOM.resolveNode', {
      backendNodeId: 500,
      objectGroup: 'devtools-evaluate',
    });
    const callFunction = fake.send.mock.calls.find(
      ([method]) => method === 'Runtime.callFunctionOn',
    );
    expect(callFunction?.[1]).toMatchObject({
      objectId: 'global-1',
      arguments: [{ objectId: 'obj-500' }],
      awaitPromise: true,
      returnByValue: true,
      generatePreview: false,
    });
    expect(String(callFunction?.[1]?.functionDeclaration)).toContain('(el) => el.innerText');
    expect(fake.send).toHaveBeenCalledWith('Runtime.releaseObject', { objectId: 'obj-500' });
    expect(fake.send).toHaveBeenCalledWith('Runtime.releaseObject', { objectId: 'global-1' });
    expect(fake.detach).toHaveBeenCalledTimes(1);
  });

  it('evaluates script format without element resolution', async () => {
    const fake = createFakeSession(baseRoutes());
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, {
      function: 'document.title',
      format: 'script',
    });

    expect(payload.success).toBe(true);
    expect(payload.result).toBe('Example');
    expect(fake.send).not.toHaveBeenCalledWith('DOM.resolveNode', expect.anything());
    expect(fake.send).not.toHaveBeenCalledWith('Runtime.callFunctionOn', expect.anything());
  });

  it('rejects args with script format before touching the page', async () => {
    const fake = createFakeSession(baseRoutes());
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, {
      function: 'document.title',
      format: 'script',
      args: ['node-1'],
    });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(fake.send).not.toHaveBeenCalled();
  });

  it('requires exactly one source', async () => {
    const fake = createFakeSession(baseRoutes());
    const { ctx } = createContext(fake.session);

    const both = await call(ctx, { function: '() => 1', sourcePath: 'script.js' });
    expect(both.success).toBe(false);
    expect(both.code).toBe('VALIDATION');

    const neither = await call(ctx, {});
    expect(neither.success).toBe(false);
    expect(neither.code).toBe('VALIDATION');
    expect(fake.send).not.toHaveBeenCalled();
  });

  it('reads sourcePath from disk and reports unknown uids', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'devtools-script-'));
    try {
      const path = join(directory, 'source.js');
      await writeFile(path, '() => 1', 'utf8');
      const fake = createFakeSession(baseRoutes());
      const { ctx } = createContext(fake.session);

      const payload = await call(ctx, { sourcePath: path });
      expect(payload.success).toBe(true);
      expect(payload.result).toEqual({ answer: 42 });

      const unknown = await call(ctx, { sourcePath: path, args: ['missing'] });
      expect(unknown.success).toBe(false);
      expect(unknown.code).toBe('NOT_FOUND');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects source files above 2 MiB', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'devtools-script-'));
    try {
      const path = join(directory, 'large.js');
      await writeFile(path, Buffer.alloc(2 * 1024 * 1024 + 1, 0x20));
      const fake = createFakeSession(baseRoutes());
      const { ctx } = createContext(fake.session);

      const payload = await call(ctx, { sourcePath: path });

      expect(payload.success).toBe(false);
      expect(payload.code).toBe('VALIDATION');
      expect(fake.send).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('handles prompt and dismiss dialogs opened during evaluation', async () => {
    let dialog = 'accept';
    const fake = createFakeSession((method) => {
      if (method === 'Runtime.evaluate') {
        fake.emit('Page.javascriptDialogOpening', { type: 'prompt', message: 'Name?' });
        return { result: { value: 'ok' } };
      }
      if (method === 'Runtime.callFunctionOn') return { result: { value: 'ok' } };
      return {};
    });
    const { ctx } = createContext(fake.session);

    await call(ctx, { function: '() => 1', dialogAction: 'Ada' });
    expect(fake.send).toHaveBeenCalledWith('Page.handleJavaScriptDialog', {
      accept: true,
      promptText: 'Ada',
    });

    dialog = 'dismiss';
    fake.send.mockClear();
    await call(ctx, { function: '() => 1', dialogAction: 'dismiss' });
    expect(fake.send).toHaveBeenCalledWith('Page.handleJavaScriptDialog', { accept: false });
    expect(dialog).toBe('dismiss');
  });

  it('answers dialogs through the puppeteer page API when available', async () => {
    const fake = createFakeSession();
    const handled: Array<{ accepted: boolean; text?: string }> = [];
    let listener: ((dialog: { accept(text?: string): void; dismiss(): void }) => void) | undefined;
    let removed = false;
    const page: DevtoolsPage = {
      url: () => TEST_URLS.root,
      createCDPSession: async () => fake.session,
      evaluate: async () => undefined,
      raw: {
        on: (
          _event: 'dialog',
          next: (dialog: { accept(text?: string): void; dismiss(): void }) => void,
        ) => {
          listener = next;
        },
        off: () => {
          removed = true;
        },
      },
    };
    fake.send.mockImplementation(async (method: string) => {
      if (method === 'Runtime.evaluate') {
        listener?.({
          accept: (text?: string) => {
            handled.push({ accepted: true, ...(text === undefined ? {} : { text }) });
          },
          dismiss: () => {
            handled.push({ accepted: false });
          },
        });
        return { result: { value: 'ok' } };
      }
      return {};
    });
    const ctx: DevtoolsContext = {
      deps: { getPage: async () => page },
      state: createDevtoolsState(),
    };

    const first = await call(ctx, {
      format: 'script',
      function: '1',
      dialogAction: 'Ada',
      waitForStableDom: false,
    });
    expect(first.success).toBe(true);
    expect(handled).toEqual([{ accepted: true, text: 'Ada' }]);
    expect(fake.send).not.toHaveBeenCalledWith('Page.handleJavaScriptDialog', expect.anything());

    const second = await call(ctx, {
      format: 'script',
      function: '1',
      dialogAction: 'dismiss',
      waitForStableDom: false,
    });
    expect(second.success).toBe(true);
    expect(handled.at(-1)).toEqual({ accepted: false });
    expect(removed).toBe(true);
  });

  it('writes the JSON result to filePath', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'devtools-script-'));
    try {
      const path = join(directory, 'result.json');
      const fake = createFakeSession(baseRoutes());
      const { ctx } = createContext(fake.session);

      const payload = await call(ctx, { function: '() => ({ a: 1 })', filePath: path });

      expect(payload.success).toBe(true);
      expect(payload.result).toBeUndefined();
      expect(String(payload.filePath).endsWith('result.json')).toBe(true);
      expect(payload.sizeBytes).toBe(Buffer.byteLength(JSON.stringify({ answer: 42 }, null, 2)));
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ answer: 42 });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('returns null for undefined results and skips DOM settling when disabled', async () => {
    const fake = createFakeSession((method, params) => {
      if (method === 'Runtime.evaluate') {
        const expression = String(params?.expression ?? '');
        if (expression === 'globalThis') return { result: { objectId: 'global-1' } };
        return { result: { value: true } };
      }
      if (method === 'Runtime.callFunctionOn') return { result: { type: 'undefined' } };
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, {
      function: '() => undefined',
      waitForStableDom: false,
    });

    expect(payload.success).toBe(true);
    expect(payload.result).toBeNull();
    expect(
      fake.send.mock.calls.some(
        ([method, params]) =>
          method === 'Runtime.evaluate' &&
          String((params as Record<string, unknown> | undefined)?.expression).includes(STABLE_DOM),
      ),
    ).toBe(false);
  });

  it('surfaces evaluation exceptions as runtime errors', async () => {
    const fake = createFakeSession((method, params) => {
      if (method === 'Runtime.evaluate') {
        const expression = String(params?.expression ?? '');
        if (expression === 'globalThis') return { result: { objectId: 'global-1' } };
        return { result: { value: true } };
      }
      if (method === 'Runtime.callFunctionOn') {
        return {
          exceptionDetails: {
            text: 'Uncaught',
            exception: { description: 'Error: boom' },
          },
        };
      }
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, { function: '() => { throw new Error("boom"); }' });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('RUNTIME');
    expect(payload.error).toContain('Error: boom');
  });
});
