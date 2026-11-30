/**
 * Emulation matrix, CSS inspection and screencast handlers.
 *
 * The emulation handler is a full replacement: every invocation resets the
 * whole override set to browser defaults before applying the new values, on a
 * persistent per-page CDP session (detaching would revert the overrides).
 * Screencast recordings keep their persistent CDP session and auxiliary
 * runtime fields in a per-state map so `cdp.ts` stays untouched.
 */

import { randomUUID } from 'node:crypto';
import { ToolError } from '@errors/ToolError';
import { resolveArtifactPath, writeArtifactContent } from '@utils/artifacts';
import { argBool, argEnum, argNumber, argString } from '@server/domains/shared/parse-args';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import type { ToolArgs, ToolResponse } from '@server/types';
import type { DevtoolsCdpSession, DevtoolsContext, DevtoolsPage, DevtoolsState } from '../cdp';
import { asArray, asRecord, cdpError, readNumber, readString, withSession } from '../cdp';

const COLOR_SCHEMES = new Set(['dark', 'light', 'auto'] as const);
const FORCED_COLORS_MODES = new Set(['active', 'none', 'auto'] as const);
const VISION_DEFICIENCIES = new Set([
  'none',
  'blurredVision',
  'reducedContrast',
  'deuteranopia',
  'protanopia',
  'tritanopia',
  'achromatopsia',
] as const);
const SCREENCAST_FORMATS = new Set(['jpeg', 'png'] as const);

interface GeolocationOverride {
  latitude: number;
  longitude: number;
  accuracy?: number;
}

interface ViewportOverride {
  width: number;
  height: number;
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
}

interface ScreencastResult {
  frameCount: number;
  artifact: string;
}

interface ScreencastRuntime {
  readonly session: DevtoolsCdpSession;
  readonly format: 'jpeg' | 'png';
  readonly maxFrames: number;
  timer?: NodeJS.Timeout;
  completion?: Promise<ScreencastResult>;
}

interface SliceState {
  readonly runtimes: Map<string, ScreencastRuntime>;
  readonly completed: Map<string, ScreencastResult>;
}

/**
 * Extra fields the shared `ScreencastSession` shape does not carry, scoped per
 * domain state so sibling instances (and tests) never see each other.
 */
const sliceStates = new WeakMap<DevtoolsState, SliceState>();
const MAX_COMPLETED_RECORDINGS = 32;

function sliceState(state: DevtoolsState): SliceState {
  const existing = sliceStates.get(state);
  if (existing) return existing;
  const created: SliceState = { runtimes: new Map(), completed: new Map() };
  sliceStates.set(state, created);
  return created;
}

function rememberCompleted(state: DevtoolsState, id: string, result: ScreencastResult): void {
  const { completed } = sliceState(state);
  completed.set(id, result);
  while (completed.size > MAX_COMPLETED_RECORDINGS) {
    const oldest = completed.keys().next().value;
    if (oldest === undefined) break;
    completed.delete(oldest);
  }
}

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

async function requirePage(ctx: DevtoolsContext): Promise<DevtoolsPage> {
  try {
    return await ctx.deps.getPage();
  } catch (error) {
    throw new ToolError('PREREQUISITE', 'No active browser page is available.', {
      cause: error instanceof Error ? error : undefined,
    });
  }
}

async function acquireEmulationSession(
  ctx: DevtoolsContext,
  page: DevtoolsPage,
): Promise<DevtoolsCdpSession> {
  const existing = ctx.state.emulationSessions.get(page);
  if (existing !== undefined) return existing;
  let session: DevtoolsCdpSession;
  try {
    session = await page.createCDPSession();
  } catch (error) {
    throw new ToolError('CONNECTION', 'Failed to create a CDP session for the active page.', {
      cause: error instanceof Error ? error : undefined,
    });
  }
  ctx.state.emulationSessions.set(page, session);
  return session;
}

