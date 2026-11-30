/**
 * CDP graphics and debug surfaces that the emulation matrix does not cover:
 * Overlay, Animation, Emulation sensors, EventBreakpoints and Media.
 *
 * Overlay, animation, sensor and event-breakpoint state is session-scoped.
 * Those handlers therefore run on a persistent feature session; only the
 * media monitor, which enables and disables the domain within one call, uses
 * an ephemeral session.
 */

import { ToolError } from '@errors/ToolError';
import { argEnum, argString } from '@server/domains/shared/parse-args';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import type { ToolArgs, ToolResponse } from '@server/types';
import type { DevtoolsCdpSession, DevtoolsContext, DevtoolsPage } from '../cdp';
import {
  asRecord,
  cdpError,
  readNumber,
  readString,
  withFeatureSession,
  withSession,
} from '../cdp';

const OVERLAY_ACTIONS = new Set([
  'enable',
  'disable',
  'highlight',
  'hide',
  'inspect_mode',
  'grid',
  'flex',
  'scroll_bottlenecks',
  'source_order',
] as const);
type OverlayAction = typeof OVERLAY_ACTIONS extends Set<infer T> ? T : never;

const INSPECT_MODES = new Set(['searchForNode', 'searchForUAShadowDOM', 'none'] as const);

const ANIMATION_ACTIONS = new Set([
  'seek',
  'pause',
  'play',
  'replay',
  'set_playback_rate',
  'release',
  'list',
] as const);
type AnimationAction = typeof ANIMATION_ACTIONS extends Set<infer T> ? T : never;

const SENSOR_ACTIONS = new Set([
  'orientation',
  'clear_orientation',
  'sensor',
  'clear_sensor',
] as const);
type SensorAction = typeof SENSOR_ACTIONS extends Set<infer T> ? T : never;

const SENSOR_TYPES = new Set([
  'absolute-orientation',
  'accelerometer',
  'linear-acceleration',
  'gyroscope',
  'magnetometer',
  'ambient-light-sensor',
  'proximity',
] as const);

const EVENT_BREAKPOINT_ACTIONS = new Set(['set', 'remove', 'list'] as const);
type EventBreakpointAction = typeof EVENT_BREAKPOINT_ACTIONS extends Set<infer T> ? T : never;

const INSTRUMENTATION_EVENTS = new Set([
  'beforeScriptExecution',
  'beforeScriptWithSourceMapExecution',
] as const);

const HIGHLIGHT_CONFIG = {
  showInfo: true,
  contentColor: { r: 111, g: 168, b: 220, a: 0.66 },
  paddingColor: { r: 147, g: 196, b: 125, a: 0.55 },
  borderColor: { r: 255, g: 229, b: 153, a: 0.66 },
  marginColor: { r: 246, g: 178, b: 107, a: 0.66 },
} as const;

const GRID_HIGHLIGHT_CONFIG = {
  showGridExtensionLines: true,
  showPositiveLineNumbers: true,
  showNegativeLineNumbers: true,
  showAreas: true,
} as const;

const FLEX_HIGHLIGHT_CONFIG = { showInfo: true } as const;

const ANIMATION_EVENT = 'Animation.animationStarted';

const MEDIA_EVENTS = [
  'Media.playerPropertiesChanged',
  'Media.playerEventsAdded',
  'Media.playerMessagesLogged',
  'Media.playerErrorsRaised',
  'Media.playersCreated',
] as const;

type MediaEvent = (typeof MEDIA_EVENTS)[number];

interface EventBreakpointRegistry {
  readonly byBreakpointId: Map<string, string>;
  readonly byEventName: Map<string, string>;
}

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Breakpoint ids belong to the CDP session, so tracking follows its lifetime. */
const eventBreakpointRegistries = new WeakMap<DevtoolsCdpSession, EventBreakpointRegistry>();

