import { describe, expect, it, vi } from 'vitest';
import {
  handleDevtoolsTypeText,
  handleDevtoolsUploadFiles,
} from '@server/domains/devtools/handlers/a11y';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type {
  DevtoolsCdpSession,
  DevtoolsContext,
  DevtoolsPage,
} from '@server/domains/devtools/cdp';
import type { ToolResponse } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';

interface Payload {
  success: boolean;
  code?: string;
  error?: string;
  typed?: string;
  submitKey?: string;
  ok?: boolean;
  uploaded?: string[];
  uid?: string;
}

type Route = (method: string, params: Record<string, unknown> | undefined) => unknown;

function makeSend(route: Route) {
  return vi.fn(async (method: string, params?: Record<string, unknown>): Promise<unknown> =>
    route(method, params),
  );
}

function setup(route: Route, url = TEST_URLS.root) {
  const send = makeSend(route);
  const session: DevtoolsCdpSession = {
    send,
    on: vi.fn(),
    detach: vi.fn(async () => undefined),
  };
  const page: DevtoolsPage = {
    url: () => url,
    createCDPSession: async () => session,
    evaluate: async () => undefined,
  };
  const ctx: DevtoolsContext = {
    deps: { getPage: async () => page },
    state: createDevtoolsState(),
  };
  return { send, session, page, ctx };
}

async function readPayload(response: Promise<ToolResponse>): Promise<Payload> {
  return parseJson<Payload>(getResponseText(await response));
}

function callsTo(send: { mock: { calls: unknown[][] } }, method: string): unknown[][] {
  return send.mock.calls.filter(([name]) => name === method);
}

const FILES = ['/tmp/report.csv', '/tmp/avatar.png'];

describe('devtools_type_text', () => {
  it('inserts text and presses Enter as a real key event', async () => {
    const { send, session, ctx } = setup((method) => {
      if (method === 'Input.insertText') return {};
      if (method === 'Input.dispatchKeyEvent') return {};
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(
      handleDevtoolsTypeText(ctx, { text: 'hello', submitKey: 'Enter' }),
    );

    expect(payload).toMatchObject({
      success: true,
      typed: 'hello',
      submitKey: 'Enter',
      ok: true,
    });
    expect(send).toHaveBeenCalledWith('Input.insertText', { text: 'hello' });
    expect(callsTo(send, 'Input.dispatchKeyEvent')).toEqual([
      [
        'Input.dispatchKeyEvent',
        {
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          text: '\r',
          unmodifiedText: '\r',
        },
      ],
      [
        'Input.dispatchKeyEvent',
        {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        },
      ],
    ]);
    expect(session.detach).toHaveBeenCalledTimes(1);
  });

  it('presses Tab without a text field so focus can move', async () => {
    const { send, ctx } = setup((method) => {
      if (method === 'Input.insertText') return {};
      if (method === 'Input.dispatchKeyEvent') return {};
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(handleDevtoolsTypeText(ctx, { text: 'a', submitKey: 'Tab' }));

    expect(payload).toMatchObject({ success: true, typed: 'a', submitKey: 'Tab', ok: true });
    expect(callsTo(send, 'Input.dispatchKeyEvent')).toEqual([
      [
        'Input.dispatchKeyEvent',
        {
          type: 'keyDown',
          key: 'Tab',
          code: 'Tab',
          windowsVirtualKeyCode: 9,
          nativeVirtualKeyCode: 9,
        },
      ],
      [
        'Input.dispatchKeyEvent',
        {
          type: 'keyUp',
          key: 'Tab',
          code: 'Tab',
          windowsVirtualKeyCode: 9,
          nativeVirtualKeyCode: 9,
        },
      ],
    ]);
  });

  it('types without a submit key when none is requested', async () => {
    const { send, ctx } = setup((method) => {
      if (method === 'Input.insertText') return {};
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(handleDevtoolsTypeText(ctx, { text: 'plain' }));

    expect(payload).toMatchObject({ success: true, typed: 'plain', ok: true });
    expect(payload.submitKey).toBeUndefined();
    expect(callsTo(send, 'Input.dispatchKeyEvent')).toEqual([]);
  });

  it('rejects an unknown submitKey before touching the page', async () => {
    const getPage = vi.fn(async () => {
      throw new Error('should not resolve a page');
    });
    const ctx: DevtoolsContext = { deps: { getPage }, state: createDevtoolsState() };

    const payload = await readPayload(
      handleDevtoolsTypeText(ctx, { text: 'x', submitKey: 'Space' }),
    );

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(getPage).not.toHaveBeenCalled();
  });

  it('reports a missing focused editable as PREREQUISITE', async () => {
    const { ctx } = setup((method) => {
      if (method === 'Input.insertText') throw new Error('Element is not focused');
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(handleDevtoolsTypeText(ctx, { text: 'x' }));

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('PREREQUISITE');
  });

  it('reports other insertText failures as CONNECTION', async () => {
    const { ctx } = setup((method) => {
      if (method === 'Input.insertText') throw new Error('Session closed');
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(handleDevtoolsTypeText(ctx, { text: 'x' }));

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('CONNECTION');
  });
});

describe('devtools_upload_files', () => {
  it('sets the file list on a file input addressed by uid', async () => {
    const { send, page, ctx } = setup((method) => {
      if (method === 'DOM.enable') return {};
      if (method === 'DOM.setFileInputFiles') return {};
      throw new Error(`unexpected CDP method ${method}`);
    });
    ctx.state.uidMaps.set(page, new Map([['ax-0', 321]]));

    const payload = await readPayload(
      handleDevtoolsUploadFiles(ctx, { uid: 'ax-0', filePaths: FILES }),
    );

    expect(payload).toMatchObject({ success: true, uploaded: FILES, uid: 'ax-0' });
    expect(send).toHaveBeenCalledWith('DOM.enable');
    expect(send).toHaveBeenCalledWith('DOM.setFileInputFiles', {
      files: FILES,
      backendNodeId: 321,
    });
  });

  it('reports an unknown uid as NOT_FOUND without enabling the DOM domain', async () => {
    const { send, ctx } = setup((method) => {
      throw new Error(`unexpected CDP method ${method}`);
    });

    const payload = await readPayload(
      handleDevtoolsUploadFiles(ctx, { uid: 'ax-9', filePaths: FILES }),
    );

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
    expect(payload.error).toContain('devtools_snapshot');
    expect(send).not.toHaveBeenCalled();
  });

  it('returns a soft failure when the node is not a file input', async () => {
    const { page, ctx } = setup((method) => {
      if (method === 'DOM.enable') return {};
      if (method === 'DOM.setFileInputFiles') {
        throw new Error('Node is not a file input element');
      }
      throw new Error(`unexpected CDP method ${method}`);
    });
    ctx.state.uidMaps.set(page, new Map([['ax-0', 55]]));

    const payload = await readPayload(
      handleDevtoolsUploadFiles(ctx, { uid: 'ax-0', filePaths: FILES }),
    );

    expect(payload.success).toBe(false);
    expect(payload.error).toContain('not a file input');
  });

  it('validates an empty filePaths list', async () => {
    const { ctx } = setup(() => ({}));

    const payload = await readPayload(
      handleDevtoolsUploadFiles(ctx, { uid: 'ax-0', filePaths: [] }),
    );

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
  });
});
