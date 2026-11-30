import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type {
  DevtoolsCdpSession,
  DevtoolsContext,
  DevtoolsPage,
} from '@server/domains/devtools/cdp';
import {
  handleDevtoolsEmulate,
  handleDevtoolsGetCssStyles,
  handleDevtoolsScreencastStart,
  handleDevtoolsScreencastStop,
} from '@server/domains/devtools/handlers/emulation';
import type { ToolArgs, ToolResponse } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';

vi.mock('@utils/artifacts', () => ({
  resolveArtifactPath: vi.fn(async () => ({
    absolutePath: 'D:/tmp/rec.json',
    displayPath: 'artifacts/captures/rec.json',
  })),
  writeArtifactContent: vi.fn(async () => ({})),
}));

import { resolveArtifactPath, writeArtifactContent } from '@utils/artifacts';

type SendHandler = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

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

type Handler = (ctx: DevtoolsContext, args: ToolArgs) => Promise<ToolResponse>;

interface BasePayload {
  success: boolean;
  code?: string;
  error?: string;
}

async function call<T extends BasePayload>(
  handler: Handler,
  ctx: DevtoolsContext,
  args: Record<string, unknown> = {},
): Promise<T> {
  return parseJson<T>(getResponseText(await handler(ctx, args)));
}

interface EmulatePayload extends BasePayload {
  applied: {
    colorScheme: string | null;
    forcedColors: string | null;
    cpuThrottlingRate: number;
    geolocation: { latitude: number; longitude: number; accuracy?: number } | null;
    extraHttpHeaders: Record<string, string>;
    timezone: string | null;
    locale: string | null;
    visionDeficiency: string;
    touch: boolean;
    scriptExecutionDisabled: boolean;
    viewport: {
      width: number;
      height: number;
      deviceScaleFactor: number;
      isMobile: boolean;
      hasTouch: boolean;
    } | null;
  };
}

interface CssPayload extends BasePayload {
  nodeId: number;
  matched: Array<{
    origin: string;
    selector: string;
    properties: Array<{ name: string; value: string }>;
  }>;
  inline: Array<{ name: string; value: string }>;
  computed: Record<string, string>;
  platformFonts: Array<{ familyName: string; glyphCount: number }>;
}

interface ScreencastStartPayload extends BasePayload {
  recordingId: string;
  captureFormat: string;
  format: string;
  maxFrames: number;
}

interface ScreencastStopPayload extends BasePayload {
  recordingId?: string;
  captureFormat?: string;
  frameCount?: number;
  artifact?: string;
  filePath?: string;
  artifactPath?: string;
  sizeBytes?: number;
  durationMs?: number;
  mimeType?: string;
  stopped?: number;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveArtifactPath).mockResolvedValue({
    absolutePath: 'D:/tmp/rec.json',
    displayPath: 'artifacts/captures/rec.json',
  });
  vi.mocked(writeArtifactContent).mockResolvedValue({});
});

