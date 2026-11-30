/**
 * Debugger logpoints and CDP screenshots.
 *
 * Logpoints are conditional breakpoints whose condition logs and returns
 * `false`, so the pause is skipped. Breakpoints live on a persistent per-page
 * Debugger session: detaching would silently drop every installed breakpoint.
 *
 * Screenshots use an ephemeral session (detached in `finally`) and persist the
 * raw image next to the other capture artifacts.
 */

import { ToolError } from '@errors/ToolError';
import { resolveArtifactPath, writeArtifactContent } from '@utils/artifacts';
import { getSafeOutputRoots } from '@utils/outputPaths';
import { writeOutputFile } from '@utils/safeOutput';
import { argBool, argEnum, argNumber, argString } from '@server/domains/shared/parse-args';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import type { ToolArgs, ToolResponse } from '@server/types';
import type { DevtoolsCdpSession, DevtoolsContext, DevtoolsDeps, DevtoolsPage } from '../cdp';
import { asArray, asRecord, cdpError, readNumber, readString, withSession } from '../cdp';

const SCREENSHOT_FORMATS = new Set(['png', 'jpeg', 'webp'] as const);
const SCREENSHOT_DIR = 'artifacts/devtools-screenshots/captures';

/** Sessions on which `Debugger.enable` already ran; re-enabling is redundant. */
const debuggerEnabled = new WeakSet<DevtoolsCdpSession>();

interface LogpointFailure {
  readonly index: number;
  readonly error: string;
}

type ScreenshotMode = 'uid' | 'fullPage' | 'viewport';

interface ScreenshotClip {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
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

async function acquireLogpointSession(
  ctx: DevtoolsContext,
  page: DevtoolsPage,
): Promise<DevtoolsCdpSession> {
  const existing = ctx.state.logpointSessions.get(page);
  if (existing !== undefined) return existing;
  let session: DevtoolsCdpSession;
  try {
    session = await page.createCDPSession();
  } catch (error) {
    throw new ToolError('CONNECTION', 'Failed to create a CDP session for the active page.', {
      cause: error instanceof Error ? error : undefined,
    });
  }
  ctx.state.logpointSessions.set(page, session);
  return session;
}

/**
 * Logpoint output is only delivered to the debugging session (not to the
 * monitor's Runtime listener), so condition calls are tagged with this marker
 * and forwarded into the shared console buffer. The tag also lets the listener
 * ignore ordinary page console events duplicated onto this session.
 */
const LOGPOINT_MARKER = '__jshook_logpoint__';
const logpointConsoleAttached = new WeakSet<DevtoolsCdpSession>();

function remoteObjectText(value: unknown): string {
  const record = asRecord(value);
  const raw = record['value'];
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'bigint') {
    return String(raw);
  }
  if (raw !== undefined && raw !== null) return String(raw);
  const description = record['description'];
  if (typeof description === 'string') return description;
  const type = record['type'];
  return typeof type === 'string' ? `[${type}]` : '';
}

function attachLogpointConsole(session: DevtoolsCdpSession, deps: DevtoolsDeps): void {
  if (logpointConsoleAttached.has(session)) return;
  logpointConsoleAttached.add(session);
  session.on('Runtime.consoleAPICalled', (payload) => {
    const event = asRecord(payload);
    const args = asArray(event['args']);
    const first = args[0] === undefined ? undefined : asRecord(args[0]);
    if (first === undefined || first['value'] !== LOGPOINT_MARKER) return;
    const rest = args.slice(1);
    deps.recordConsoleMessage?.({
      type: 'log',
      text: rest.map(remoteObjectText).join(' '),
      timestamp: readNumber(event, 'timestamp') ?? Date.now(),
      args: rest,
    });
  });
}

/**
 * Convert one user logpoint into `Debugger.setBreakpointByUrl` params.
 *
 * Lines and columns are 1-based in the tool schema and 0-based in CDP. The
 * condition logs the marker plus the expression and always returns false, so
 * the breakpoint never pauses: the trailing `, false` makes the condition
 * harmless and execution resumes immediately.
 */