async function sendCdp(
  session: DevtoolsCdpSession,
  method: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  try {
    return params === undefined ? await session.send(method) : await session.send(method, params);
  } catch (error) {
    throw cdpError(method, error);
  }
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function optionalText(args: ToolArgs, key: string): string | undefined {
  const value = argString(args, key);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Read a finite numeric argument; present-but-invalid values are rejected. */
function numberArg(args: ToolArgs, key: string): number | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new ToolError('VALIDATION', `${key} must be a finite number.`);
  }
  return raw;
}

function requiredNumber(args: ToolArgs, key: string): number {
  const value = numberArg(args, key);
  if (value === undefined) {
    throw new ToolError('VALIDATION', `${key} is required.`);
  }
  return value;
}

function integerArg(args: ToolArgs, key: string): number | undefined {
  const value = numberArg(args, key);
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1) {
    throw new ToolError('VALIDATION', `${key} must be a positive integer.`);
  }
  return value;
}

function stringListArg(args: ToolArgs, key: string): string[] | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new ToolError('VALIDATION', `${key} must be an array of strings.`);
  }
  return raw.map((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new ToolError('VALIDATION', `${key} entries must be non-empty strings.`);
    }
    return entry.trim();
  });
}

function integerListArg(args: ToolArgs, key: string): number[] | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new ToolError('VALIDATION', `${key} must be an array of positive integers.`);
  }
  return raw.map((entry) => {
    if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 1) {
      throw new ToolError('VALIDATION', `${key} entries must be positive integers.`);
    }
    return entry;
  });
}

function rectListArg(args: ToolArgs): Rect[] {
  const raw = args['rects'];
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ToolError('VALIDATION', 'rects must be an array of rectangle objects.');
  }
  return raw.map((entry, index) => {
    const record = asRecord(entry);
    const read = (key: keyof Rect): number => {
      const value = readNumber(record, key);
      if (value === undefined) {
        throw new ToolError('VALIDATION', `rects[${index}].${key} must be a finite number.`);
      }
      return value;
    };
    return { x: read('x'), y: read('y'), width: read('width'), height: read('height') };
  });
}

function requiredAction<T extends string>(args: ToolArgs, allowed: ReadonlySet<T>): T {
  const action = argEnum(args, 'action', allowed);
  if (action === undefined) {
    throw new ToolError(
      'VALIDATION',
      `action is required. Expected one of: ${[...allowed].join(', ')}`,
    );
  }
  return action;
}

function uidBackendNodeId(ctx: DevtoolsContext, page: DevtoolsPage, uid: string): number {
  const backendNodeId = ctx.state.uidMaps.get(page)?.get(uid);
  if (backendNodeId === undefined) {
    throw new ToolError('NOT_FOUND', `Accessibility uid "${uid}" is not known on this page.`, {
      details: { uid },
    });
  }
  return backendNodeId;
}

function resolveHighlightNode(ctx: DevtoolsContext, page: DevtoolsPage, args: ToolArgs): number {
  const uid = optionalText(args, 'uid');
  if (uid !== undefined) return uidBackendNodeId(ctx, page, uid);
  const backendNodeId = integerArg(args, 'backendNodeId');
  if (backendNodeId === undefined) {
    throw new ToolError('VALIDATION', 'highlight requires "uid" or "backendNodeId".');
  }
  return backendNodeId;
}

/** Turn uid/nodeId arrays into one CDP node config list. */
function overlayNodeConfigs(
  ctx: DevtoolsContext,
  page: DevtoolsPage,
  args: ToolArgs,
  configKey: 'gridHighlightConfig' | 'flexHighlightConfig',
  config: Record<string, unknown>,
): Record<string, unknown>[] {
  const uids = stringListArg(args, 'uids');
  const nodeIds = integerListArg(args, 'nodeIds');
  if (uids === undefined && nodeIds === undefined) {
    throw new ToolError('VALIDATION', 'grid and flex overlays require "uids" or "nodeIds".');
  }
  const configs: Record<string, unknown>[] = [];
  for (const uid of uids ?? []) {
    configs.push({
      backendNodeId: uidBackendNodeId(ctx, page, uid),
      [configKey]: config,
    });
  }
  for (const nodeId of nodeIds ?? []) {
    configs.push({ nodeId, [configKey]: config });
  }
  return configs;
}