describe('devtools_emulate', () => {
  it('resets every emulation override when called without options', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const payload = await call<EmulatePayload>(handleDevtoolsEmulate, ctx);

    expect(payload.success).toBe(true);
    expect(payload.applied).toEqual({
      colorScheme: null,
      forcedColors: null,
      cpuThrottlingRate: 1,
      geolocation: null,
      extraHttpHeaders: {},
      timezone: null,
      locale: null,
      visionDeficiency: 'none',
      touch: false,
      scriptExecutionDisabled: false,
      viewport: null,
    });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setEmulatedMedia', { features: [] });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setCPUThrottlingRate', { rate: 1 });
    expect(fake.send).toHaveBeenCalledWith('Emulation.clearGeolocationOverride');
    expect(fake.send).toHaveBeenCalledWith('Network.enable');
    expect(fake.send).toHaveBeenCalledWith('Network.setExtraHTTPHeaders', { headers: {} });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setTimezoneOverride', { timezoneId: '' });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setLocaleOverride', { locale: '' });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setEmulatedVisionDeficiency', {
      type: 'none',
    });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setTouchEmulationEnabled', {
      enabled: false,
      maxTouchPoints: 5,
    });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setScriptExecutionDisabled', {
      value: false,
    });
    expect(fake.send).toHaveBeenCalledWith('Emulation.clearDeviceMetricsOverride');
    // Overrides are session-scoped: the session must stay attached.
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it('reuses one persistent CDP session across emulate calls', async () => {
    const fake = createFakeSession();
    const createSession = vi.fn(async () => fake.session);
    const page: DevtoolsPage = {
      url: () => TEST_URLS.root,
      createCDPSession: createSession,
      evaluate: async () => undefined,
    };
    const ctx: DevtoolsContext = {
      deps: { getPage: async () => page },
      state: createDevtoolsState(),
    };

    await call(handleDevtoolsEmulate, ctx, { colorScheme: 'dark' });
    await call(handleDevtoolsEmulate, ctx, { colorScheme: 'dark' });

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it('applies every provided override', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const payload = await call<EmulatePayload>(handleDevtoolsEmulate, ctx, {
      colorScheme: 'dark',
      forcedColors: 'active',
      cpuThrottlingRate: 4,
      geolocation: '12.5,-7.25',
      extraHttpHeaders: { 'x-token': 'abc' },
      timezone: 'Europe/Paris',
      locale: 'fr-FR',
      visionDeficiency: 'tritanopia',
      touch: true,
      scriptExecutionDisabled: true,
    });

    expect(payload.success).toBe(true);
    expect(fake.send).toHaveBeenCalledWith('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-color-scheme', value: 'dark' },
        { name: 'forced-colors', value: 'active' },
      ],
    });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setCPUThrottlingRate', { rate: 4 });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setGeolocationOverride', {
      latitude: 12.5,
      longitude: -7.25,
    });
    expect(fake.send).toHaveBeenCalledWith('Network.setExtraHTTPHeaders', {
      headers: { 'x-token': 'abc' },
    });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setTimezoneOverride', {
      timezoneId: 'Europe/Paris',
    });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setLocaleOverride', { locale: 'fr-FR' });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setEmulatedVisionDeficiency', {
      type: 'tritanopia',
    });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setTouchEmulationEnabled', {
      enabled: true,
      maxTouchPoints: 5,
    });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setScriptExecutionDisabled', {
      value: true,
    });
    expect(fake.send).not.toHaveBeenCalledWith('Emulation.clearGeolocationOverride');
    expect(payload.applied.geolocation).toEqual({ latitude: 12.5, longitude: -7.25 });
    expect(payload.applied.colorScheme).toBe('dark');
    expect(payload.applied.forcedColors).toBe('active');
    expect(payload.applied.timezone).toBe('Europe/Paris');
  });

  it('applies a viewport override and clears it when omitted', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const payload = await call<EmulatePayload>(handleDevtoolsEmulate, ctx, {
      viewport: {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
      },
    });

    expect(payload.success).toBe(true);
    expect(fake.send).toHaveBeenCalledWith('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setTouchEmulationEnabled', {
      enabled: true,
      maxTouchPoints: 5,
    });
    expect(payload.applied.viewport).toEqual({
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });

    await call<EmulatePayload>(handleDevtoolsEmulate, ctx, {});
    expect(fake.send).toHaveBeenCalledWith('Emulation.clearDeviceMetricsOverride');
  });

  it('rejects an invalid viewport', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const payload = await call<EmulatePayload>(handleDevtoolsEmulate, ctx, {
      viewport: { width: 0, height: 844 },
    });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
  });

  it('accepts a geolocation object with accuracy', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const payload = await call<EmulatePayload>(handleDevtoolsEmulate, ctx, {
      geolocation: { latitude: 48.85, longitude: 2.35, accuracy: 15 },
    });

    expect(payload.success).toBe(true);
    expect(fake.send).toHaveBeenCalledWith('Emulation.setGeolocationOverride', {
      latitude: 48.85,
      longitude: 2.35,
      accuracy: 15,
    });
  });

  it('rejects an out-of-range CPU throttle rate before touching CDP', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const payload = await call<EmulatePayload>(handleDevtoolsEmulate, ctx, {
      cpuThrottlingRate: 25,
    });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(fake.send).not.toHaveBeenCalled();
  });

  it('maps CDP failures to classified errors', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'Network.enable') throw new Error('Network domain unavailable');
      return {};
    });
    const { ctx } = createContext(fake.session);

    const payload = await call<EmulatePayload>(handleDevtoolsEmulate, ctx, { touch: true });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('RUNTIME');
    expect(payload.error).toContain('Network.enable');
  });
});

