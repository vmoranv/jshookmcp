import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type {
  DevtoolsCdpSession,
  DevtoolsContext,
  DevtoolsPage,
} from '@server/domains/devtools/cdp';
import {
  handleDevtoolsAnimation,
  handleDevtoolsEmulationSensors,
  handleDevtoolsEventBreakpoints,
  handleDevtoolsMediaMonitor,
  handleDevtoolsOverlay,
} from '@server/domains/devtools/handlers/cdp-graphics';
import type { ToolResponse } from '@server/types';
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
    off: (event, listener) => {
      if (listeners.get(event) === listener) listeners.delete(event);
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

interface ContextHandle {
  readonly ctx: DevtoolsContext;
  readonly page: DevtoolsPage;
  readonly createCDPSession: ReturnType<typeof vi.fn>;
}

function createContext(session: DevtoolsCdpSession): ContextHandle {
  const createCDPSession = vi.fn(async () => session);
  const page: DevtoolsPage = {
    url: () => TEST_URLS.root,
    createCDPSession,
    evaluate: async () => undefined,
  };
  return {
    ctx: { deps: { getPage: async () => page }, state: createDevtoolsState() },
    page,
    createCDPSession,
  };
}

type Handler = (ctx: DevtoolsContext, args: Record<string, unknown>) => Promise<ToolResponse>;

interface BasePayload {
  success: boolean;
  code?: string;
  error?: string;
  action?: string;
}

async function call<T = BasePayload>(
  handler: Handler,
  ctx: DevtoolsContext,
  args: Record<string, unknown> = {},
): Promise<T> {
  return parseJson<T>(getResponseText(await handler(ctx, args)));
}

interface OverlayPayload extends BasePayload {
  backendNodeId?: number;
  enabled?: boolean;
  mode?: string;
  count?: number;
  show?: boolean;
}

interface AnimationPayload extends BasePayload {
  animationIds?: string[];
  applied?: number;
  paused?: boolean;
  playbackRate?: number;
  currentTime?: number;
  durationMs?: number;
  count?: number;
  animations?: Array<Record<string, unknown>>;
}

interface SensorPayload extends BasePayload {
  alpha?: number;
  beta?: number;
  gamma?: number;
  type?: string;
  reading?: Record<string, number>;
}

interface BreakpointPayload extends BasePayload {
  eventName?: string;
  breakpointId?: string;
  count?: number;
  breakpoints?: Array<{ breakpointId: string; eventName: string }>;
}

interface MediaPayload extends BasePayload {
  durationMs?: number;
  count?: number;
  events?: Array<{ event: string; params: unknown }>;
}

const HIGHLIGHT_CONFIG = {
  showInfo: true,
  contentColor: { r: 111, g: 168, b: 220, a: 0.66 },
  paddingColor: { r: 147, g: 196, b: 125, a: 0.55 },
  borderColor: { r: 255, g: 229, b: 153, a: 0.66 },
  marginColor: { r: 246, g: 178, b: 107, a: 0.66 },
};

const GRID_CONFIG = {
  showGridExtensionLines: true,
  showPositiveLineNumbers: true,
  showNegativeLineNumbers: true,
  showAreas: true,
};

const FLEX_CONFIG = { showInfo: true };

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('devtools_overlay', () => {
  it('enables and disables the overlay, reusing one persistent session', async () => {
    const fake = createFakeSession();
    const { ctx, createCDPSession } = createContext(fake.session);

    const enabled = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, { action: 'enable' });
    expect(enabled).toEqual({ success: true, action: 'enable' });
    await call<OverlayPayload>(handleDevtoolsOverlay, ctx, { action: 'disable' });

    expect(fake.send).toHaveBeenCalledWith('Overlay.enable');
    expect(fake.send).toHaveBeenCalledWith('Overlay.disable');
    expect(createCDPSession).toHaveBeenCalledTimes(1);
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it('highlights a uid and a numeric backend node id', async () => {
    const fake = createFakeSession();
    const { ctx, page } = createContext(fake.session);
    ctx.state.uidMaps.set(page, new Map([['card', 42]]));

    const highlighted = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'highlight',
      uid: 'card',
    });
    const direct = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'highlight',
      backendNodeId: 7,
    });
    const hidden = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, { action: 'hide' });

    expect(highlighted).toEqual({ success: true, action: 'highlight', backendNodeId: 42 });
    expect(direct).toEqual({ success: true, action: 'highlight', backendNodeId: 7 });
    expect(hidden).toEqual({ success: true, action: 'hide' });
    expect(fake.send).toHaveBeenCalledWith('Overlay.highlightNode', {
      backendNodeId: 42,
      highlightConfig: HIGHLIGHT_CONFIG,
    });
    expect(fake.send).toHaveBeenCalledWith('Overlay.highlightNode', {
      backendNodeId: 7,
      highlightConfig: HIGHLIGHT_CONFIG,
    });
    expect(fake.send).toHaveBeenCalledWith('Overlay.hideHighlight');
  });

  it('maps inspect mode enabled flags to the CDP mode enum', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const armed = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'inspect_mode',
      enabled: true,
      mode: 'searchForUAShadowDOM',
    });
    const off = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'inspect_mode',
      enabled: false,
    });

    expect(armed).toEqual({
      success: true,
      action: 'inspect_mode',
      enabled: true,
      mode: 'searchForUAShadowDOM',
    });
    expect(off).toEqual({
      success: true,
      action: 'inspect_mode',
      enabled: false,
      mode: 'none',
    });
    expect(fake.send).toHaveBeenCalledWith('Overlay.setInspectMode', {
      mode: 'searchForUAShadowDOM',
      highlightConfig: HIGHLIGHT_CONFIG,
    });
    expect(fake.send).toHaveBeenCalledWith('Overlay.setInspectMode', {
      mode: 'none',
      highlightConfig: HIGHLIGHT_CONFIG,
    });
  });

  it('builds grid and flex node configs from uid and nodeId arrays', async () => {
    const fake = createFakeSession();
    const { ctx, page } = createContext(fake.session);
    ctx.state.uidMaps.set(page, new Map([['card', 42]]));

    const grid = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'grid',
      uids: ['card'],
      nodeIds: [9],
    });
    const flex = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'flex',
      nodeIds: [10],
    });

    expect(grid).toEqual({ success: true, action: 'grid', count: 2 });
    expect(flex).toEqual({ success: true, action: 'flex', count: 1 });
    expect(fake.send).toHaveBeenCalledWith('Overlay.setShowGridOverlays', {
      gridNodeHighlightConfigs: [
        { backendNodeId: 42, gridHighlightConfig: GRID_CONFIG },
        { nodeId: 9, gridHighlightConfig: GRID_CONFIG },
      ],
    });
    expect(fake.send).toHaveBeenCalledWith('Overlay.setShowFlexOverlays', {
      flexNodeHighlightConfigs: [{ nodeId: 10, flexHighlightConfig: FLEX_CONFIG }],
    });
  });

  it('sends scroll-bottleneck rects and source-order visibility', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const rects = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'scroll_bottlenecks',
      rects: [{ x: 1, y: 2, width: 30, height: 40 }],
    });
    const order = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'source_order',
      enabled: false,
    });

    expect(rects).toEqual({ success: true, action: 'scroll_bottlenecks', count: 1 });
    expect(order).toEqual({ success: true, action: 'source_order', show: false });
    expect(fake.send).toHaveBeenCalledWith('Overlay.setShowScrollBottleneckRects', {
      rects: [{ x: 1, y: 2, width: 30, height: 40 }],
    });
    expect(fake.send).toHaveBeenCalledWith('Overlay.setShowSourceOrder', { show: false });
  });

  it('rejects invalid overlay arguments', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const missingAction = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {});
    const unknownAction = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'bogus',
    });
    const noTarget = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'highlight',
    });
    const noEnabled = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'inspect_mode',
    });
    const contradictory = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'inspect_mode',
      enabled: true,
      mode: 'none',
    });
    const noNodes = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, { action: 'grid' });
    const badRect = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'scroll_bottlenecks',
      rects: [{ x: 1, y: 2, width: 3 }],
    });

    for (const payload of [
      missingAction,
      unknownAction,
      noTarget,
      noEnabled,
      contradictory,
      noNodes,
      badRect,
    ]) {
      expect(payload.success).toBe(false);
      expect(payload.code).toBe('VALIDATION');
    }
    expect(fake.send).not.toHaveBeenCalled();
  });

  it('reports an unknown accessibility uid as NOT_FOUND', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const payload = await call<OverlayPayload>(handleDevtoolsOverlay, ctx, {
      action: 'highlight',
      uid: 'missing',
    });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
  });
});