async function enableOverlay(session: DevtoolsCdpSession): Promise<void> {
  // Overlay commands require the DOM agent on the same session.
  await sendCdp(session, 'DOM.enable');
  await sendCdp(session, 'Overlay.enable');
}

async function overlayHighlight(
  ctx: DevtoolsContext,
  session: DevtoolsCdpSession,
  page: DevtoolsPage,
  args: ToolArgs,
): Promise<Record<string, unknown>> {
  const backendNodeId = resolveHighlightNode(ctx, page, args);
  await enableOverlay(session);
  await sendCdp(session, 'Overlay.highlightNode', {
    backendNodeId,
    highlightConfig: HIGHLIGHT_CONFIG,
  });
  return { action: 'highlight', backendNodeId };
}

async function overlayInspectMode(
  session: DevtoolsCdpSession,
  args: ToolArgs,
): Promise<Record<string, unknown>> {
  const rawEnabled = args['enabled'];
  if (typeof rawEnabled !== 'boolean') {
    throw new ToolError('VALIDATION', 'inspect_mode requires a boolean "enabled".');
  }
  const requested = argEnum(args, 'mode', INSPECT_MODES, 'searchForNode');
  if (rawEnabled && requested === 'none') {
    throw new ToolError(
      'VALIDATION',
      'mode "none" disables inspection; set enabled to false instead.',
    );
  }
  const mode = rawEnabled ? requested : 'none';
  await enableOverlay(session);
  await sendCdp(session, 'Overlay.setInspectMode', {
    mode,
    highlightConfig: HIGHLIGHT_CONFIG,
  });
  return { action: 'inspect_mode', enabled: rawEnabled, mode };
}

async function runOverlayAction(
  ctx: DevtoolsContext,
  session: DevtoolsCdpSession,
  page: DevtoolsPage,
  action: OverlayAction,
  args: ToolArgs,
): Promise<Record<string, unknown>> {
  switch (action) {
    case 'enable':
      await sendCdp(session, 'Overlay.enable');
      return { action };
    case 'disable':
      await sendCdp(session, 'Overlay.disable');
      return { action };
    case 'highlight':
      return overlayHighlight(ctx, session, page, args);
    case 'hide':
      await sendCdp(session, 'Overlay.hideHighlight');
      return { action };
    case 'inspect_mode':
      return overlayInspectMode(session, args);
    case 'grid': {
      const configs = overlayNodeConfigs(
        ctx,
        page,
        args,
        'gridHighlightConfig',
        GRID_HIGHLIGHT_CONFIG,
      );
      await enableOverlay(session);
      await sendCdp(session, 'Overlay.setShowGridOverlays', {
        gridNodeHighlightConfigs: configs,
      });
      return { action, count: configs.length };
    }
    case 'flex': {
      const configs = overlayNodeConfigs(
        ctx,
        page,
        args,
        'flexHighlightConfig',
        FLEX_HIGHLIGHT_CONFIG,
      );
      await enableOverlay(session);
      await sendCdp(session, 'Overlay.setShowFlexOverlays', {
        flexNodeHighlightConfigs: configs,
      });
      return { action, count: configs.length };
    }
    case 'scroll_bottlenecks': {
      const rects = rectListArg(args);
      await enableOverlay(session);
      await sendCdp(session, 'Overlay.setShowScrollBottleneckRects', { rects });
      return { action, count: rects.length };
    }
    case 'source_order': {
      const show = typeof args['enabled'] === 'boolean' ? args['enabled'] : true;
      await enableOverlay(session);
      await sendCdp(session, 'Overlay.setShowSourceOrder', { show });
      return { action, show };
    }
  }
}

export async function handleDevtoolsOverlay(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = requiredAction(args, OVERLAY_ACTIONS);
    return withFeatureSession(ctx, 'overlay', (session, page) =>
      runOverlayAction(ctx, session, page, action, args),
    );
  });
}