function cssRoutes(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    'DOM.getDocument': { root: { nodeId: 1 } },
    'DOM.querySelector': { nodeId: 42 },
    'DOM.pushNodesByBackendIdsToFrontend': { nodeIds: [77] },
    'CSS.enable': {},
    'CSS.getMatchedStylesForNode': {
      matchedCSSRules: [
        {
          rule: {
            origin: 'regular',
            selectorList: { selectors: [{ text: '.a' }, { text: '.b' }] },
            style: {
              cssProperties: [
                { name: 'color', value: 'red' },
                { name: 'margin', value: '0px' },
              ],
            },
          },
        },
      ],
    },
    'CSS.getInlineStylesForNode': {
      inlineStyle: { cssProperties: [{ name: 'padding', value: '4px' }] },
    },
    'CSS.getComputedStyleForNode': {
      computedStyle: [
        { name: 'display', value: 'block' },
        { name: 'color', value: 'rgb(255, 0, 0)' },
      ],
    },
    'CSS.getPlatformFontsForNode': {
      fonts: [{ familyName: 'Arial', glyphCount: 3 }],
    },
    ...overrides,
  };
}

describe('devtools_get_css_styles', () => {
  it('resolves a selector and shapes matched, inline, computed and font payloads', async () => {
    const routes = cssRoutes();
    const fake = createFakeSession(async (method) => routes[method] ?? {});
    const { ctx } = createContext(fake.session);

    const payload = await call<CssPayload>(handleDevtoolsGetCssStyles, ctx, {
      selector: ' #hero ',
    });

    expect(payload.success).toBe(true);
    expect(payload.nodeId).toBe(42);
    expect(fake.send).toHaveBeenCalledWith('DOM.getDocument', { depth: 0 });
    expect(fake.send).toHaveBeenCalledWith('DOM.querySelector', {
      nodeId: 1,
      selector: '#hero',
    });
    expect(fake.send).toHaveBeenCalledWith('CSS.enable');
    expect(fake.send).toHaveBeenCalledWith('CSS.getMatchedStylesForNode', { nodeId: 42 });
    expect(payload.matched).toEqual([
      {
        origin: 'regular',
        selector: '.a, .b',
        properties: [
          { name: 'color', value: 'red' },
          { name: 'margin', value: '0px' },
        ],
      },
    ]);
    expect(payload.inline).toEqual([{ name: 'padding', value: '4px' }]);
    expect(payload.computed).toEqual({ display: 'block', color: 'rgb(255, 0, 0)' });
    expect(payload.platformFonts).toEqual([{ familyName: 'Arial', glyphCount: 3 }]);
  });

  it('resolves an accessibility uid through the backend node map', async () => {
    const routes = cssRoutes();
    const fake = createFakeSession(async (method) => routes[method] ?? {});
    const { ctx, page } = createContext(fake.session);
    ctx.state.uidMaps.set(page, new Map([['node-1', 500]]));

    const payload = await call<CssPayload>(handleDevtoolsGetCssStyles, ctx, { uid: 'node-1' });

    expect(payload.success).toBe(true);
    expect(fake.send).toHaveBeenCalledWith('DOM.pushNodesByBackendIdsToFrontend', {
      backendNodeIds: [500],
    });
    expect(fake.send).toHaveBeenCalledWith('CSS.getMatchedStylesForNode', { nodeId: 77 });
    expect(fake.send).not.toHaveBeenCalledWith('DOM.getDocument', { depth: 0 });
  });

  it('requires uid or selector', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const payload = await call<CssPayload>(handleDevtoolsGetCssStyles, ctx, {});

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(fake.send).not.toHaveBeenCalled();
  });

  it('rejects an unknown accessibility uid', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const payload = await call<CssPayload>(handleDevtoolsGetCssStyles, ctx, { uid: 'missing' });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
    expect(fake.send).not.toHaveBeenCalled();
  });

  it('reports a missing selector match as NOT_FOUND', async () => {
    const routes = cssRoutes({ 'DOM.querySelector': { nodeId: 0 } });
    const fake = createFakeSession(async (method) => routes[method] ?? {});
    const { ctx } = createContext(fake.session);

    const payload = await call<CssPayload>(handleDevtoolsGetCssStyles, ctx, {
      selector: '#missing',
    });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
  });

  it('truncates the computed style to 200 entries', async () => {
    const computedStyle = Array.from({ length: 250 }, (_, index) => ({
      name: `--prop-${index}`,
      value: String(index),
    }));
    const routes = cssRoutes({ 'CSS.getComputedStyleForNode': { computedStyle } });
    const fake = createFakeSession(async (method) => routes[method] ?? {});
    const { ctx } = createContext(fake.session);

    const payload = await call<CssPayload>(handleDevtoolsGetCssStyles, ctx, { selector: 'body' });

    expect(Object.keys(payload.computed)).toHaveLength(200);
    expect(payload.computed['--prop-0']).toBe('0');
    expect(payload.computed['--prop-199']).toBe('199');
    expect(payload.computed['--prop-200']).toBeUndefined();
  });
});