describe('devtools_animation', () => {
  it('pauses, plays, replays and releases explicit animation ids', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const paused = await call<AnimationPayload>(handleDevtoolsAnimation, ctx, {
      action: 'pause',
      animationIds: ['a1', 'a2'],
    });
    const played = await call<AnimationPayload>(handleDevtoolsAnimation, ctx, {
      action: 'play',
      animationIds: ['a1'],
    });
    const replayed = await call<AnimationPayload>(handleDevtoolsAnimation, ctx, {
      action: 'replay',
      animationIds: ['a1'],
    });
    const released = await call<AnimationPayload>(handleDevtoolsAnimation, ctx, {
      action: 'release',
      animationIds: ['a1'],
    });

    expect(paused).toEqual({
      success: true,
      action: 'pause',
      animationIds: ['a1', 'a2'],
      applied: 2,
      paused: true,
    });
    expect(played.paused).toBe(false);
    expect(replayed).toEqual({
      success: true,
      action: 'replay',
      animationIds: ['a1'],
      applied: 1,
    });
    expect(released).toEqual({
      success: true,
      action: 'release',
      animationIds: ['a1'],
      applied: 1,
    });
    expect(fake.send).toHaveBeenCalledWith('Animation.enable');
    expect(fake.send).toHaveBeenCalledWith('Animation.setPaused', {
      animations: ['a1', 'a2'],
      paused: true,
    });
    expect(fake.send).toHaveBeenCalledWith('Animation.setPaused', {
      animations: ['a1'],
      paused: false,
    });
    expect(fake.send).toHaveBeenCalledWith('Animation.replayAnimations', {
      animations: ['a1'],
    });
    expect(fake.send).toHaveBeenCalledWith('Animation.releaseAnimations', {
      animations: ['a1'],
    });
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it('seeks animations and sets the global playback rate', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const seek = await call<AnimationPayload>(handleDevtoolsAnimation, ctx, {
      action: 'seek',
      animationIds: ['a1'],
      currentTime: 2.5,
    });
    const rate = await call<AnimationPayload>(handleDevtoolsAnimation, ctx, {
      action: 'set_playback_rate',
      playbackRate: 0.5,
    });

    expect(seek).toEqual({
      success: true,
      action: 'seek',
      animationIds: ['a1'],
      applied: 1,
      currentTime: 2.5,
    });
    expect(rate).toEqual({ success: true, action: 'set_playback_rate', playbackRate: 0.5 });
    expect(fake.send).toHaveBeenCalledWith('Animation.seekAnimations', {
      animations: ['a1'],
      currentTime: 2.5,
    });
    expect(fake.send).toHaveBeenCalledWith('Animation.setPlaybackRate', { playbackRate: 0.5 });
  });

  it('lists animations observed during the collection window with current time', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'Animation.getCurrentTime') return { currentTime: 1.25 };
      return {};
    });
    const { ctx } = createContext(fake.session);

    const pending = call<AnimationPayload>(handleDevtoolsAnimation, ctx, {
      action: 'list',
      durationMs: 50,
    });
    await vi.advanceTimersByTimeAsync(0);
    fake.emit('Animation.animationStarted', {
      animation: { id: 'anim-1', name: 'fade', type: 'CSSTransition' },
    });
    fake.emit('Animation.animationStarted', {
      animation: { id: 'anim-1', name: 'fade', type: 'CSSTransition' },
    });
    await vi.advanceTimersByTimeAsync(50);
    const payload = await pending;

    expect(payload).toEqual({
      success: true,
      action: 'list',
      durationMs: 50,
      count: 1,
      animations: [{ id: 'anim-1', name: 'fade', type: 'CSSTransition', currentTime: 1.25 }],
    });
    expect(fake.send).toHaveBeenCalledWith('Animation.enable');
    expect(fake.send).toHaveBeenCalledWith('Animation.getCurrentTime', { id: 'anim-1' });
  });

  it('collects running animations when ids are omitted', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const pending = call<AnimationPayload>(handleDevtoolsAnimation, ctx, {
      action: 'pause',
      durationMs: 50,
    });
    await vi.advanceTimersByTimeAsync(0);
    fake.emit('Animation.animationStarted', { animation: { id: 'auto-1' } });
    await vi.advanceTimersByTimeAsync(50);
    const payload = await pending;

    expect(payload).toEqual({
      success: true,
      action: 'pause',
      animationIds: ['auto-1'],
      applied: 1,
      paused: true,
    });
    expect(fake.send).toHaveBeenCalledWith('Animation.setPaused', {
      animations: ['auto-1'],
      paused: true,
    });
  });

  it('rejects invalid animation arguments', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const missingAction = await call<AnimationPayload>(handleDevtoolsAnimation, ctx, {});
    const noSeekTime = await call<AnimationPayload>(handleDevtoolsAnimation, ctx, {
      action: 'seek',
      animationIds: ['a1'],
    });
    const noRate = await call<AnimationPayload>(handleDevtoolsAnimation, ctx, {
      action: 'set_playback_rate',
    });
    const negativeRate = await call<AnimationPayload>(handleDevtoolsAnimation, ctx, {
      action: 'set_playback_rate',
      playbackRate: -1,
    });
    const emptyIds = await call<AnimationPayload>(handleDevtoolsAnimation, ctx, {
      action: 'pause',
      animationIds: [],
    });
    const shortWindow = await call<AnimationPayload>(handleDevtoolsAnimation, ctx, {
      action: 'list',
      durationMs: 10,
    });

    for (const payload of [
      missingAction,
      noSeekTime,
      noRate,
      negativeRate,
      emptyIds,
      shortWindow,
    ]) {
      expect(payload.success).toBe(false);
      expect(payload.code).toBe('VALIDATION');
    }
  });
});