function parseLogpoint(raw: unknown): Record<string, unknown> {
  const entry = asRecord(raw);
  const url = typeof entry.url === 'string' && entry.url.trim() !== '' ? entry.url : undefined;
  const urlRegex =
    typeof entry.urlRegex === 'string' && entry.urlRegex.trim() !== '' ? entry.urlRegex : undefined;
  if ((url === undefined) === (urlRegex === undefined)) {
    throw new ToolError('VALIDATION', 'Each logpoint needs exactly one of "url" or "urlRegex".');
  }

  const lineNumber = entry.lineNumber;
  if (typeof lineNumber !== 'number' || !Number.isInteger(lineNumber) || lineNumber < 1) {
    throw new ToolError('VALIDATION', 'lineNumber must be a 1-based integer.');
  }

  const rawColumn = entry.columnNumber;
  let columnNumber: number | undefined;
  if (rawColumn !== undefined && rawColumn !== null) {
    if (typeof rawColumn !== 'number' || !Number.isInteger(rawColumn) || rawColumn < 1) {
      throw new ToolError('VALIDATION', 'columnNumber must be a 1-based integer.');
    }
    columnNumber = rawColumn;
  }

  const expression = entry.expression;
  if (typeof expression !== 'string' || expression.trim() === '') {
    throw new ToolError('VALIDATION', 'expression must be a non-empty string.');
  }

  return {
    ...(url !== undefined ? { url } : { urlRegex }),
    lineNumber: lineNumber - 1,
    ...(columnNumber !== undefined ? { columnNumber: columnNumber - 1 } : {}),
    condition: `console.log(${JSON.stringify(LOGPOINT_MARKER)}, ${expression}), false`,
  };
}

