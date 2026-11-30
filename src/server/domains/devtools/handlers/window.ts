/**
 * Real browser-window resizing.
 *
 * `devtools_resize_page` changes the actual OS window through the page's CDP
 * session (Browser.getWindowForTarget / setWindowBounds), then reads the
 * resulting window bounds and layout viewport back. It deliberately
 * does not fall back to Emulation.setDeviceMetricsOverride: an emulated
 * viewport would report a size the window does not actually have.
 */

import { ToolError } from '@errors/ToolError';
import { argEnum, argNumberRequired } from '@server/domains/shared/parse-args';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import type { ToolArgs, ToolResponse } from '@server/types';
import type { DevtoolsCdpSession, DevtoolsContext } from '../cdp';
import { asRecord, cdpError, readNumber, readString } from '../cdp';

const WINDOW_STATES = new Set(['normal', 'maximized', 'fullscreen'] as const);
type WindowState = 'normal' | 'maximized' | 'fullscreen';

/** Window states where Chrome rejects width/height in the same bounds object. */
const WINDOW_STATE_BOUNDS: Readonly<Record<WindowState, 'state' | 'size'>> = {
  normal: 'size',
  maximized: 'state',
  fullscreen: 'state',
};

function readDimension(args: ToolArgs, key: 'width' | 'height'): number {
  const value = argNumberRequired(args, key);
  if (!Number.isInteger(value) || value < 1 || value > 10000) {
    throw new ToolError('VALIDATION', `"${key}" must be an integer between 1 and 10000.`);
  }
  return value;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Chrome applies window bounds asynchronously; the first layout metrics read
 * can still describe the old viewport. Poll until the viewport changes or the
 * budget expires, then return the freshest metrics.
 */
async function readSettledLayoutMetrics(
  session: DevtoolsCdpSession,
): Promise<Record<string, unknown>> {
  const read = async (): Promise<Record<string, unknown>> =>
    asRecord(await sendCdp(session, 'Page.getLayoutMetrics'));
  const initial = await read();
  let latest = initial;
  const initialWidth = readNumber(asRecord(initial.cssLayoutViewport), 'clientWidth');
  const initialHeight = readNumber(asRecord(initial.cssLayoutViewport), 'clientHeight');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await delay(25);
    latest = await read();
    const width = readNumber(asRecord(latest.cssLayoutViewport), 'clientWidth');
    const height = readNumber(asRecord(latest.cssLayoutViewport), 'clientHeight');
    if (width !== initialWidth || height !== initialHeight) break;
  }
  return latest;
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

export async function handleDevtoolsResizePage(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const width = readDimension(args, 'width');
    const height = readDimension(args, 'height');
    const windowState = argEnum(args, 'windowState', WINDOW_STATES);

    const page = await ctx.deps.getPage().catch((error: unknown) => {
      throw new ToolError('PREREQUISITE', 'No active browser page is available.', {
        cause: error instanceof Error ? error : undefined,
      });
    });

    // The page target session can address Browser.getWindowForTarget without a
    // targetId; a browser-target session cannot, because it has no web contents.
    const session = await page.createCDPSession().catch((error: unknown) => {
      throw new ToolError('PREREQUISITE', 'Cannot resize page: failed to create a CDP session.', {
        cause: error instanceof Error ? error : undefined,
      });
    });

    try {
      const windowInfo = asRecord(await sendCdp(session, 'Browser.getWindowForTarget'));
      const windowId = readNumber(windowInfo, 'windowId');
      if (windowId === undefined) {
        throw new ToolError('RUNTIME', 'Browser.getWindowForTarget returned no windowId.');
      }

      // Chrome rejects width/height combined with maximized/fullscreen.
      const bounds: Record<string, unknown> =
        windowState !== undefined && WINDOW_STATE_BOUNDS[windowState] === 'state'
          ? { windowState }
          : {
              width,
              height,
              ...(windowState === undefined ? {} : { windowState }),
            };
      await sendCdp(session, 'Browser.setWindowBounds', { windowId, bounds });

      const readback = asRecord(await sendCdp(session, 'Browser.getWindowBounds', { windowId }));
      const finalBounds = asRecord(readback['bounds']);

      const metrics = await readSettledLayoutMetrics(session);
      const viewport = asRecord(metrics.cssLayoutViewport);
      const layoutViewport = asRecord(metrics.layoutViewport);

      return {
        resized: true,
        windowId,
        requested: {
          width,
          height,
          ...(windowState === undefined ? {} : { windowState }),
        },
        windowState: readString(finalBounds, 'windowState') ?? windowState ?? 'normal',
        width: readNumber(finalBounds, 'width') ?? width,
        height: readNumber(finalBounds, 'height') ?? height,
        viewport: {
          width:
            readNumber(viewport, 'clientWidth') ?? readNumber(layoutViewport, 'clientWidth') ?? 0,
          height:
            readNumber(viewport, 'clientHeight') ?? readNumber(layoutViewport, 'clientHeight') ?? 0,
        },
      };
    } finally {
      await session.detach().catch(() => undefined);
    }
  });
}