function invalid(message: string): ToolError {
  return new ToolError('VALIDATION', message);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateGeolocation(latitude: number, longitude: number, accuracy?: number) {
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw invalid('geolocation latitude must be between -90 and 90.');
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw invalid('geolocation longitude must be between -180 and 180.');
  }
  if (accuracy !== undefined && (!Number.isFinite(accuracy) || accuracy < 0)) {
    throw invalid('geolocation accuracy must be a non-negative number.');
  }
  return accuracy === undefined ? { latitude, longitude } : { latitude, longitude, accuracy };
}

function parseGeolocation(value: unknown): GeolocationOverride | undefined {
  if (value === undefined || value === null) return undefined;

  if (typeof value === 'string') {
    const parts = value.split(',').map((part) => part.trim());
    if (parts.length !== 2) {
      throw invalid('geolocation must be "latitude,longitude" or an object.');
    }
    const [rawLatitude, rawLongitude] = parts;
    if (rawLatitude === undefined || rawLongitude === undefined) {
      throw invalid('geolocation must be "latitude,longitude" or an object.');
    }
    if (rawLatitude === '' || rawLongitude === '') {
      throw invalid('geolocation must contain both latitude and longitude.');
    }
    return validateGeolocation(Number(rawLatitude), Number(rawLongitude));
  }

  if (typeof value !== 'object' || Array.isArray(value)) {
    throw invalid('geolocation must be "latitude,longitude" or an object.');
  }

  const record = asRecord(value);
  if (!finiteNumber(record.latitude) || !finiteNumber(record.longitude)) {
    throw invalid('geolocation object requires numeric latitude and longitude.');
  }
  if (record.accuracy !== undefined && (!finiteNumber(record.accuracy) || record.accuracy < 0)) {
    throw invalid('geolocation accuracy must be a non-negative number.');
  }
  return validateGeolocation(
    record.latitude,
    record.longitude,
    finiteNumber(record.accuracy) ? record.accuracy : undefined,
  );
}

function parseExtraHeaders(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw invalid('extraHttpHeaders must be an object of string values.');
  }
  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(asRecord(value))) {
    if (name.trim() === '') {
      throw invalid('extraHttpHeaders cannot contain an empty header name.');
    }
    if (typeof headerValue !== 'string') {
      throw invalid(`extraHttpHeaders["${name}"] must be a string.`);
    }
    headers[name] = headerValue;
  }
  return headers;
}

function parseViewport(value: unknown): ViewportOverride | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw invalid('viewport must be an object with numeric width and height.');
  }
  const record = asRecord(value);
  const width = record['width'];
  const height = record['height'];
  if (!finiteNumber(width) || width < 1 || width > 10000) {
    throw invalid('viewport width must be a number between 1 and 10000.');
  }
  if (!finiteNumber(height) || height < 1 || height > 10000) {
    throw invalid('viewport height must be a number between 1 and 10000.');
  }
  const rawScale = record['deviceScaleFactor'];
  if (rawScale !== undefined && (!finiteNumber(rawScale) || rawScale <= 0 || rawScale > 10)) {
    throw invalid('viewport deviceScaleFactor must be a number between 0 and 10.');
  }
  const rawMobile = record['isMobile'];
  if (rawMobile !== undefined && typeof rawMobile !== 'boolean') {
    throw invalid('viewport isMobile must be a boolean.');
  }
  const rawHasTouch = record['hasTouch'];
  if (rawHasTouch !== undefined && typeof rawHasTouch !== 'boolean') {
    throw invalid('viewport hasTouch must be a boolean.');
  }
  return {
    width,
    height,
    deviceScaleFactor: rawScale ?? 1,
    isMobile: rawMobile ?? false,
    hasTouch: rawHasTouch ?? false,
  };
}

function normalizeTimezone(value: string | undefined): string {
  if (value === undefined) return '';
  const timezone = value.trim();
  if (timezone === '') return '';
  try {
    Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw invalid(`Invalid IANA timezone: "${timezone}".`);
  }
  return timezone;
}

