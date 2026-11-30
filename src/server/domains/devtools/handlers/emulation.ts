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
import { relative, resolve } from 'node:path';
import { ToolError } from '@errors/ToolError';
import { resolveArtifactPath, writeArtifactContent } from '@utils/artifacts';
import { getProjectRoot, getSafeOutputRoots } from '@utils/outputPaths';
import { writeOutputFile } from '@utils/safeOutput';
import {
  argBool,
  argEnum,
  argNumber,
  argString,
  argStringArray,
} from '@server/domains/shared/parse-args';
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
const SCREENCAST_CAPTURE_FORMATS = new Set(['frames', 'mp4'] as const);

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
  kind: 'frames';
  frameCount: number;
  artifact: string;
}

interface Mp4ScreencastResult {
  kind: 'mp4';
  filePath: string;
  artifactPath: string;
  sizeBytes: number;
  durationMs: number;
  mimeType: 'video/mp4';
}

type AnyScreencastResult = ScreencastResult | Mp4ScreencastResult;

interface ScreencastRuntimeBase {
  readonly session: DevtoolsCdpSession;
  readonly startedAt: number;
  timer?: NodeJS.Timeout;
  completion?: Promise<AnyScreencastResult>;
}

interface FramesScreencastRuntime extends ScreencastRuntimeBase {
  readonly kind: 'frames';
  readonly format: 'jpeg' | 'png';
  readonly maxFrames: number;
}

interface Mp4ScreencastRuntime extends ScreencastRuntimeBase {
  readonly kind: 'mp4';
  readonly frameRate: number;
  readonly requestedPath?: string;
  streamHandle?: string;
}

type ScreencastRuntime = FramesScreencastRuntime | Mp4ScreencastRuntime;

