import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type {
  DevtoolsCdpSession,
  DevtoolsContext,
  DevtoolsPage,
} from '@server/domains/devtools/cdp';
import { handleDevtoolsScreenshot } from '@server/domains/devtools/handlers/logpoints';
import { getProjectRoot } from '@utils/outputPaths';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';

vi.mock('@utils/artifacts', () => ({
  resolveArtifactPath: vi.fn(async () => ({
    absolutePath: 'D:/tmp/shot.png',
    displayPath: 'artifacts/devtools-screenshots/captures/shot.png',
  })),
  writeArtifactContent: vi.fn(async () => ({})),
}));

import { resolveArtifactPath, writeArtifactContent } from '@utils/artifacts';

const SCREENSHOT_BASE64 = 'aGVsbG8=';

type SendHandler = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

interface FakeSession {
  readonly session: DevtoolsCdpSession;
  readonly send: ReturnType<typeof vi.fn>;
  readonly detach: ReturnType<typeof vi.fn>;
}

function createFakeSession(handler?: SendHandler): FakeSession {
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) =>
    handler ? handler(method, params) : {},
  );
  const detach = vi.fn(async () => undefined);
  const session: DevtoolsCdpSession = {
    send: (method, params) => (params === undefined ? send(method) : send(method, params)),
    on: () => undefined,
    detach: () => detach(),
  };
  return { session, send, detach };
}

function createContext(session: DevtoolsCdpSession): {
  ctx: DevtoolsContext;
  page: DevtoolsPage;
} {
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

interface ScreenshotPayload {
  success: boolean;
  code?: string;
  error?: string;
  artifact?: string;
  format?: string;
  mode?: string;
  width?: number;
  height?: number;
  filePath?: string;
  sizeBytes?: number;
}

function captureParams(fake: FakeSession): Record<string, unknown> | undefined {
  const entry = fake.send.mock.calls.find(([method]) => method === 'Page.captureScreenshot');
  return entry?.[1];
}

async function call(
  ctx: DevtoolsContext,
  args: Record<string, unknown>,
): Promise<ScreenshotPayload> {
  return parseJson<ScreenshotPayload>(getResponseText(await handleDevtoolsScreenshot(ctx, args)));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveArtifactPath).mockResolvedValue({
    absolutePath: 'D:/tmp/shot.png',
    displayPath: 'artifacts/devtools-screenshots/captures/shot.png',
  });
  vi.mocked(writeArtifactContent).mockResolvedValue({});
});