describe('devtools_screencast', () => {
  it('starts a recording, acks frames and buffers them', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const started = await call<ScreencastStartPayload>(handleDevtoolsScreencastStart, ctx, {});

    expect(started.success).toBe(true);
    expect(started.captureFormat).toBe('frames');
    expect(started.format).toBe('jpeg');
    expect(started.maxFrames).toBe(300);
    expect(fake.send).toHaveBeenCalledWith('Page.startScreencast', {
      format: 'jpeg',
      quality: 70,
      everyNthFrame: 1,
    });

    const recording = ctx.state.screencasts.get(started.recordingId);
    expect(recording).toBeDefined();

    fake.emit('Page.screencastFrame', { data: 'AAAA', sessionId: 7, metadata: {} });

    await vi.waitFor(() => {
      expect(fake.send).toHaveBeenCalledWith('Page.screencastFrameAck', { sessionId: 7 });
    });
    expect(recording?.frames).toEqual(['AAAA']);
  });

  it('stops one recording, detaches its session and persists the frames', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);
    const started = await call<ScreencastStartPayload>(handleDevtoolsScreencastStart, ctx, {
      format: 'png',
      maxWidth: 640,
      maxHeight: 480,
      maxFrames: 10,
    });

    fake.emit('Page.screencastFrame', { data: 'AAAA', sessionId: 1 });
    fake.emit('Page.screencastFrame', { data: 'BBBB', sessionId: 2 });

    const stopped = await call<ScreencastStopPayload>(handleDevtoolsScreencastStop, ctx, {
      recordingId: started.recordingId,
    });

    expect(stopped.success).toBe(true);
    expect(stopped.recordingId).toBe(started.recordingId);
    expect(stopped.frameCount).toBe(2);
    expect(stopped.artifact).toBe('artifacts/captures/rec.json');
    expect(fake.send).toHaveBeenCalledWith('Page.startScreencast', {
      format: 'png',
      quality: 70,
      everyNthFrame: 1,
      maxWidth: 640,
      maxHeight: 480,
    });
    expect(fake.send).toHaveBeenCalledWith('Page.stopScreencast');
    expect(fake.detach).toHaveBeenCalledTimes(1);
    expect(ctx.state.screencasts.size).toBe(0);
    expect(resolveArtifactPath).toHaveBeenCalledWith({
      category: 'captures',
      toolName: 'devtools_screencast',
      target: started.recordingId,
      ext: 'json',
    });
    expect(writeArtifactContent).toHaveBeenCalledWith(
      'D:/tmp/rec.json',
      expect.stringContaining('"frameCount":2'),
      { encrypt: false, category: 'captures' },
    );
    expect(writeArtifactContent).toHaveBeenCalledWith(
      'D:/tmp/rec.json',
      expect.stringContaining('BBBB'),
      { encrypt: false, category: 'captures' },
    );
  });

  it('auto-stops at maxFrames and can still be stopped idempotently', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);
    const started = await call<ScreencastStartPayload>(handleDevtoolsScreencastStart, ctx, {
      maxFrames: 1,
    });

    fake.emit('Page.screencastFrame', { data: 'ONLY', sessionId: 9 });

    await vi.waitFor(() => {
      expect(fake.detach).toHaveBeenCalledTimes(1);
    });
    expect(ctx.state.screencasts.size).toBe(0);

    const stopped = await call<ScreencastStopPayload>(handleDevtoolsScreencastStop, ctx, {
      recordingId: started.recordingId,
    });
    expect(stopped.success).toBe(true);
    expect(stopped.frameCount).toBe(1);
    expect(stopped.artifact).toBe('artifacts/captures/rec.json');
  });

  it('stops every active recording when recordingId is omitted', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);
    const first = await call<ScreencastStartPayload>(handleDevtoolsScreencastStart, ctx, {});
    const second = await call<ScreencastStartPayload>(handleDevtoolsScreencastStart, ctx, {});

    const stopped = await call<ScreencastStopPayload>(handleDevtoolsScreencastStop, ctx, {});

    expect(stopped.success).toBe(true);
    expect(stopped.stopped).toBe(2);
    expect(ctx.state.screencasts.size).toBe(0);
    expect(fake.detach).toHaveBeenCalledTimes(2);
    expect(resolveArtifactPath).toHaveBeenCalledWith(
      expect.objectContaining({ target: first.recordingId }),
    );
    expect(resolveArtifactPath).toHaveBeenCalledWith(
      expect.objectContaining({ target: second.recordingId }),
    );
  });

  it('rejects an unknown recording id', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const stopped = await call<ScreencastStopPayload>(handleDevtoolsScreencastStop, ctx, {
      recordingId: 'missing',
    });

    expect(stopped.success).toBe(false);
    expect(stopped.code).toBe('NOT_FOUND');
  });

  it('releases the persistent session when startScreencast fails', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'Page.startScreencast') throw new Error('Page domain unavailable');
      return {};
    });
    const { ctx } = createContext(fake.session);

    const started = await call<ScreencastStartPayload>(handleDevtoolsScreencastStart, ctx, {});

    expect(started.success).toBe(false);
    expect(started.code).toBe('RUNTIME');
    expect(fake.detach).toHaveBeenCalledTimes(1);
    expect(ctx.state.screencasts.size).toBe(0);
  });
});