describe('devtools_emulation_sensors', () => {
  it('sets and clears the device orientation on one persistent session', async () => {
    const fake = createFakeSession();
    const { ctx, createCDPSession } = createContext(fake.session);

    const set = await call<SensorPayload>(handleDevtoolsEmulationSensors, ctx, {
      action: 'orientation',
      alpha: 10,
      beta: 20,
      gamma: 30,
    });
    const cleared = await call<SensorPayload>(handleDevtoolsEmulationSensors, ctx, {
      action: 'clear_orientation',
    });

    expect(set).toEqual({ success: true, action: 'orientation', alpha: 10, beta: 20, gamma: 30 });
    expect(cleared).toEqual({ success: true, action: 'clear_orientation' });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setDeviceOrientationOverride', {
      alpha: 10,
      beta: 20,
      gamma: 30,
    });
    expect(fake.send).toHaveBeenCalledWith('Emulation.clearDeviceOrientationOverride');
    expect(createCDPSession).toHaveBeenCalledTimes(1);
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it('enables a typed sensor reading and clears it', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const motion = await call<SensorPayload>(handleDevtoolsEmulationSensors, ctx, {
      action: 'sensor',
      type: 'gyroscope',
      x: 1,
      y: 2,
      z: 3,
    });
    const light = await call<SensorPayload>(handleDevtoolsEmulationSensors, ctx, {
      action: 'sensor',
      type: 'ambient-light-sensor',
      value: 120,
    });
    const cleared = await call<SensorPayload>(handleDevtoolsEmulationSensors, ctx, {
      action: 'clear_sensor',
      type: 'gyroscope',
    });

    expect(motion).toEqual({
      success: true,
      action: 'sensor',
      type: 'gyroscope',
      reading: { x: 1, y: 2, z: 3 },
    });
    expect(light).toEqual({
      success: true,
      action: 'sensor',
      type: 'ambient-light-sensor',
      reading: { single: 120 },
    });
    expect(cleared).toEqual({ success: true, action: 'clear_sensor', type: 'gyroscope' });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setSensorOverrideEnabled', {
      enabled: true,
      type: 'gyroscope',
      metadata: { data: { x: 1, y: 2, z: 3 } },
    });
    expect(fake.send).toHaveBeenCalledWith('Emulation.setSensorOverrideEnabled', {
      enabled: true,
      type: 'ambient-light-sensor',
      metadata: { data: { single: 120 } },
    });
    expect(fake.send).toHaveBeenCalledWith('Emulation.clearSensorOverride', {
      type: 'gyroscope',
    });
  });

  it('rejects invalid sensor arguments', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const missingAction = await call<SensorPayload>(handleDevtoolsEmulationSensors, ctx, {});
    const missingAxis = await call<SensorPayload>(handleDevtoolsEmulationSensors, ctx, {
      action: 'orientation',
      alpha: 1,
      beta: 2,
    });
    const noType = await call<SensorPayload>(handleDevtoolsEmulationSensors, ctx, {
      action: 'sensor',
      x: 1,
    });
    const noReading = await call<SensorPayload>(handleDevtoolsEmulationSensors, ctx, {
      action: 'sensor',
      type: 'accelerometer',
    });
    const badType = await call<SensorPayload>(handleDevtoolsEmulationSensors, ctx, {
      action: 'clear_sensor',
      type: 'compass',
    });

    for (const payload of [missingAction, missingAxis, noType, noReading, badType]) {
      expect(payload.success).toBe(false);
      expect(payload.code).toBe('VALIDATION');
    }
    expect(fake.send).not.toHaveBeenCalled();
  });
});