describe('devtools_screenshot', () => {
  it('clips a uid capture from the DOM content quad and writes base64 data', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [10, 20, 110, 20, 110, 70, 10, 70] } };
      }
      if (method === 'Page.captureScreenshot') return { data: SCREENSHOT_BASE64 };
      return {};
    });
    const { ctx, page } = createContext(fake.session);
    ctx.state.uidMaps.set(page, new Map([['node-1', 42]]));

    const payload = await call(ctx, { uid: 'node-1' });

    expect(payload).toEqual({
      success: true,
      artifact: 'artifacts/devtools-screenshots/captures/shot.png',
      format: 'png',
      mode: 'uid',
      width: 100,
      height: 50,
    });
    expect(fake.send).toHaveBeenCalledWith('DOM.enable');
    expect(fake.send).toHaveBeenCalledWith('DOM.getBoxModel', { backendNodeId: 42 });
    expect(captureParams(fake)).toEqual({
      format: 'png',
      clip: { x: 10, y: 20, width: 100, height: 50, scale: 1 },
    });
    expect(resolveArtifactPath).toHaveBeenCalledWith({
      category: 'captures',
      toolName: 'devtools_screenshot',
      customDir: 'artifacts/devtools-screenshots/captures',
      ext: 'png',
    });
    expect(writeArtifactContent).toHaveBeenCalledWith(
      'D:/tmp/shot.png',
      Buffer.from(SCREENSHOT_BASE64, 'base64'),
      { encrypt: false, category: 'captures' },
    );
    // Screenshots are one-shot: the CDP session is detached.
    expect(fake.detach).toHaveBeenCalledTimes(1);
  });

  it('clips a full-page capture from cssContentSize', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssContentSize: { width: 1280, height: 2000 },
          contentSize: { width: 1200, height: 1800 },
        };
      }
      if (method === 'Page.captureScreenshot') return { data: SCREENSHOT_BASE64 };
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, { fullPage: true });

    expect(payload.success).toBe(true);
    expect(payload.mode).toBe('fullPage');
    expect(payload.width).toBe(1280);
    expect(payload.height).toBe(2000);
    expect(fake.send).toHaveBeenCalledWith('Page.enable');
    expect(captureParams(fake)).toEqual({
      format: 'png',
      clip: { x: 0, y: 0, width: 1280, height: 2000, scale: 1 },
      captureBeyondViewport: true,
    });
  });

  it('captures the viewport with jpeg quality and no clip', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'Page.getLayoutMetrics') {
        return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
      }
      if (method === 'Page.captureScreenshot') return { data: SCREENSHOT_BASE64 };
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, { format: 'jpeg', quality: 80 });

    expect(payload.success).toBe(true);
    expect(payload.format).toBe('jpeg');
    expect(payload.mode).toBe('viewport');
    expect(payload.width).toBe(800);
    expect(payload.height).toBe(600);
    expect(captureParams(fake)).toEqual({ format: 'jpeg', quality: 80 });
    expect(resolveArtifactPath).toHaveBeenCalledWith({
      category: 'captures',
      toolName: 'devtools_screenshot',
      customDir: 'artifacts/devtools-screenshots/captures',
      ext: 'jpeg',
    });
  });

  it('writes a webp capture with quality and transparent background to filePath', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jshook-shot-'));
    const filePath = join(dir, 'capture.webp');
    try {
      const fake = createFakeSession(async (method) => {
        if (method === 'Page.getLayoutMetrics') {
          return { cssLayoutViewport: { clientWidth: 640, clientHeight: 480 } };
        }
        if (method === 'Page.captureScreenshot') return { data: SCREENSHOT_BASE64 };
        return {};
      });
      const { ctx } = createContext(fake.session);

      const payload = await call(ctx, {
        format: 'webp',
        quality: 90,
        omitBackground: true,
        filePath,
      });

      expect(payload).toEqual({
        success: true,
        filePath,
        sizeBytes: Buffer.from(SCREENSHOT_BASE64, 'base64').byteLength,
        format: 'webp',
        mode: 'viewport',
        width: 640,
        height: 480,
      });
      expect(captureParams(fake)).toEqual({
        format: 'webp',
        quality: 90,
        omitBackground: true,
      });
      expect(await readFile(filePath)).toEqual(Buffer.from(SCREENSHOT_BASE64, 'base64'));
      expect(writeArtifactContent).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not forward omitBackground for jpeg captures', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'Page.getLayoutMetrics') {
        return { cssLayoutViewport: { clientWidth: 320, clientHeight: 200 } };
      }
      if (method === 'Page.captureScreenshot') return { data: SCREENSHOT_BASE64 };
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, { format: 'jpeg', omitBackground: true });

    expect(payload.success).toBe(true);
    expect(payload.format).toBe('jpeg');
    expect(captureParams(fake)).toEqual({ format: 'jpeg' });
    // Artifact mode still writes through the capture artifact helper.
    expect(writeArtifactContent).toHaveBeenCalledOnce();
  });

  it('rejects a filePath outside the allowed output roots', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'Page.getLayoutMetrics') {
        return { cssLayoutViewport: { clientWidth: 320, clientHeight: 200 } };
      }
      if (method === 'Page.captureScreenshot') return { data: SCREENSHOT_BASE64 };
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, {
      filePath: resolve(getProjectRoot(), '..', 'jshook-outside-shot.png'),
    });

    expect(payload.success).toBe(false);
    expect(payload.error).toContain('Failed to write screenshot');
    expect(writeArtifactContent).not.toHaveBeenCalled();
  });

  it('fails softly with NOT_FOUND for an unknown uid', async () => {
    const fake = createFakeSession(async () => ({}));
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, { uid: 'missing' });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
    expect(payload.error).toContain('missing');
    expect(fake.send).not.toHaveBeenCalledWith('DOM.getBoxModel', expect.anything());
    expect(writeArtifactContent).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range quality before touching the page', async () => {
    const fake = createFakeSession(async () => ({}));
    const { ctx } = createContext(fake.session);

    const payload = await call(ctx, { format: 'jpeg', quality: 101 });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(fake.send).not.toHaveBeenCalled();
  });
});