function animationWindow(args: ToolArgs): number {
  const durationMs = numberArg(args, 'durationMs') ?? 100;
  if (!Number.isInteger(durationMs) || durationMs < 50 || durationMs > 200) {
    throw new ToolError(
      'VALIDATION',
      'durationMs must be an integer between 50 and 200 milliseconds.',
    );
  }
  return durationMs;
}

/** Listen for animationStarted for a bounded window; never waits indefinitely. */
async function collectAnimations(
  session: DevtoolsCdpSession,
  durationMs: number,
): Promise<Record<string, unknown>[]> {
  const byId = new Map<string, Record<string, unknown>>();
  const listener = (payload: unknown): void => {
    const animation = asRecord(asRecord(payload).animation);
    const id = readString(animation, 'id');
    if (id !== undefined && id !== '') byId.set(id, animation);
  };
  session.on(ANIMATION_EVENT, listener);
  try {
    await delay(durationMs);
  } finally {
    session.off?.(ANIMATION_EVENT, listener);
  }
  return [...byId.values()];
}

async function resolveAnimationIds(session: DevtoolsCdpSession, args: ToolArgs): Promise<string[]> {
  const explicit = stringListArg(args, 'animationIds');
  if (explicit !== undefined) {
    if (explicit.length === 0) {
      throw new ToolError('VALIDATION', 'animationIds must not be empty.');
    }
    return explicit;
  }

  const observed = await collectAnimations(session, animationWindow(args));
  const ids = observed
    .map((animation) => readString(animation, 'id'))
    .filter((id): id is string => id !== undefined && id !== '');
  if (ids.length === 0) {
    throw new ToolError(
      'NOT_FOUND',
      'No running animations were observed in the collection window.',
    );
  }
  return ids;
}

async function describeAnimation(
  session: DevtoolsCdpSession,
  animation: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = readString(animation, 'id');
  if (id === undefined || id === '') return animation;
  const currentTime = await sendCdp(session, 'Animation.getCurrentTime', { id })
    .then((result) => readNumber(result, 'currentTime'))
    .catch(() => undefined);
  return currentTime === undefined ? animation : { ...animation, currentTime };
}

async function listAnimations(
  session: DevtoolsCdpSession,
  args: ToolArgs,
): Promise<Record<string, unknown>> {
  const durationMs = animationWindow(args);
  const observed = await collectAnimations(session, durationMs);
  const animations: Record<string, unknown>[] = [];
  for (const animation of observed) {
    animations.push(await describeAnimation(session, animation));
  }
  return { action: 'list', durationMs, count: animations.length, animations };
}

async function runAnimationAction(
  session: DevtoolsCdpSession,
  action: AnimationAction,
  args: ToolArgs,
): Promise<Record<string, unknown>> {
  if (action === 'set_playback_rate') {
    const playbackRate = requiredNumber(args, 'playbackRate');
    if (playbackRate < 0) {
      throw new ToolError('VALIDATION', 'playbackRate must be zero or greater.');
    }
    await sendCdp(session, 'Animation.setPlaybackRate', { playbackRate });
    return { action, playbackRate };
  }

  if (action === 'list') return listAnimations(session, args);

  if (action === 'seek') {
    const currentTime = requiredNumber(args, 'currentTime');
    if (currentTime < 0) {
      throw new ToolError('VALIDATION', 'currentTime must be zero or greater.');
    }
    const animationIds = await resolveAnimationIds(session, args);
    await sendCdp(session, 'Animation.seekAnimations', {
      animations: animationIds,
      currentTime,
    });
    return { action, animationIds, applied: animationIds.length, currentTime };
  }

  const animationIds = await resolveAnimationIds(session, args);
  switch (action) {
    case 'pause':
      await sendCdp(session, 'Animation.setPaused', { animations: animationIds, paused: true });
      return { action, animationIds, applied: animationIds.length, paused: true };
    case 'play':
      await sendCdp(session, 'Animation.setPaused', { animations: animationIds, paused: false });
      return { action, animationIds, applied: animationIds.length, paused: false };
    case 'replay':
      await sendCdp(session, 'Animation.replayAnimations', { animations: animationIds });
      return { action, animationIds, applied: animationIds.length };
    case 'release':
      await sendCdp(session, 'Animation.releaseAnimations', { animations: animationIds });
      return { action, animationIds, applied: animationIds.length };
  }
}