describe('devtools_event_breakpoints', () => {
  it('sets, lists and removes instrumentation breakpoints on one session', async () => {
    let installed = 0;
    const fake = createFakeSession(async (method) => {
      if (method === 'EventBreakpoints.setInstrumentationBreakpoint') {
        installed += 1;
        return { breakpointId: `bp-${installed}` };
      }
      return {};
    });
    const { ctx, createCDPSession } = createContext(fake.session);

    const set = await call<BreakpointPayload>(handleDevtoolsEventBreakpoints, ctx, {
      action: 'set',
      eventName: 'beforeScriptExecution',
    });
    const listed = await call<BreakpointPayload>(handleDevtoolsEventBreakpoints, ctx, {
      action: 'list',
    });
    const removed = await call<BreakpointPayload>(handleDevtoolsEventBreakpoints, ctx, {
      action: 'remove',
      breakpointId: 'bp-1',
    });
    const empty = await call<BreakpointPayload>(handleDevtoolsEventBreakpoints, ctx, {
      action: 'list',
    });

    expect(set).toEqual({
      success: true,
      action: 'set',
      eventName: 'beforeScriptExecution',
      breakpointId: 'bp-1',
    });
    expect(listed).toEqual({
      success: true,
      action: 'list',
      count: 1,
      breakpoints: [{ breakpointId: 'bp-1', eventName: 'beforeScriptExecution' }],
    });
    expect(removed).toEqual({
      success: true,
      action: 'remove',
      eventName: 'beforeScriptExecution',
      breakpointId: 'bp-1',
    });
    expect(empty).toEqual({ success: true, action: 'list', count: 0, breakpoints: [] });
    expect(fake.send).toHaveBeenCalledWith('EventBreakpoints.setInstrumentationBreakpoint', {
      eventName: 'beforeScriptExecution',
    });
    expect(fake.send).toHaveBeenCalledWith('EventBreakpoints.removeInstrumentationBreakpoint', {
      eventName: 'beforeScriptExecution',
    });
    expect(createCDPSession).toHaveBeenCalledTimes(1);
    expect(fake.detach).not.toHaveBeenCalled();
  });

  it('removes a breakpoint by event name', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'EventBreakpoints.setInstrumentationBreakpoint') {
        return { breakpointId: 'bp-9' };
      }
      return {};
    });
    const { ctx } = createContext(fake.session);

    await call<BreakpointPayload>(handleDevtoolsEventBreakpoints, ctx, {
      action: 'set',
      eventName: 'beforeScriptWithSourceMapExecution',
    });
    const removed = await call<BreakpointPayload>(handleDevtoolsEventBreakpoints, ctx, {
      action: 'remove',
      eventName: 'beforeScriptWithSourceMapExecution',
    });

    expect(removed).toEqual({
      success: true,
      action: 'remove',
      eventName: 'beforeScriptWithSourceMapExecution',
      breakpointId: 'bp-9',
    });
    expect(fake.send).toHaveBeenCalledWith('EventBreakpoints.removeInstrumentationBreakpoint', {
      eventName: 'beforeScriptWithSourceMapExecution',
    });
  });

  it('rejects invalid event-breakpoint arguments', async () => {
    const fake = createFakeSession(async (method) => {
      if (method === 'EventBreakpoints.setInstrumentationBreakpoint') {
        return { breakpointId: 'bp-1' };
      }
      return {};
    });
    const { ctx } = createContext(fake.session);

    const missingAction = await call<BreakpointPayload>(handleDevtoolsEventBreakpoints, ctx, {});
    const noEvent = await call<BreakpointPayload>(handleDevtoolsEventBreakpoints, ctx, {
      action: 'set',
    });
    const badEvent = await call<BreakpointPayload>(handleDevtoolsEventBreakpoints, ctx, {
      action: 'set',
      eventName: 'onClick',
    });
    const noTarget = await call<BreakpointPayload>(handleDevtoolsEventBreakpoints, ctx, {
      action: 'remove',
    });
    const unknownId = await call<BreakpointPayload>(handleDevtoolsEventBreakpoints, ctx, {
      action: 'remove',
      breakpointId: 'missing',
    });

    await call<BreakpointPayload>(handleDevtoolsEventBreakpoints, ctx, {
      action: 'set',
      eventName: 'beforeScriptExecution',
    });
    const mismatch = await call<BreakpointPayload>(handleDevtoolsEventBreakpoints, ctx, {
      action: 'remove',
      breakpointId: 'bp-1',
      eventName: 'beforeScriptWithSourceMapExecution',
    });

    for (const payload of [missingAction, noEvent, badEvent, noTarget]) {
      expect(payload.success).toBe(false);
      expect(payload.code).toBe('VALIDATION');
    }
    expect(unknownId.success).toBe(false);
    expect(unknownId.code).toBe('NOT_FOUND');
    expect(mismatch.success).toBe(false);
    expect(mismatch.code).toBe('VALIDATION');
  });
});