interface SliceState {
  readonly runtimes: Map<string, ScreencastRuntime>;
  readonly completed: Map<string, AnyScreencastResult>;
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

function rememberCompleted(state: DevtoolsState, id: string, result: AnyScreencastResult): void {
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

interface DeclarationView {
  property: string;
  value: string;
  important: boolean;
  overloaded: boolean;
  resolvedValue?: string;
}

interface WrappersView {
  layer?: string;
  media?: string;
  supports?: string;
  container?: string;
  scope?: string;
}

interface StyleSource {
  url: string;
  lineNumber: number;
  columnNumber?: number;
}

interface InheritedFrom {
  nodeId: number;
  nodeName?: string;
  pseudoType?: string;
}

interface StyleEntry {
  origin: 'inline' | 'regular' | 'inherited';
  selector: string;
  source: StyleSource;
  wrappers: WrappersView;
  inheritedFrom?: InheritedFrom;
  declarations: DeclarationView[];
}

interface CustomPropertyView {
  name: string;
  value?: string;
  initialValue?: string;
}

interface CascadeView {
  layers: string[];
  counts: {
    layer: number;
    media: number;
    supports: number;
    container: number;
    scope: number;
  };
}

interface AncestorNode {
  nodeId: number;
  nodeName?: string;
}

function toCssProperties(value: unknown): CssProperty[] {
  const properties: CssProperty[] = [];
  const seen = new Set<string>();
  for (const entry of asArray(value)) {
    const name = readString(entry, 'name');
    const propertyValue = readString(entry, 'value');
    if (name === undefined) continue;
    // Chrome 158 echoes longhand custom properties twice (one ranged entry,
    // one implicit longhand) inside CSSInlineStyle.cssProperties.
    const key = `${name}\u0000${propertyValue ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    properties.push({ name, value: propertyValue ?? '' });
  }
  return properties;
}

function toDeclarations(value: unknown): DeclarationView[] {
  const declarations: DeclarationView[] = [];
  const seen = new Set<string>();
  for (const entry of asArray(value)) {
    const name = readString(entry, 'name');
    const propertyValue = readString(entry, 'value');
    if (name === undefined) continue;
    const important = asRecord(entry).important === true;
    const key = `${name}\u0000${propertyValue ?? ''}\u0000${important}`;
    if (seen.has(key)) continue;
    seen.add(key);
    declarations.push({
      property: name,
      value: propertyValue ?? '',
      important,
      overloaded: false,
    });
  }
  return declarations;
}

function toMatchedRule(entry: unknown): {
  origin: string;
  selector: string;
  properties: CssProperty[];
} {
  const rule = asRecord(asRecord(entry).rule);
  return {
    origin: readString(rule, 'origin') ?? 'regular',
    selector: ruleSelector(rule),
    properties: toCssProperties(asRecord(rule.style).cssProperties),
  };
}

function ruleSelector(rule: unknown): string {
  const selectorList = asRecord(asRecord(rule).selectorList);
  const selectors = asArray(selectorList.selectors)
    .map((selector) => readString(selector, 'text'))
    .filter((text): text is string => text !== undefined);
  return selectors.join(', ');
}

function firstText(value: unknown): string | undefined {
  return readString(asArray(value)[0], 'text');
}

function wrappersFor(rule: unknown): WrappersView {
  const wrappers: WrappersView = {};
  const layer = firstText(asRecord(rule).layers);
  const media = firstText(asRecord(rule).media);
  const supports = firstText(asRecord(rule).supports);
  const container = firstText(asRecord(rule).containerQueries);
  const scope = firstText(asRecord(rule).scopes);
  if (layer !== undefined) wrappers.layer = layer;
  if (media !== undefined) wrappers.media = media;
  if (supports !== undefined) wrappers.supports = supports;
  if (container !== undefined) wrappers.container = container;
  if (scope !== undefined) wrappers.scope = scope;
  return wrappers;
}

function sourceFor(rule: unknown, sheetUrls: Map<string, string>): StyleSource {
  const record = asRecord(rule);
  const styleSheetId = readString(record, 'styleSheetId');
  const styleRange = asRecord(asRecord(record.style).range);
  const selectorRange = asRecord(
    asRecord(asArray(asRecord(asRecord(record.selectorList)).selectors)[0]).range,
  );
  const range = Object.keys(styleRange).length > 0 ? styleRange : selectorRange;
  const lineNumber = readNumber(range, 'startLine') ?? 0;
  const columnNumber = readNumber(range, 'startColumn');
  return {
    url: styleSheetId === undefined ? '' : (sheetUrls.get(styleSheetId) ?? ''),
    lineNumber,
    ...(columnNumber === undefined ? {} : { columnNumber }),
  };
}

function ruleEntry(
  rule: unknown,
  origin: 'regular' | 'inherited',
  sheetUrls: Map<string, string>,
  inheritedFrom?: InheritedFrom,
): StyleEntry {
  return {
    origin,
    selector: ruleSelector(rule),
    source: sourceFor(rule, sheetUrls),
    wrappers: wrappersFor(rule),
    ...(inheritedFrom === undefined ? {} : { inheritedFrom }),
    declarations: toDeclarations(asRecord(asRecord(rule).style).cssProperties),
  };
}

function inlineEntry(properties: unknown, url: string, inheritedFrom?: InheritedFrom): StyleEntry {
  return {
    origin: 'inline',
    selector: '[inline]',
    source: { url, lineNumber: 0 },
    wrappers: {},
    ...(inheritedFrom === undefined ? {} : { inheritedFrom }),
    declarations: toDeclarations(properties),
  };
}

/**
 * Mark every declaration that loses the cascade within one element. Rules are
 * supplied in precedence order (inline first, then matched rules as CDP
 * returns them); `!important` outranks normal declarations, and for equal
 * importance the earlier declaration wins.
 */
function markOverloaded(groups: DeclarationView[][]): void {
  const winners = new Map<string, DeclarationView>();
  for (const declarations of groups) {
    for (const declaration of declarations) {
      const winner = winners.get(declaration.property);
      if (winner === undefined) {
        winners.set(declaration.property, declaration);
        continue;
      }
      if (!winner.important && declaration.important) {
        winner.overloaded = true;
        winners.set(declaration.property, declaration);
      } else {
        declaration.overloaded = true;
      }
    }
  }
}

function applyResolvedValues(entries: StyleEntry[], computed: Record<string, string>): void {
  for (const entry of entries) {
    for (const declaration of entry.declarations) {
      if (!declaration.value.includes('var(')) continue;
      const resolved = computed[declaration.property];
      if (resolved !== undefined) declaration.resolvedValue = resolved;
    }
  }
}

interface IndexedNode {
  parentId?: number;
  nodeName?: string;
}

function indexNode(
  node: unknown,
  parentId: number | undefined,
  nodes: Map<number, IndexedNode>,
): void {
  const nodeId = readNumber(node, 'nodeId');
  if (nodeId === undefined) return;
  const nodeName = readString(node, 'nodeName');
  nodes.set(nodeId, nodeName === undefined ? { parentId } : { parentId, nodeName });
  for (const child of asArray(asRecord(node).children)) {
    indexNode(child, nodeId, nodes);
  }
}

/**
 * Resolve the flat-tree ancestor chain for inherited style entries. CDP does
 * not attach node ids to `InheritedStyleEntry`, but Chrome emits one entry per
 * parent element in order, so the chain is zipped by position. Each
 * `DOM.getDocument` call hands out a fresh node-id space, so the target is
 * re-resolved against the same tree it is indexed from.
 */
async function resolveAncestorChain(
  ctx: DevtoolsContext,
  session: DevtoolsCdpSession,
  page: DevtoolsPage,
  target: { uid?: string; selector?: string },
  count: number,
): Promise<AncestorNode[]> {
  const chain: AncestorNode[] = [];
  if (count <= 0) return chain;

  const nodes = new Map<number, IndexedNode>();
  let rootNodeId: number | undefined;
  try {
    const document = asRecord(
      await sendCdp(session, 'DOM.getDocument', { depth: -1, pierce: false }),
    );
    rootNodeId = readNumber(asRecord(document.root), 'nodeId');
    indexNode(document.root, undefined, nodes);
  } catch {
    return chain;
  }
  if (rootNodeId === undefined) return chain;

  let targetNodeId: number | undefined;
  try {
    if (target.uid !== undefined) {
      const backendNodeId = ctx.state.uidMaps.get(page)?.get(target.uid);
      if (backendNodeId !== undefined) {
        const pushed = asRecord(
          await sendCdp(session, 'DOM.pushNodesByBackendIdsToFrontend', {
            backendNodeIds: [backendNodeId],
          }),
        );
        const first = asArray(pushed.nodeIds)[0];
        targetNodeId = finiteNumber(first) ? first : undefined;
      }
    } else if (target.selector !== undefined) {
      const queried = asRecord(
        await sendCdp(session, 'DOM.querySelector', {
          nodeId: rootNodeId,
          selector: target.selector,
        }),
      );
      targetNodeId = readNumber(queried, 'nodeId');
    }
  } catch {
    return chain;
  }
  if (targetNodeId === undefined || targetNodeId === 0) return chain;

  let current = targetNodeId;
  for (let index = 0; index < count; index += 1) {
    const entry = nodes.get(current);
    const parentId = entry?.parentId;
    if (parentId === undefined) break;
    const parent = nodes.get(parentId);
    chain.push(
      parent?.nodeName === undefined
        ? { nodeId: parentId }
        : { nodeId: parentId, nodeName: parent.nodeName },
    );
    current = parentId;
  }
  return chain;
}

function selectComputed(
  computed: Record<string, string>,
  requested: string[],
): Record<string, string> {
  if (requested.length === 0) {
    const truncated: Record<string, string> = {};
    let count = 0;
    for (const [name, value] of Object.entries(computed)) {
      if (count >= 200) break;
      truncated[name] = value;
      count += 1;
    }
    return truncated;
  }
  const filtered: Record<string, string> = {};
  for (const name of requested) {
    const value = computed[name];
    if (value !== undefined) filtered[name] = value;
  }
  for (const name of ['display', 'width', 'height']) {
    const value = computed[name];
    if (value !== undefined) filtered[name] = value;
  }
  return filtered;
}

function collectCustomProperties(
  matchedResult: unknown,
  entries: StyleEntry[],
  computed: Record<string, string>,
): CustomPropertyView[] {
  const custom = new Map<string, CustomPropertyView>();
  for (const registration of asArray(asRecord(matchedResult).cssPropertyRegistrations)) {
    const name = readString(registration, 'propertyName');
    if (name === undefined) continue;
    const initialValue = readString(asRecord(asRecord(registration).initialValue), 'text');
    const resolved = computed[name] ?? initialValue;
    custom.set(name, {
      name,
      ...(resolved === undefined ? {} : { value: resolved }),
      ...(initialValue === undefined ? {} : { initialValue }),
    });
  }

  for (const entry of entries) {
    for (const declaration of entry.declarations) {
      if (!declaration.property.startsWith('--')) continue;
      const resolved = computed[declaration.property] ?? declaration.value;
      const existing = custom.get(declaration.property);
      if (existing !== undefined) {
        if (existing.value === undefined) existing.value = resolved;
        continue;
      }
      custom.set(declaration.property, {
        name: declaration.property,
        value: resolved,
      });
    }
  }

  return [...custom.values()];
}

function buildCascade(entries: StyleEntry[]): CascadeView {
  const layers: string[] = [];
  const counts = { layer: 0, media: 0, supports: 0, container: 0, scope: 0 };
  for (const entry of entries) {
    const { wrappers } = entry;
    if (wrappers.layer !== undefined) {
      counts.layer += 1;
      if (!layers.includes(wrappers.layer)) layers.push(wrappers.layer);
    }
    if (wrappers.media !== undefined) counts.media += 1;
    if (wrappers.supports !== undefined) counts.supports += 1;
    if (wrappers.container !== undefined) counts.container += 1;
    if (wrappers.scope !== undefined) counts.scope += 1;
  }
  return { layers, counts };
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

    const pageIdx = argNumber(args, 'pageIdx', 0);
    if (!Number.isInteger(pageIdx) || pageIdx < 0) {
      throw invalid('pageIdx must be a non-negative integer.');
    }
    const pageSize = argNumber(args, 'pageSize', 10);
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw invalid('pageSize must be an integer between 1 and 100.');
    }
    const computedProperties = argStringArray(args, 'computedProperties')
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    const includeInherited = argBool(args, 'includeInherited', true);

    return withSession(ctx.deps, async (session, page) => {
      const nodeId = await resolveCssNodeId(
        ctx,
        session,
        page,
        uid || undefined,
        selector || undefined,
      );

      const sheetUrls = new Map<string, string>();
      const onStyleSheetAdded = (payload: unknown): void => {
        const header = asRecord(asRecord(payload).header);
        const styleSheetId = readString(header, 'styleSheetId');
        const sourceURL = readString(header, 'sourceURL');
        if (styleSheetId !== undefined && sourceURL !== undefined) {
          sheetUrls.set(styleSheetId, sourceURL);
        }
      };
      session.on('CSS.styleSheetAdded', onStyleSheetAdded);
      try {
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

        const computedFull: Record<string, string> = {};
        for (const entry of asArray(computedResult.computedStyle)) {
          const name = readString(entry, 'name');
          const value = readString(entry, 'value');
          if (name === undefined || value === undefined) continue;
          computedFull[name] = value;
        }

        const matchedRules = asArray(matchedResult.matchedCSSRules).map(
          (entry) => asRecord(entry).rule,
        );
        const matchedEntries = matchedRules.map((rule) => ruleEntry(rule, 'regular', sheetUrls));
        const targetInline = inlineEntry(
          asRecord(inlineResult.inlineStyle).cssProperties,
          page.url(),
        );
        const targetEntries =
          targetInline.declarations.length > 0 ? [targetInline, ...matchedEntries] : matchedEntries;
        markOverloaded(targetEntries.map((entry) => entry.declarations));
        applyResolvedValues(targetEntries, computedFull);

        const inheritedRaw = includeInherited ? asArray(matchedResult.inherited) : [];
        const ancestors = await resolveAncestorChain(
          ctx,
          session,
          page,
          { ...(uid ? { uid } : {}), ...(selector ? { selector } : {}) },
          inheritedRaw.length,
        );
        const inheritedEntries: StyleEntry[] = [];
        for (let index = 0; index < inheritedRaw.length; index += 1) {
          const entry = asRecord(inheritedRaw[index]);
          const ancestor = ancestors[index];
          const inheritedFrom: InheritedFrom | undefined =
            ancestor === undefined
              ? undefined
              : {
                  nodeId: ancestor.nodeId,
                  ...(ancestor.nodeName === undefined ? {} : { nodeName: ancestor.nodeName }),
                };
          const rules = asArray(entry.matchedCSSRules).map((match) => asRecord(match).rule);
          const local: StyleEntry[] = [];
          const inheritedInline = inlineEntry(
            asRecord(entry.inlineStyle).cssProperties,
            page.url(),
            inheritedFrom,
          );
          if (inheritedInline.declarations.length > 0) local.push(inheritedInline);
          for (const rule of rules) {
            local.push(ruleEntry(rule, 'inherited', sheetUrls, inheritedFrom));
          }
          markOverloaded(local.map((existing) => existing.declarations));
          inheritedEntries.push(...local);
        }

        const entries = [...targetEntries, ...inheritedEntries];
        const total = entries.length;
        const pages = total === 0 ? 0 : Math.ceil(total / pageSize);
        const start = pageIdx * pageSize;
        const items = entries.slice(start, start + pageSize);

        const platformFonts = asArray(fontsResult.fonts).map((entry) => ({
          familyName: readString(entry, 'familyName') ?? '',
          glyphCount: readNumber(entry, 'glyphCount') ?? 0,
        }));

        return {
          nodeId,
          matched,
          inline,
          computed: selectComputed(computedFull, computedProperties),
          platformFonts,
          styles: { pageIdx, pageSize, total, pages, items },
          customProperties: collectCustomProperties(matchedResult, entries, computedFull),
          cascade: buildCascade(entries),
          inheritedCount: inheritedEntries.length,
        };
      } finally {
        session.off?.('CSS.styleSheetAdded', onStyleSheetAdded);
      }
    });
  });
}

function newRecordingId(state: DevtoolsState): string {
  let id = randomUUID().slice(0, 8);
  while (state.screencasts.has(id) || sliceState(state).runtimes.has(id)) {
    id = randomUUID().slice(0, 8);
  }
  return id;
}

function clearRuntime(ctx: DevtoolsContext, id: string): void {
  const sliced = sliceState(ctx.state);
  const runtime = sliced.runtimes.get(id);
  if (runtime?.timer !== undefined) {
    clearTimeout(runtime.timer);
    runtime.timer = undefined;
  }
  sliced.runtimes.delete(id);
  ctx.state.screencasts.delete(id);
}

function artifactDisplayPath(absolutePath: string): string {
  const root = getProjectRoot();
  const rel = relative(root, absolutePath);
  const normalized = rel.replace(/\\/g, '/');
  return normalized === '' || normalized.startsWith('..') || /^[A-Za-z]:/.test(normalized)
    ? absolutePath
    : normalized;
}

async function finishFrames(
  ctx: DevtoolsContext,
  id: string,
  runtime: FramesScreencastRuntime,
): Promise<ScreencastResult> {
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

  const result: ScreencastResult = {
    kind: 'frames',
    frameCount: frames.length,
    artifact: displayPath,
  };
  rememberCompleted(ctx.state, id, result);
  return result;
}

async function finishMp4(
  ctx: DevtoolsContext,
  id: string,
  runtime: Mp4ScreencastRuntime,
): Promise<Mp4ScreencastResult> {
  const durationMs = Math.max(0, Date.now() - runtime.startedAt);
  try {
    const stopped = asRecord(await sendCdp(runtime.session, 'Page.stopScreenRecording'));
    const streamHandle = readString(stopped, 'stream') ?? runtime.streamHandle;
    if (streamHandle === undefined) {
      throw new ToolError('RUNTIME', 'Page.stopScreenRecording did not return a stream handle.');
    }
    runtime.streamHandle = streamHandle;

    const chunks: Buffer[] = [];
    for (;;) {
      const read = asRecord(await sendCdp(runtime.session, 'IO.read', { handle: streamHandle }));
      const data = readString(read, 'data');
      if (data !== undefined && data !== '') {
        chunks.push(Buffer.from(data, read.base64Encoded === false ? 'utf8' : 'base64'));
      }
      if (read.eof === true) break;
    }
    await runtime.session.send('IO.close', { handle: streamHandle }).catch(() => undefined);

    const bytes = Buffer.concat(chunks);
    const targetPath =
      runtime.requestedPath ??
      resolve(getProjectRoot(), 'artifacts', 'videos', `screencast-${id}.mp4`);
    let filePath: string;
    try {
      filePath = await writeOutputFile(targetPath, bytes, {
        allowedRoots: getSafeOutputRoots(),
        allowedRootsDescription: 'project root or system temp directory',
      });
    } catch (error) {
      throw new ToolError(
        'RUNTIME',
        `Failed to write the MP4 recording: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error instanceof Error ? error : undefined },
      );
    }
    const result: Mp4ScreencastResult = {
      kind: 'mp4',
      filePath,
      artifactPath: artifactDisplayPath(filePath),
      sizeBytes: bytes.byteLength,
      durationMs,
      mimeType: 'video/mp4',
    };
    rememberCompleted(ctx.state, id, result);
    return result;
  } finally {
    clearRuntime(ctx, id);
    await runtime.session.detach().catch(() => undefined);
  }
}