function normalizeLocale(value: string | undefined): string {
  if (value === undefined) return '';
  const locale = value.trim();
  if (locale === '') return '';
  try {
    if (Intl.getCanonicalLocales(locale).length === 0) {
      throw new RangeError('empty locale');
    }
  } catch {
    throw invalid(`Invalid locale: "${locale}".`);
  }
  return locale;
}

export async function handleDevtoolsEmulate(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const colorScheme = argEnum(args, 'colorScheme', COLOR_SCHEMES, 'auto');
    const forcedColors = argEnum(args, 'forcedColors', FORCED_COLORS_MODES, 'auto');
    const visionDeficiency = argEnum(args, 'visionDeficiency', VISION_DEFICIENCIES, 'none');
    const touch = argBool(args, 'touch', false);
    const scriptExecutionDisabled = argBool(args, 'scriptExecutionDisabled', false);

    const requestedRate = argNumber(args, 'cpuThrottlingRate');
    if (
      requestedRate !== undefined &&
      (!finiteNumber(requestedRate) || requestedRate < 1 || requestedRate > 20)
    ) {
      throw invalid('cpuThrottlingRate must be between 1 and 20.');
    }
    const cpuThrottlingRate = requestedRate ?? 1;

    const geolocation = parseGeolocation(args.geolocation);
    const extraHttpHeaders = parseExtraHeaders(args.extraHttpHeaders);
    const viewport = parseViewport(args.viewport);
    const timezone = normalizeTimezone(argString(args, 'timezone'));
    const locale = normalizeLocale(argString(args, 'locale'));

    const features: Array<{ name: string; value: string }> = [];
    if (colorScheme !== 'auto') {
      features.push({ name: 'prefers-color-scheme', value: colorScheme });
    }
    if (forcedColors !== 'auto') {
      features.push({ name: 'forced-colors', value: forcedColors });
    }

    const page = await requirePage(ctx);
    const session = await acquireEmulationSession(ctx, page);
    try {
      await sendCdp(session, 'Emulation.setEmulatedMedia', { features });
      await sendCdp(session, 'Emulation.setCPUThrottlingRate', { rate: cpuThrottlingRate });
      if (geolocation === undefined) {
        await sendCdp(session, 'Emulation.clearGeolocationOverride');
      } else {
        await sendCdp(session, 'Emulation.setGeolocationOverride', { ...geolocation });
      }
      await sendCdp(session, 'Network.enable');
      await sendCdp(session, 'Network.setExtraHTTPHeaders', { headers: extraHttpHeaders });
      await sendCdp(session, 'Emulation.setTimezoneOverride', { timezoneId: timezone });
      await sendCdp(session, 'Emulation.setLocaleOverride', { locale });
      await sendCdp(session, 'Emulation.setEmulatedVisionDeficiency', { type: visionDeficiency });
      await sendCdp(session, 'Emulation.setTouchEmulationEnabled', {
        enabled: touch || (viewport?.hasTouch ?? false),
        maxTouchPoints: 5,
      });
      await sendCdp(session, 'Emulation.setScriptExecutionDisabled', {
        value: scriptExecutionDisabled,
      });
      if (viewport === undefined) {
        await sendCdp(session, 'Emulation.clearDeviceMetricsOverride');
      } else {
        await sendCdp(session, 'Emulation.setDeviceMetricsOverride', {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: viewport.deviceScaleFactor,
          mobile: viewport.isMobile,
        });
      }
    } catch (error) {
      // A send failed (typically a closed page): drop the session so the next
      // call reconnects instead of reusing a dead one.
      ctx.state.emulationSessions.delete(page);
      await session.detach().catch(() => undefined);
      throw error;
    }

    return {
      applied: {
        colorScheme: colorScheme === 'auto' ? null : colorScheme,
        forcedColors: forcedColors === 'auto' ? null : forcedColors,
        cpuThrottlingRate,
        geolocation: geolocation ?? null,
        extraHttpHeaders,
        timezone: timezone === '' ? null : timezone,
        locale: locale === '' ? null : locale,
        visionDeficiency,
        touch,
        scriptExecutionDisabled,
        viewport: viewport ?? null,
      },
    };
  });
}

