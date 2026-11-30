import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type {
  DevtoolsCdpSession,
  DevtoolsContext,
  DevtoolsPage,
} from '@server/domains/devtools/cdp';
import { handleDevtoolsResizePage } from '@server/domains/devtools/handlers/window';
import { windowToolDefinitions } from '@server/domains/devtools/definitions.window';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';

type SendHandler = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

interface FakeSession {
  readonly session: DevtoolsCdpSession;
  readonly send: Mock;
  readonly detach: Mock;
}

function createFakeSession(handler: SendHandler): FakeSession {
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) =>
    handler(method, params),
  );
  const detach = vi.fn(async () => undefined);
  const session: DevtoolsCdpSession = {
    send: (method, params) => (params === undefined ? send(method) : send(method, params)),
    on: () => undefined,
    detach: () => detach(),
  };
  return { session, send, detach };
}

function createContext(sessionFactory: () => Promise<DevtoolsCdpSession>): {
  ctx: DevtoolsContext;
  pageSession: Mock;
} {
  const pageSession = vi.fn(sessionFactory);
  const page: DevtoolsPage = {
    url: () => TEST_URLS.root,
    createCDPSession: async () => pageSession(),
    evaluate: async () => undefined,
  };
  return {
    ctx: { deps: { getPage: async () => page }, state: createDevtoolsState() },
    pageSession,
  };
}

interface ResizePayload {
  success: boolean;
  code?: string;
  error?: string;
  resized?: boolean;
  windowId?: number;
  windowState?: string;
  width?: number;
  height?: number;
  requested?: { width: number; height: number; windowState?: string };
  viewport?: { width: number; height: number };
}

async function call(ctx: DevtoolsContext, args: Record<string, unknown>): Promise<ResizePayload> {
  return parseJson<ResizePayload>(getResponseText(await handleDevtoolsResizePage(ctx, args)));
}

function windowRoutes(overrides: Record<string, unknown> = {}) {
  return async (method: string): Promise<unknown> => {
    if (method in overrides) return overrides[method];
    if (method === 'Browser.getWindowForTarget') return { windowId: 7 };
    if (method === 'Browser.setWindowBounds') return {};
    if (method === 'Browser.getWindowBounds') {
      return { bounds: { left: 0, top: 0, width: 1024, height: 768, windowState: 'normal' } };
    }
    if (method === 'Page.getLayoutMetrics') {
      return { cssLayoutViewport: { clientWidth: 1024, clientHeight: 700 } };
    }
    throw new Error(`unexpected CDP method ${method}`);
  };
}

describe('devtools_resize_page', () => {
  it('resizes the real window through the page session and reads it back', async () => {
    const fake = createFakeSession(windowRoutes());
    const { ctx, pageSession } = createContext(async () => fake.session);

    const payload = await call(ctx, { width: 1024, height: 768 });

    expect(payload).toEqual({
      success: true,
      resized: true,
      windowId: 7,
      requested: { width: 1024, height: 768 },
      windowState: 'normal',
      width: 1024,
      height: 768,
      viewport: { width: 1024, height: 700 },
    });
    expect(pageSession).toHaveBeenCalledOnce();
    expect(fake.send).toHaveBeenCalledWith('Browser.getWindowForTarget');
    expect(fake.send).toHaveBeenCalledWith('Browser.setWindowBounds', {
      windowId: 7,
      bounds: { width: 1024, height: 768 },
    });
    expect(fake.send).toHaveBeenCalledWith('Browser.getWindowBounds', { windowId: 7 });
    expect(fake.send).toHaveBeenCalledWith('Page.getLayoutMetrics');
    expect(fake.detach).toHaveBeenCalledOnce();
  });

  it('only sends the window state for maximized windows', async () => {
    const fake = createFakeSession(
      windowRoutes({
        'Browser.getWindowBounds': {
          bounds: { left: 0, top: 0, width: 1920, height: 1080, windowState: 'maximized' },
        },
      }),
    );
    const { ctx } = createContext(async () => fake.session);

    const payload = await call(ctx, {
      width: 1280,
      height: 720,
      windowState: 'maximized',
    });

    expect(payload.success).toBe(true);
    expect(payload.windowState).toBe('maximized');
    expect(payload.requested).toEqual({
      width: 1280,
      height: 720,
      windowState: 'maximized',
    });
    expect(fake.send).toHaveBeenCalledWith('Browser.setWindowBounds', {
      windowId: 7,
      bounds: { windowState: 'maximized' },
    });
  });

  it('reports PREREQUISITE when the page session cannot be created', async () => {
    const { ctx } = createContext(async () => {
      throw new Error('no target');
    });

    const payload = await call(ctx, { width: 800, height: 600 });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('PREREQUISITE');
    expect(payload.error).toContain('CDP session');
  });

  it('validates dimensions before touching the browser', async () => {
    const { ctx } = createContext(async () => {
      throw new Error('must not be called');
    });

    const tooWide = await call(ctx, { width: 10001, height: 600 });
    const fractional = await call(ctx, { width: 800.5, height: 600 });

    expect(tooWide.success).toBe(false);
    expect(tooWide.code).toBe('VALIDATION');
    expect(fractional.success).toBe(false);
    expect(fractional.code).toBe('VALIDATION');
  });

  it('exposes the tool definition with required dimensions', () => {
    expect(windowToolDefinitions.map((definition) => definition.name)).toEqual([
      'devtools_resize_page',
    ]);
    const definition = windowToolDefinitions[0];
    expect(definition?.inputSchema.required).toEqual(['width', 'height']);
    const properties = definition?.inputSchema.properties as Record<string, unknown>;
    expect(properties['windowState']).toMatchObject({
      enum: ['normal', 'maximized', 'fullscreen'],
    });
  });
});