/**
 * Stop one recording, detach its persistent session and persist the output.
 * Idempotent per runtime: concurrent callers share one completion.
 */
function finishScreencast(
  ctx: DevtoolsContext,
  id: string,
  runtime: ScreencastRuntime,
): Promise<AnyScreencastResult> {
  if (runtime.completion) return runtime.completion;
  const completion =
    runtime.kind === 'mp4' ? finishMp4(ctx, id, runtime) : finishFrames(ctx, id, runtime);
  runtime.completion = completion;
  return completion;
}

function summarizeRecording(
  recordingId: string,
  result: AnyScreencastResult,
): Record<string, unknown> {
  if (result.kind === 'frames') {
    return {
      recordingId,
      captureFormat: 'frames',
      frameCount: result.frameCount,
      artifact: result.artifact,
    };
  }
  return {
    recordingId,
    captureFormat: 'mp4',
    filePath: result.filePath,
    artifactPath: result.artifactPath,
    sizeBytes: result.sizeBytes,
    durationMs: result.durationMs,
    mimeType: result.mimeType,
  };
}

interface ScreencastStartOptions {
  captureFormat: 'frames' | 'mp4';
  format: 'jpeg' | 'png';
  quality: number;
  everyNthFrame: number;
  maxFrames: number;
  maxWidth?: number;
  maxHeight?: number;
  durationMs?: number;
  frameRate: number;
  requestedPath?: string;
}