interface CssProperty {
  name: string;
  value: string;
}

function toCssProperties(value: unknown): CssProperty[] {
  const properties: CssProperty[] = [];
  for (const entry of asArray(value)) {
    const name = readString(entry, 'name');
    const propertyValue = readString(entry, 'value');
    if (name !== undefined) {
      properties.push({ name, value: propertyValue ?? '' });
    }
  }
  return properties;
}

function toMatchedRule(entry: unknown): {
  origin: string;
  selector: string;
  properties: CssProperty[];
} {
  const rule = asRecord(asRecord(entry).rule);
  const selectorList = asRecord(rule.selectorList);
  const selectors = asArray(selectorList.selectors)
    .map((selector) => readString(selector, 'text'))
    .filter((text): text is string => text !== undefined);
  return {
    origin: readString(rule, 'origin') ?? 'regular',
    selector: selectors.join(', '),
    properties: toCssProperties(asRecord(rule.style).cssProperties),
  };
}

async function resolveCssNodeId(
  ctx: DevtoolsContext,
  session: DevtoolsCdpSession,
  page: DevtoolsPage,
  uid: string | undefined,
  selector: string | undefined,
): Promise<number> {
  if (uid !== undefined) {
    const backendNodeId = ctx.state.uidMaps.get(page)?.get(uid);
    if (backendNodeId === undefined) {
      throw new ToolError('NOT_FOUND', `Accessibility uid "${uid}" is not known on this page.`, {
        details: { uid },
      });
    }
    const result = asRecord(
      await sendCdp(session, 'DOM.pushNodesByBackendIdsToFrontend', {
        backendNodeIds: [backendNodeId],
      }),
    );
    const first = asArray(result.nodeIds)[0];
    const nodeId = finiteNumber(first) ? first : undefined;
    if (nodeId === undefined || nodeId === 0) {
      throw new ToolError('NOT_FOUND', `CDP could not resolve uid "${uid}" to a DOM node.`, {
        details: { uid, backendNodeId },
      });
    }
    return nodeId;
  }

  const document = asRecord(await sendCdp(session, 'DOM.getDocument', { depth: 0 }));
  const rootNodeId = readNumber(asRecord(document.root), 'nodeId');
  if (rootNodeId === undefined) {
    throw new ToolError('NOT_FOUND', 'CDP could not resolve the document root node.');
  }
  const queried = asRecord(
    await sendCdp(session, 'DOM.querySelector', { nodeId: rootNodeId, selector: selector ?? '' }),
  );
  const nodeId = readNumber(queried, 'nodeId');
  if (nodeId === undefined || nodeId === 0) {
    throw new ToolError('NOT_FOUND', `No element matches selector "${selector ?? ''}".`, {
      details: { selector: selector ?? '' },
    });
  }
  return nodeId;
}