export async function handleDevtoolsAnimation(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = requiredAction(args, ANIMATION_ACTIONS);
    return withFeatureSession(ctx, 'animation', async (session) => {
      await sendCdp(session, 'Animation.enable');
      return runAnimationAction(session, action, args);
    });
  });
}

function sensorType(args: ToolArgs): string {
  const type = argEnum(args, 'type', SENSOR_TYPES);
  if (type === undefined) {
    throw new ToolError(
      'VALIDATION',
      `type is required for sensor operations. Expected one of: ${[...SENSOR_TYPES].join(', ')}`,
    );
  }
  return type;
}

function sensorReading(args: ToolArgs): Record<string, number> {
  const reading: Record<string, number> = {};
  const single = numberArg(args, 'value');
  if (single !== undefined) reading.single = single;
  for (const axis of ['x', 'y', 'z'] as const) {
    const value = numberArg(args, axis);
    if (value !== undefined) reading[axis] = value;
  }
  if (Object.keys(reading).length === 0) {
    throw new ToolError(
      'VALIDATION',
      'sensor requires "value" or at least one of "x", "y" and "z".',
    );
  }
  return reading;
}

async function runSensorAction(
  session: DevtoolsCdpSession,
  action: SensorAction,
  args: ToolArgs,
): Promise<Record<string, unknown>> {
  switch (action) {
    case 'orientation': {
      const alpha = requiredNumber(args, 'alpha');
      const beta = requiredNumber(args, 'beta');
      const gamma = requiredNumber(args, 'gamma');
      await sendCdp(session, 'Emulation.setDeviceOrientationOverride', {
        alpha,
        beta,
        gamma,
      });
      return { action, alpha, beta, gamma };
    }
    case 'clear_orientation':
      await sendCdp(session, 'Emulation.clearDeviceOrientationOverride');
      return { action };
    case 'sensor': {
      const type = sensorType(args);
      const reading = sensorReading(args);
      await sendCdp(session, 'Emulation.setSensorOverrideEnabled', {
        enabled: true,
        type,
        metadata: { data: reading },
      });
      return { action, type, reading };
    }
    case 'clear_sensor': {
      const type = sensorType(args);
      await sendCdp(session, 'Emulation.clearSensorOverride', { type });
      return { action, type };
    }
  }
}

export async function handleDevtoolsEmulationSensors(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = requiredAction(args, SENSOR_ACTIONS);
    return withFeatureSession(ctx, 'emulation', (session) =>
      runSensorAction(session, action, args),
    );
  });
}

function eventBreakpointRegistry(session: DevtoolsCdpSession): EventBreakpointRegistry {
  let registry = eventBreakpointRegistries.get(session);
  if (registry === undefined) {
    registry = { byBreakpointId: new Map(), byEventName: new Map() };
    eventBreakpointRegistries.set(session, registry);
  }
  return registry;
}

function requiredEventName(args: ToolArgs): string {
  const eventName = argEnum(args, 'eventName', INSTRUMENTATION_EVENTS);
  if (eventName === undefined) {
    throw new ToolError(
      'VALIDATION',
      `eventName is required. Expected one of: ${[...INSTRUMENTATION_EVENTS].join(', ')}`,
    );
  }
  return eventName;
}