export async function handleDevtoolsSetLogpoints(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const entries = args.logpoints;
    if (!Array.isArray(entries)) {
      throw new ToolError('VALIDATION', 'logpoints must be an array of logpoint objects.');
    }

    const page = await requirePage(ctx);
    const session = await acquireLogpointSession(ctx, page);
    const applied: string[] = [];
    const failed: LogpointFailure[] = [];

    try {
      if (!debuggerEnabled.has(session)) {
        await sendCdp(session, 'Debugger.enable');
        // Logpoint console output is delivered only to this session; Runtime
        // must be enabled here for Runtime.consoleAPICalled to fire.
        await sendCdp(session, 'Runtime.enable');
        debuggerEnabled.add(session);
      }
      attachLogpointConsole(session, ctx.deps);

      const previous = ctx.state.logpointBreakpoints.get(page) ?? [];
      ctx.state.logpointBreakpoints.delete(page);
      for (const breakpointId of previous) {
        // A stale id (navigation, debugger reset) is not actionable; the whole
        // set is replaced anyway.
        await sendCdp(session, 'Debugger.removeBreakpoint', { breakpointId }).catch(
          () => undefined,
        );
      }

      for (let index = 0; index < entries.length; index += 1) {
        try {
          const params = parseLogpoint(entries[index]);
          const result = asRecord(await sendCdp(session, 'Debugger.setBreakpointByUrl', params));
          const breakpointId = readString(result, 'breakpointId');
          if (breakpointId === undefined || breakpointId === '') {
            throw new ToolError('RUNTIME', 'CDP did not return a breakpoint id.');
          }
          applied.push(breakpointId);
        } catch (error) {
          // One bad entry must not discard the logpoints that did apply.
          failed.push({
            index,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      // Session-level failure (Debugger unavailable, dead page): drop the
      // session so the next call reconnects instead of reusing a broken one.
      ctx.state.logpointSessions.delete(page);
      await session.detach().catch(() => undefined);
      throw error;
    }

    ctx.state.logpointBreakpoints.set(page, applied);
    return {
      total: entries.length,
      applied: applied.length,
      failed,
      breakpointIds: applied,
    };
  });
}

function contentClip(value: unknown): ScreenshotClip {
  const quad = asArray(value);
  const numbers = quad.map((entry) =>
    typeof entry === 'number' && Number.isFinite(entry) ? entry : Number.NaN,
  );
  if (numbers.length !== 8 || numbers.some((entry) => Number.isNaN(entry))) {
    throw new ToolError('RUNTIME', 'CDP returned an unexpected box model for the requested uid.');
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < numbers.length; index += 2) {
    const x = numbers[index];
    const y = numbers[index + 1];
    if (x === undefined || y === undefined) {
      throw new ToolError('RUNTIME', 'CDP returned an unexpected box model for the requested uid.');
    }
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }

  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY, scale: 1 };
}

function readSize(value: unknown): { width: number; height: number } | undefined {
  const width = readNumber(value, 'width');
  const height = readNumber(value, 'height');
  return width === undefined || height === undefined ? undefined : { width, height };
}

export async function handleDevtoolsScreenshot(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const format = argEnum(args, 'format', SCREENSHOT_FORMATS, 'png');
    const fullPage = argBool(args, 'fullPage', false);
    const omitBackground = argBool(args, 'omitBackground', false);
    const requestedUid = argString(args, 'uid')?.trim();
    const uid = requestedUid !== undefined && requestedUid !== '' ? requestedUid : undefined;
    const requestedPath = argString(args, 'filePath')?.trim();
    const filePath =
      requestedPath === undefined || requestedPath === '' ? undefined : requestedPath;

    const quality = argNumber(args, 'quality');
    if (quality !== undefined && (!Number.isFinite(quality) || quality < 0 || quality > 100)) {
      throw new ToolError('VALIDATION', 'quality must be between 0 and 100.');
    }

    return withSession(ctx.deps, async (session, page) => {
      let clip: ScreenshotClip | undefined;
      let mode: ScreenshotMode;
      let width: number;
      let height: number;

      if (uid !== undefined) {
        mode = 'uid';
        const backendNodeId = ctx.state.uidMaps.get(page)?.get(uid);
        if (backendNodeId === undefined) {
          throw new ToolError(
            'NOT_FOUND',
            `Accessibility uid "${uid}" is not known on this page.`,
            {
              details: { uid },
            },
          );
        }
        await sendCdp(session, 'DOM.enable');
        const model = asRecord(
          asRecord(await sendCdp(session, 'DOM.getBoxModel', { backendNodeId })).model,
        );
        clip = contentClip(model.content);
        width = clip.width;
        height = clip.height;
      } else {
        if (fullPage) await sendCdp(session, 'Page.enable');
        const metrics = asRecord(await sendCdp(session, 'Page.getLayoutMetrics'));
        if (fullPage) {
          mode = 'fullPage';
          const size = readSize(metrics.cssContentSize) ?? readSize(metrics.contentSize);
          if (size === undefined) {
            throw new ToolError('RUNTIME', 'CDP did not report the page content size.');
          }
          clip = { x: 0, y: 0, width: size.width, height: size.height, scale: 1 };
          width = size.width;
          height = size.height;
        } else {
          mode = 'viewport';
          const viewport = asRecord(metrics.cssLayoutViewport);
          const layoutViewport = asRecord(metrics.layoutViewport);
          width =
            readNumber(viewport, 'clientWidth') ?? readNumber(layoutViewport, 'clientWidth') ?? 0;
          height =
            readNumber(viewport, 'clientHeight') ?? readNumber(layoutViewport, 'clientHeight') ?? 0;
        }
      }

      const params: Record<string, unknown> = { format };
      // PNG is lossless; jpeg and webp honour the quality knob.
      if (format !== 'png' && quality !== undefined) params.quality = quality;
      if (clip !== undefined) params.clip = clip;
      if (fullPage) params.captureBeyondViewport = true;
      // JPEG has no alpha channel, so Chrome/Puppeteer ignore transparency there.
      if (omitBackground && format !== 'jpeg') params.omitBackground = true;

      const data = readString(await sendCdp(session, 'Page.captureScreenshot', params), 'data');
      if (data === undefined || data === '') {
        throw new ToolError('RUNTIME', 'CDP returned an empty screenshot payload.');
      }

      const bytes = Buffer.from(data, 'base64');
      if (filePath !== undefined) {
        let absolutePath: string;
        try {
          absolutePath = await writeOutputFile(filePath, bytes, {
            allowedRoots: getSafeOutputRoots(),
            allowedRootsDescription: 'project root or system temp directory',
          });
        } catch (error) {
          throw new ToolError(
            'RUNTIME',
            `Failed to write screenshot to "${filePath}": ${
              error instanceof Error ? error.message : String(error)
            }`,
            { cause: error instanceof Error ? error : undefined },
          );
        }
        return { filePath: absolutePath, sizeBytes: bytes.byteLength, format, mode, width, height };
      }

      const { absolutePath, displayPath } = await resolveArtifactPath({
        category: 'captures',
        toolName: 'devtools_screenshot',
        customDir: SCREENSHOT_DIR,
        ext: format,
      });
      await writeArtifactContent(absolutePath, bytes, {
        encrypt: false,
        category: 'captures',
      });

      return { artifact: displayPath, format, mode, width, height };
    });
  });
}