export async function handleDevtoolsGetCssStyles(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const uid = argString(args, 'uid')?.trim();
    const selector = argString(args, 'selector')?.trim();
    if (!uid && !selector) {
      throw invalid('Provide either "uid" or "selector".');
    }

    return withSession(ctx.deps, async (session, page) => {
      const nodeId = await resolveCssNodeId(
        ctx,
        session,
        page,
        uid || undefined,
        selector || undefined,
      );
      await sendCdp(session, 'CSS.enable');

      const matchedResult = asRecord(
        await sendCdp(session, 'CSS.getMatchedStylesForNode', { nodeId }),
      );
      const inlineResult = asRecord(
        await sendCdp(session, 'CSS.getInlineStylesForNode', { nodeId }),
      );
      const computedResult = asRecord(
        await sendCdp(session, 'CSS.getComputedStyleForNode', { nodeId }),
      );
      const fontsResult = asRecord(
        await sendCdp(session, 'CSS.getPlatformFontsForNode', { nodeId }),
      );

      const matched = asArray(matchedResult.matchedCSSRules).map(toMatchedRule);
      const inline = toCssProperties(asRecord(inlineResult.inlineStyle).cssProperties);

      const computed: Record<string, string> = {};
      let computedCount = 0;
      for (const entry of asArray(computedResult.computedStyle)) {
        if (computedCount >= 200) break;
        const name = readString(entry, 'name');
        const value = readString(entry, 'value');
        if (name === undefined || value === undefined) continue;
        computed[name] = value;
        computedCount += 1;
      }

      const platformFonts = asArray(fontsResult.fonts).map((entry) => ({
        familyName: readString(entry, 'familyName') ?? '',
        glyphCount: readNumber(entry, 'glyphCount') ?? 0,
      }));

      return { nodeId, matched, inline, computed, platformFonts };
    });
  });
}

function newRecordingId(state: DevtoolsState): string {
  let id = randomUUID().slice(0, 8);
  while (state.screencasts.has(id)) {
    id = randomUUID().slice(0, 8);
  }
  return id;
}

/**
 * Stop the screencast, detach its persistent session and persist the buffered
 * frames. Idempotent per runtime: concurrent callers share one completion.
 */
function finishScreencast(
  ctx: DevtoolsContext,
  id: string,
  runtime: ScreencastRuntime,
): Promise<ScreencastResult> {
  if (runtime.completion) return runtime.completion;

  const completion = (async (): Promise<ScreencastResult> => {
    const recording = ctx.state.screencasts.get(id);
    if (runtime.timer !== undefined) {
      clearTimeout(runtime.timer);
      runtime.timer = undefined;
    }
    const frames = recording?.frames ?? [];
    const payload = {
      recordingId: id,
      pageUrl: recording?.pageUrl ?? '',
      startedAt: recording?.startedAt ?? Date.now(),
      format: runtime.format,
      frameCount: frames.length,
      frames,
    };

    try {
      await runtime.session.send('Page.stopScreencast');
    } catch {
      // The page or session may already be gone; the buffers are still valid.
    }
    if (recording !== undefined && runtime.session.off !== undefined) {
      runtime.session.off('Page.screencastFrame', recording.listener);
    }
    await runtime.session.detach().catch(() => undefined);

    ctx.state.screencasts.delete(id);
    sliceState(ctx.state).runtimes.delete(id);

    const { absolutePath, displayPath } = await resolveArtifactPath({
      category: 'captures',
      toolName: 'devtools_screencast',
      target: id,
      ext: 'json',
    });
    await writeArtifactContent(absolutePath, JSON.stringify(payload), {
      encrypt: false,
      category: 'captures',
    });

    const result: ScreencastResult = { frameCount: frames.length, artifact: displayPath };
    rememberCompleted(ctx.state, id, result);
    return result;
  })();

  runtime.completion = completion;
  return completion;
}