describe('devtools_screencast mp4', () => {
  it('records an MP4 through Page.startScreenRecording and IO.read chunks', async () => {
    let readCount = 0;
    const fake = createFakeSession(async (method) => {
      if (method === 'Page.startScreenRecording') return { stream: 'stream-1' };
      if (method === 'Page.stopScreenRecording') return { stream: 'stream-1' };
      if (method === 'IO.read') {
        readCount += 1;
        return readCount === 1
          ? { data: Buffer.from('AAAA').toString('base64'), eof: false }
          : { data: Buffer.from('BBBB').toString('base64'), eof: true };
      }
      if (method === 'IO.close') return {};
      return {};
    });
    const { ctx } = createContext(fake.session);
    const directory = await mkdtemp(join(tmpdir(), 'devtools-mp4-'));
    try {
      const destination = join(directory, 'capture.mp4');
      const started = await call<ScreencastStartPayload>(handleDevtoolsScreencastStart, ctx, {
        captureFormat: 'mp4',
        filePath: destination,
        frameRate: 30,
      });

      expect(started.success).toBe(true);
      expect(started.captureFormat).toBe('mp4');
      expect(fake.send).toHaveBeenCalledWith('Page.startScreenRecording', { frameRate: 30 });
      expect(fake.detach).not.toHaveBeenCalled();

      const stopped = await call<ScreencastStopPayload>(handleDevtoolsScreencastStop, ctx, {
        recordingId: started.recordingId,
      });

      expect(stopped.success).toBe(true);
      expect(stopped.captureFormat).toBe('mp4');
      expect(stopped.mimeType).toBe('video/mp4');
      expect(stopped.filePath).toBe(destination);
      expect(stopped.sizeBytes).toBe(8);
      expect(typeof stopped.durationMs).toBe('number');
      expect(await readFile(destination, 'utf8')).toBe('AAAABBBB');
      expect(fake.send).toHaveBeenCalledWith('IO.read', { handle: 'stream-1' });
      expect(fake.send).toHaveBeenCalledWith('IO.close', { handle: 'stream-1' });
      expect(fake.send).toHaveBeenCalledWith('Page.stopScreenRecording');
      expect(fake.detach).toHaveBeenCalledTimes(1);
      expect(ctx.state.screencasts.size).toBe(0);

      const again = await call<ScreencastStopPayload>(handleDevtoolsScreencastStop, ctx, {
        recordingId: started.recordingId,
      });
      expect(again.success).toBe(true);
      expect(again.captureFormat).toBe('mp4');
      expect(again.sizeBytes).toBe(8);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('cleans up state and session when stopping the MP4 recording fails', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'Page.startScreenRecording') return { stream: 'stream-1' };
      if (method === 'Page.stopScreenRecording') throw new Error('stop failed');
      return {};
    });
    const { ctx } = createContext(fake.session);
    const started = await call<ScreencastStartPayload>(handleDevtoolsScreencastStart, ctx, {
      captureFormat: 'mp4',
    });

    const stopped = await call<ScreencastStopPayload>(handleDevtoolsScreencastStop, ctx, {
      recordingId: started.recordingId,
    });

    expect(stopped.success).toBe(false);
    expect(stopped.code).toBe('RUNTIME');
    expect(fake.detach).toHaveBeenCalledTimes(1);
    expect(ctx.state.screencasts.size).toBe(0);
  });

  it('cleans up the persistent session when screen recording fails to start', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'Page.startScreenRecording') throw new Error('Screen recording unavailable');
      return {};
    });
    const { ctx } = createContext(fake.session);

    const started = await call<ScreencastStartPayload>(handleDevtoolsScreencastStart, ctx, {
      captureFormat: 'mp4',
    });

    expect(started.success).toBe(false);
    expect(started.code).toBe('RUNTIME');
    expect(fake.detach).toHaveBeenCalledTimes(1);
    expect(ctx.state.screencasts.size).toBe(0);

    const stopped = await call<ScreencastStopPayload>(handleDevtoolsScreencastStop, ctx, {
      recordingId: 'missing',
    });
    expect(stopped.success).toBe(false);
    expect(stopped.code).toBe('NOT_FOUND');
  });
});