describe('devtools_media_monitor', () => {
  it('collects media events between Media.enable and Media.disable', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const pending = call<MediaPayload>(handleDevtoolsMediaMonitor, ctx, { durationMs: 50 });
    await vi.advanceTimersByTimeAsync(0);
    fake.emit('Media.playersCreated', { players: [{ playerId: 'p1' }] });
    fake.emit('Media.playerErrorsRaised', {
      playerId: 'p1',
      errors: [{ errorCode: 'MEDIA_ERR_SRC_NOT_SUPPORTED' }],
    });
    await vi.advanceTimersByTimeAsync(50);
    const payload = await pending;

    expect(payload).toEqual({
      success: true,
      durationMs: 50,
      count: 2,
      events: [
        { event: 'Media.playersCreated', params: { players: [{ playerId: 'p1' }] } },
        {
          event: 'Media.playerErrorsRaised',
          params: {
            playerId: 'p1',
            errors: [{ errorCode: 'MEDIA_ERR_SRC_NOT_SUPPORTED' }],
          },
        },
      ],
    });
    expect(fake.send).toHaveBeenCalledWith('Media.enable');
    expect(fake.send).toHaveBeenCalledWith('Media.disable');
    expect(fake.detach).toHaveBeenCalledTimes(1);
  });

  it('rejects out-of-range durations', async () => {
    const fake = createFakeSession();
    const { ctx } = createContext(fake.session);

    const tooShort = await call<MediaPayload>(handleDevtoolsMediaMonitor, ctx, { durationMs: 10 });
    const tooLong = await call<MediaPayload>(handleDevtoolsMediaMonitor, ctx, {
      durationMs: 4000,
    });
    const wrongType = await call<MediaPayload>(handleDevtoolsMediaMonitor, ctx, {
      durationMs: '300',
    });

    for (const payload of [tooShort, tooLong, wrongType]) {
      expect(payload.success).toBe(false);
      expect(payload.code).toBe('VALIDATION');
    }
    expect(fake.send).not.toHaveBeenCalled();
  });
});