export async function handleDevtoolsScreencastStart(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const format = argEnum(args, 'format', SCREENCAST_FORMATS, 'jpeg');
    const quality = argNumber(args, 'quality', 70);
    if (!finiteNumber(quality) || quality < 0 || quality > 100) {
      throw invalid('quality must be between 0 and 100.');
    }
    const everyNthFrame = argNumber(args, 'everyNthFrame', 1);
    if (!finiteNumber(everyNthFrame) || everyNthFrame < 1) {
      throw invalid('everyNthFrame must be at least 1.');
    }
    const maxFrames = argNumber(args, 'maxFrames', 300);
    if (!finiteNumber(maxFrames) || maxFrames < 1) {
      throw invalid('maxFrames must be at least 1.');
    }
    const maxWidth = argNumber(args, 'maxWidth');
    if (maxWidth !== undefined && (!finiteNumber(maxWidth) || maxWidth < 1)) {
      throw invalid('maxWidth must be at least 1.');
    }
    const maxHeight = argNumber(args, 'maxHeight');
    if (maxHeight !== undefined && (!finiteNumber(maxHeight) || maxHeight < 1)) {
      throw invalid('maxHeight must be at least 1.');
    }
    const durationMs = argNumber(args, 'durationMs');
    if (durationMs !== undefined && (!finiteNumber(durationMs) || durationMs < 1)) {
      throw invalid('durationMs must be at least 1.');
    }

    const page = await requirePage(ctx);
    let session: DevtoolsCdpSession;
    try {
      session = await page.createCDPSession();
    } catch (error) {
      throw new ToolError('CONNECTION', 'Failed to create a persistent CDP session.', {
        cause: error instanceof Error ? error : undefined,
      });
    }

    const id = newRecordingId(ctx.state);
    const runtime: ScreencastRuntime = { session, format, maxFrames };
    const listener = (payload: unknown): void => {
      const active = sliceState(ctx.state).runtimes.get(id);
      const frameSessionId = readNumber(payload, 'sessionId');
      if (frameSessionId !== undefined) {
        void session
          .send('Page.screencastFrameAck', { sessionId: frameSessionId })
          .catch(() => undefined);
      }
      const data = readString(payload, 'data');
      const recording = ctx.state.screencasts.get(id);
      if (active === undefined || active.completion !== undefined || recording === undefined) {
        return;
      }
      if (data === undefined) return;
      recording.frames.push(data);
      if (recording.frames.length >= active.maxFrames) {
        void finishScreencast(ctx, id, active).catch(() => undefined);
      }
    };

    ctx.state.screencasts.set(id, {
      id,
      pageUrl: page.url(),
      startedAt: Date.now(),
      frames: [],
      listener,
    });
    sliceState(ctx.state).runtimes.set(id, runtime);
    session.on('Page.screencastFrame', listener);

    const params: Record<string, unknown> = { format, quality, everyNthFrame };
    if (maxWidth !== undefined) params.maxWidth = maxWidth;
    if (maxHeight !== undefined) params.maxHeight = maxHeight;

    try {
      await sendCdp(session, 'Page.startScreencast', params);
    } catch (error) {
      if (session.off !== undefined) {
        session.off('Page.screencastFrame', listener);
      }
      ctx.state.screencasts.delete(id);
      sliceState(ctx.state).runtimes.delete(id);
      await session.detach().catch(() => undefined);
      throw error;
    }

    if (durationMs !== undefined) {
      runtime.timer = setTimeout(() => {
        void finishScreencast(ctx, id, runtime).catch(() => undefined);
      }, durationMs);
      runtime.timer.unref?.();
    }

    return { recordingId: id, format, maxFrames };
  });
}

export async function handleDevtoolsScreencastStop(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const requestedId = argString(args, 'recordingId')?.trim();
    const sliced = sliceState(ctx.state);

    if (requestedId) {
      const runtime = sliced.runtimes.get(requestedId);
      if (runtime !== undefined) {
        const result = await finishScreencast(ctx, requestedId, runtime);
        return {
          recordingId: requestedId,
          frameCount: result.frameCount,
          artifact: result.artifact,
        };
      }
      const completed = sliced.completed.get(requestedId);
      if (completed !== undefined) {
        return { recordingId: requestedId, ...completed };
      }
      throw new ToolError('NOT_FOUND', `No screencast recording "${requestedId}" is active.`, {
        details: { recordingId: requestedId },
      });
    }

    const recordings: Array<{ recordingId: string; frameCount: number; artifact: string }> = [];
    for (const id of sliced.runtimes.keys()) {
      const runtime = sliced.runtimes.get(id);
      if (runtime === undefined) continue;
      const result = await finishScreencast(ctx, id, runtime);
      recordings.push({ recordingId: id, ...result });
    }
    return { stopped: recordings.length, recordings };
  });
}