function requireAtLeast(name: string, value: number, minimum = 1): number {
  if (!finiteNumber(value) || value < minimum) {
    throw invalid(`${name} must be at least ${minimum}.`);
  }
  return value;
}

function optionalAtLeast(name: string, value: number | undefined): number | undefined {
  return value === undefined ? undefined : requireAtLeast(name, value);
}

function parseScreencastStartOptions(args: ToolArgs): ScreencastStartOptions {
  const captureFormat = argEnum(args, 'captureFormat', SCREENCAST_CAPTURE_FORMATS, 'frames');
  const format = argEnum(args, 'format', SCREENCAST_FORMATS, 'jpeg');
  const quality = argNumber(args, 'quality', 70);
  if (!finiteNumber(quality) || quality < 0 || quality > 100) {
    throw invalid('quality must be between 0 and 100.');
  }
  const everyNthFrame = requireAtLeast('everyNthFrame', argNumber(args, 'everyNthFrame', 1));
  const maxFrames = requireAtLeast('maxFrames', argNumber(args, 'maxFrames', 300));
  const maxWidth = optionalAtLeast('maxWidth', argNumber(args, 'maxWidth'));
  const maxHeight = optionalAtLeast('maxHeight', argNumber(args, 'maxHeight'));
  const durationMs = optionalAtLeast('durationMs', argNumber(args, 'durationMs'));
  const frameRate = argNumber(args, 'frameRate', 24);
  if (!finiteNumber(frameRate) || frameRate < 1 || frameRate > 120) {
    throw invalid('frameRate must be between 1 and 120.');
  }
  const requestedPath = argString(args, 'filePath')?.trim();
  return {
    captureFormat,
    format,
    quality,
    everyNthFrame,
    maxFrames,
    frameRate,
    ...(maxWidth === undefined ? {} : { maxWidth }),
    ...(maxHeight === undefined ? {} : { maxHeight }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(requestedPath === undefined || requestedPath === '' ? {} : { requestedPath }),
  };
}

async function createScreencastSession(page: DevtoolsPage): Promise<DevtoolsCdpSession> {
  try {
    return await page.createCDPSession();
  } catch (error) {
    throw new ToolError('CONNECTION', 'Failed to create a persistent CDP session.', {
      cause: error instanceof Error ? error : undefined,
    });
  }
}

function scheduleScreencastStop(
  ctx: DevtoolsContext,
  id: string,
  runtime: ScreencastRuntime,
  durationMs: number | undefined,
): void {
  if (durationMs === undefined) return;
  runtime.timer = setTimeout(() => {
    void finishScreencast(ctx, id, runtime).catch(() => undefined);
  }, durationMs);
  runtime.timer.unref?.();
}

async function startMp4Screencast(
  ctx: DevtoolsContext,
  session: DevtoolsCdpSession,
  id: string,
  options: ScreencastStartOptions,
): Promise<Record<string, unknown>> {
  const runtime: Mp4ScreencastRuntime = {
    kind: 'mp4',
    session,
    startedAt: Date.now(),
    frameRate: options.frameRate,
    ...(options.requestedPath === undefined ? {} : { requestedPath: options.requestedPath }),
  };
  const params: Record<string, unknown> = { frameRate: options.frameRate };
  if (options.maxWidth !== undefined) params.maxWidth = options.maxWidth;
  if (options.maxHeight !== undefined) params.maxHeight = options.maxHeight;
  try {
    const started = asRecord(await sendCdp(session, 'Page.startScreenRecording', params));
    const streamHandle = readString(started, 'stream');
    if (streamHandle !== undefined) runtime.streamHandle = streamHandle;
  } catch (error) {
    await session.detach().catch(() => undefined);
    throw error;
  }
  sliceState(ctx.state).runtimes.set(id, runtime);
  scheduleScreencastStop(ctx, id, runtime, options.durationMs);
  return {
    recordingId: id,
    captureFormat: 'mp4',
    frameRate: options.frameRate,
    ...(options.requestedPath === undefined ? {} : { filePath: options.requestedPath }),
  };
}

function attachFrameListener(
  ctx: DevtoolsContext,
  session: DevtoolsCdpSession,
  id: string,
): (payload: unknown) => void {
  return (payload) => {
    const active = sliceState(ctx.state).runtimes.get(id);
    const frameSessionId = readNumber(payload, 'sessionId');
    if (frameSessionId !== undefined) {
      void session
        .send('Page.screencastFrameAck', { sessionId: frameSessionId })
        .catch(() => undefined);
    }
    const data = readString(payload, 'data');
    const recording = ctx.state.screencasts.get(id);
    if (
      active === undefined ||
      active.kind !== 'frames' ||
      active.completion !== undefined ||
      recording === undefined
    ) {
      return;
    }
    if (data === undefined) return;
    recording.frames.push(data);
    if (recording.frames.length >= active.maxFrames) {
      void finishScreencast(ctx, id, active).catch(() => undefined);
    }
  };
}

async function startFramesScreencast(
  ctx: DevtoolsContext,
  session: DevtoolsCdpSession,
  page: DevtoolsPage,
  id: string,
  options: ScreencastStartOptions,
): Promise<Record<string, unknown>> {
  const runtime: FramesScreencastRuntime = {
    kind: 'frames',
    session,
    format: options.format,
    maxFrames: options.maxFrames,
    startedAt: Date.now(),
  };
  const listener = attachFrameListener(ctx, session, id);

  ctx.state.screencasts.set(id, {
    id,
    pageUrl: page.url(),
    startedAt: runtime.startedAt,
    frames: [],
    listener,
  });
  sliceState(ctx.state).runtimes.set(id, runtime);
  session.on('Page.screencastFrame', listener);

  const params: Record<string, unknown> = {
    format: options.format,
    quality: options.quality,
    everyNthFrame: options.everyNthFrame,
  };
  if (options.maxWidth !== undefined) params.maxWidth = options.maxWidth;
  if (options.maxHeight !== undefined) params.maxHeight = options.maxHeight;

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

  scheduleScreencastStop(ctx, id, runtime, options.durationMs);
  return {
    recordingId: id,
    captureFormat: 'frames',
    format: options.format,
    maxFrames: options.maxFrames,
  };
}

export async function handleDevtoolsScreencastStart(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const options = parseScreencastStartOptions(args);
    const page = await requirePage(ctx);
    const session = await createScreencastSession(page);
    const id = newRecordingId(ctx.state);
    if (options.captureFormat === 'mp4') {
      return startMp4Screencast(ctx, session, id, options);
    }
    return startFramesScreencast(ctx, session, page, id, options);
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
        return summarizeRecording(requestedId, result);
      }
      const completed = sliced.completed.get(requestedId);
      if (completed !== undefined) {
        return summarizeRecording(requestedId, completed);
      }
      throw new ToolError('NOT_FOUND', `No screencast recording "${requestedId}" is active.`, {
        details: { recordingId: requestedId },
      });
    }

    const recordings: Array<Record<string, unknown>> = [];
    for (const [id, runtime] of sliced.runtimes) {
      const result = await finishScreencast(ctx, id, runtime);
      recordings.push(summarizeRecording(id, result));
    }
    return { stopped: recordings.length, recordings };
  });
}