async function removeEventBreakpoint(
  session: DevtoolsCdpSession,
  args: ToolArgs,
): Promise<Record<string, unknown>> {
  const requestedId = optionalText(args, 'breakpointId');
  const requestedEvent = argEnum(args, 'eventName', INSTRUMENTATION_EVENTS);
  const registry = eventBreakpointRegistry(session);

  let eventName: string;
  let breakpointId: string | undefined;
  if (requestedId !== undefined) {
    const mapped = registry.byBreakpointId.get(requestedId);
    if (mapped === undefined) {
      throw new ToolError('NOT_FOUND', `Unknown breakpointId "${requestedId}".`, {
        details: { breakpointId: requestedId },
      });
    }
    if (requestedEvent !== undefined && requestedEvent !== mapped) {
      throw new ToolError(
        'VALIDATION',
        'breakpointId and eventName refer to different instrumentation breakpoints.',
      );
    }
    eventName = mapped;
    breakpointId = requestedId;
  } else if (requestedEvent !== undefined) {
    eventName = requestedEvent;
    breakpointId = registry.byEventName.get(eventName);
  } else {
    throw new ToolError('VALIDATION', 'remove requires "eventName" or "breakpointId".');
  }

  await sendCdp(session, 'EventBreakpoints.removeInstrumentationBreakpoint', { eventName });
  registry.byEventName.delete(eventName);
  if (breakpointId !== undefined) registry.byBreakpointId.delete(breakpointId);
  return { action: 'remove', eventName, ...(breakpointId === undefined ? {} : { breakpointId }) };
}

async function runEventBreakpointAction(
  session: DevtoolsCdpSession,
  action: EventBreakpointAction,
  args: ToolArgs,
): Promise<Record<string, unknown>> {
  switch (action) {
    case 'set': {
      const eventName = requiredEventName(args);
      const result = asRecord(
        await sendCdp(session, 'EventBreakpoints.setInstrumentationBreakpoint', { eventName }),
      );
      const breakpointId = readString(result, 'breakpointId');
      if (breakpointId === undefined || breakpointId === '') {
        throw new ToolError('RUNTIME', 'CDP did not return an instrumentation breakpoint id.');
      }
      const registry = eventBreakpointRegistry(session);
      const previous = registry.byEventName.get(eventName);
      if (previous !== undefined) registry.byBreakpointId.delete(previous);
      registry.byEventName.set(eventName, breakpointId);
      registry.byBreakpointId.set(breakpointId, eventName);
      return { action, eventName, breakpointId };
    }
    case 'remove':
      return removeEventBreakpoint(session, args);
    case 'list': {
      const registry = eventBreakpointRegistry(session);
      const breakpoints = [...registry.byBreakpointId].map(([breakpointId, eventName]) => ({
        breakpointId,
        eventName,
      }));
      return { action, count: breakpoints.length, breakpoints };
    }
  }
}

export async function handleDevtoolsEventBreakpoints(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = requiredAction(args, EVENT_BREAKPOINT_ACTIONS);
    return withFeatureSession(ctx, 'event-breakpoints', (session) =>
      runEventBreakpointAction(session, action, args),
    );
  });
}

export async function handleDevtoolsMediaMonitor(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const durationMs = numberArg(args, 'durationMs') ?? 300;
    if (!Number.isInteger(durationMs) || durationMs < 50 || durationMs > 3000) {
      throw new ToolError(
        'VALIDATION',
        'durationMs must be an integer between 50 and 3000 milliseconds.',
      );
    }

    return withSession(ctx.deps, async (session) => {
      const events: Array<{ event: MediaEvent; params: unknown }> = [];
      const attached: Array<[MediaEvent, (payload: unknown) => void]> = [];
      for (const event of MEDIA_EVENTS) {
        const listener = (payload: unknown): void => {
          events.push({ event, params: payload });
        };
        session.on(event, listener);
        attached.push([event, listener]);
      }

      try {
        await sendCdp(session, 'Media.enable');
        await delay(durationMs);
      } finally {
        for (const [event, listener] of attached) session.off?.(event, listener);
        await sendCdp(session, 'Media.disable').catch(() => undefined);
      }

      return { durationMs, count: events.length, events };
    });
  });
}
