import type { PageController } from '@server/domains/shared/modules/collector';
import type { FrameResolveOptions } from '@modules/collector/PageController';
import type { DetailedDataManager } from '@utils/DetailedDataManager';
import { resolveScreenshotOutputPath } from '@utils/outputPaths';
import { PAGE_EVAL_MAX_SIZE_BYTES, PAGE_OPERATION_TIMEOUT_MS } from '@src/constants/browser';
import {
  argString,
  argNumber,
  argBool,
  argObject,
  argStringArray,
} from '@server/domains/shared/parse-args';
import { applyEvaluationPostFilters } from '@server/domains/browser/handlers/evaluation-utils';
import { R } from '@server/domains/shared/ResponseBuilder';
import type { ToolResponse } from '@server/domains/shared/ResponseBuilder';
import { transformCodeForCamoufox } from '@server/domains/browser/handlers/safe-code-transform';

interface CamoufoxElementLike {
  screenshot(options: { path?: string; type?: 'png' | 'jpeg'; quality?: number }): Promise<Buffer>;
}

interface CamoufoxEvaluateContextLike {
  evaluate<Result>(pageFunction: () => Result | Promise<Result>): Promise<Result>;
  evaluate<Arg, Result>(
    pageFunction: (arg: Arg) => Result | Promise<Result>,
    arg: Arg,
  ): Promise<Result>;
}

interface CamoufoxFrameLike extends CamoufoxEvaluateContextLike {
  url(): string;
}

interface CamoufoxPageLike extends CamoufoxEvaluateContextLike {
  $(selector: string): Promise<CamoufoxElementLike | null>;
  screenshot(options: {
    path?: string;
    type?: 'png' | 'jpeg';
    quality?: number;
    fullPage?: boolean;
  }): Promise<Buffer>;
  waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>;
  frames(): CamoufoxFrameLike[];
  mainFrame(): CamoufoxFrameLike;
}

interface PageEvaluationHandlersDeps {
  pageController: PageController;
  detailedDataManager: DetailedDataManager;
  getActiveDriver: () => 'chrome' | 'camoufox';
  getCamoufoxPage: () => Promise<unknown>;
  /** Resolve the session-scoped tab registry for response identity metadata. */
  getTabRegistry?: () => {
    getCurrentTabInfo: (driver: 'chrome' | 'camoufox') => {
      currentPageId: string | null;
      currentIndex: number | null;
      url: string | null;
      title: string | null;
      aliases: Array<{ alias: string; pageId: string; index: number | null; stale: boolean }>;
      staleAliases: string[];
    };
  };
}

type ScreenshotClip = { x: number; y: number; width: number; height: number };

type ScreenshotViewport = {
  width: number;
  height: number;
  deviceScaleFactor?: number;
  isMobile?: boolean;
  hasTouch?: boolean;
};

export class PageEvaluationHandlers {
  private deps: PageEvaluationHandlersDeps;
  constructor(deps: PageEvaluationHandlersDeps) {
    this.deps = deps;
  }

  private getScreenshotTabIdentity() {
    try {
      const info = this.deps.getTabRegistry?.().getCurrentTabInfo(this.deps.getActiveDriver());
      if (!info) return null;
      return {
        driver: this.deps.getActiveDriver(),
        pageId: info.currentPageId,
        index: info.currentIndex,
        url: info.url,
        title: info.title,
        aliases: info.aliases,
        staleAliases: info.staleAliases,
      };
    } catch {
      // Screenshot metadata is best effort and must never mask a successful capture.
      return null;
    }
  }

  private async getScreenshotViewport(page?: unknown): Promise<ScreenshotViewport | null> {
    if (!page || typeof page !== 'object') return null;

    const candidate = page as {
      viewport?: () => ScreenshotViewport | null | Promise<ScreenshotViewport | null>;
      viewportSize?: () => ScreenshotViewport | null | Promise<ScreenshotViewport | null>;
    };

    for (const method of [candidate.viewport, candidate.viewportSize]) {
      if (typeof method !== 'function') continue;
      try {
        const viewport = await method.call(page);
        if (
          viewport &&
          Number.isFinite(viewport.width) &&
          Number.isFinite(viewport.height) &&
          viewport.width > 0 &&
          viewport.height > 0
        ) {
          return viewport;
        }
      } catch {
        // A detached page can reject viewport reads after the image is captured.
      }
    }
    return null;
  }

  private async getChromeScreenshotViewport(): Promise<ScreenshotViewport | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 300);
      });
      const page = await Promise.race([this.deps.pageController.getPage(), timeout]);
      return await this.getScreenshotViewport(page);
    } catch {
      // Viewport enrichment is best effort. A detached or slow page must not
      // turn a completed screenshot into a failed tool call.
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private buildScreenshotCaptureMetadata(options: {
    type: 'png' | 'jpeg';
    quality?: number;
    selector?: string;
    clip?: ScreenshotClip;
    fullPage: boolean;
    size: number;
    pathRewritten?: boolean;
    viewport?: ScreenshotViewport | null;
    mode?: 'viewport' | 'fullPage' | 'clip' | 'element' | 'batch';
  }) {
    const mode =
      options.mode ??
      (options.selector
        ? 'element'
        : options.clip
          ? 'clip'
          : options.fullPage
            ? 'fullPage'
            : 'viewport');
    return {
      mode,
      format: options.type,
      quality: options.quality ?? null,
      fullPage: options.fullPage,
      selector: options.selector || null,
      clip: options.clip || null,
      viewport: options.viewport || null,
      size: options.size,
      pathRewritten: options.pathRewritten ?? false,
      capturedAt: new Date().toISOString(),
    };
  }

  private resolveEvaluationSource(args: Record<string, unknown>): string | null {
    const code =
      argString(args, 'script', '') ||
      argString(args, 'code', '') ||
      argString(args, 'expression', '');

    return code.trim() ? code : null;
  }

  private async getCamoufoxEvaluationContext(
    frameOptions?: FrameResolveOptions,
  ): Promise<CamoufoxEvaluateContextLike> {
    const page = (await this.deps.getCamoufoxPage()) as CamoufoxPageLike;
    if (!frameOptions?.frameUrl && !frameOptions?.frameSelector) {
      return page;
    }
    return (await this.deps.pageController.resolveFrame(
      page as any,
      frameOptions,
    )) as unknown as CamoufoxEvaluateContextLike;
  }

  async handlePageEvaluate(args: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const code = this.resolveEvaluationSource(args);
      const autoSummarize = argBool(args, 'autoSummarize', true);
      const maxSize = argNumber(args, 'maxSize', PAGE_EVAL_MAX_SIZE_BYTES);
      const fieldFilterArg = argStringArray(args, 'fieldFilter');
      const doStripBase64 = argBool(args, 'stripBase64', false);
      const frameUrl = argString(args, 'frameUrl');
      const frameSelector = argString(args, 'frameSelector');

      if (!code) {
        return R.fail('code, script, or expression is required').build();
      }

      const frameOptions: FrameResolveOptions | undefined =
        frameUrl || frameSelector
          ? { frameUrl: frameUrl || undefined, frameSelector: frameSelector || undefined }
          : undefined;

      if (this.deps.getActiveDriver() === 'camoufox') {
        const context = await this.getCamoufoxEvaluationContext(frameOptions);

        // SECURITY: Use safe code transformation instead of new Function()
        // This prevents code injection attacks (CRIT-01)
        const { evaluateFunction } = transformCodeForCamoufox({ code });

        const result = await context.evaluate(evaluateFunction as () => unknown);
        const processedResult = await applyEvaluationPostFilters(
          result,
          this.deps.detailedDataManager,
          {
            autoSummarize,
            maxSize,
            fieldFilter: fieldFilterArg ?? undefined,
            stripBase64: doStripBase64,
          },
        );
        return R.ok().build({
          driver: 'camoufox',
          ...(frameOptions ? { frame: frameOptions } : {}),
          result: processedResult,
        });
      }

      const result = frameOptions
        ? await this.deps.pageController.evaluate(code, frameOptions)
        : await this.deps.pageController.evaluate(code);

      const processedResult = await applyEvaluationPostFilters(
        result,
        this.deps.detailedDataManager,
        {
          autoSummarize,
          maxSize,
          fieldFilter: fieldFilterArg ?? undefined,
          stripBase64: doStripBase64,
        },
      );

      return R.ok().build({
        ...(frameOptions ? { frame: frameOptions } : {}),
        result: processedResult,
      });
    } catch (e) {
      return R.fail(e).build();
    }
  }

  async handlePageScreenshot(args: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const requestedPath = argString(args, 'path');
      const type = argString(args, 'type', 'png') as 'png' | 'jpeg';
      const quality = argNumber(args, 'quality');
      const fullPage = argBool(args, 'fullPage', false);
      const clipArg = argObject(args, 'clip') as
        | { x: number; y: number; width: number; height: number }
        | undefined;

      const selectors = normalizeScreenshotSelectors(args.selector);

      // ── Batch mode: multiple selectors ──
      if (selectors.length > 1) {
        return this.screenshotBatch(selectors, requestedPath, type, quality);
      }

      // ── Single-selector / clip / full-page ──
      const selector = selectors[0] ?? '';

      const { absolutePath, displayPath, pathRewritten } = await resolveScreenshotOutputPath({
        requestedPath,
        type,
        fallbackName: selector ? 'element' : clipArg ? 'region' : 'page',
        fallbackDir: 'screenshots/manual',
      });

      if (this.deps.getActiveDriver() === 'camoufox') {
        const page = (await this.deps.getCamoufoxPage()) as CamoufoxPageLike;
        let buffer: Buffer | undefined;
        let viewport: ScreenshotViewport | null = null;
        if (selector) {
          const element = await page.$(selector);
          if (!element) {
            return R.fail(`Element not found: ${selector}`).build();
          }
          buffer = await element.screenshot({ path: absolutePath, type, quality });
          viewport = await this.getScreenshotViewport(page);
        } else {
          // Camoufox page.screenshot doesn't expose clip natively; pass what we can
          buffer = await page.screenshot({
            path: absolutePath,
            type,
            quality,
            fullPage: clipArg ? false : fullPage,
          });
          viewport = await this.getScreenshotViewport(page);
        }
        const size = buffer?.length ?? 0;
        return R.ok().build({
          driver: 'camoufox',
          selector: selector || undefined,
          clip: clipArg || undefined,
          message: `Screenshot taken: ${displayPath}`,
          path: displayPath,
          pathRewritten,
          size,
          tab: this.getScreenshotTabIdentity(),
          capture: this.buildScreenshotCaptureMetadata({
            type,
            quality,
            selector: selector || undefined,
            clip: clipArg,
            fullPage: Boolean(fullPage && !clipArg && !selector),
            size,
            pathRewritten,
            viewport,
          }),
        });
      }

      let buffer: Buffer;
      let viewport: ScreenshotViewport | null = null;
      if (selector) {
        const page = await this.deps.pageController.getPage();
        const element = await page.$(selector);
        if (!element) {
          return R.fail(`Element not found: ${selector}`).build();
        }
        buffer = (await element.screenshot({ path: absolutePath, type, quality })) as Buffer;
        viewport = await this.getScreenshotViewport(page);
      } else {
        buffer = await this.deps.pageController.screenshot({
          path: absolutePath,
          type,
          quality,
          fullPage: clipArg ? false : fullPage,
          clip: clipArg,
        });
        viewport = await this.getChromeScreenshotViewport();
      }

      return R.ok().build({
        selector: selector || undefined,
        clip: clipArg || undefined,
        message: `Screenshot taken: ${displayPath}`,
        path: displayPath,
        pathRewritten,
        size: buffer.length,
        tab: this.getScreenshotTabIdentity(),
        capture: this.buildScreenshotCaptureMetadata({
          type,
          quality,
          selector: selector || undefined,
          clip: clipArg,
          fullPage: Boolean(fullPage && !clipArg && !selector),
          size: buffer.length,
          pathRewritten,
          viewport,
        }),
      });
    } catch (e) {
      return R.fail(e).build();
    }
  }

  /** Take one screenshot per selector and return all results. */
  private async screenshotBatch(
    selectors: string[],
    requestedPath: string | undefined,
    type: 'png' | 'jpeg',
    quality: number | undefined,
  ): Promise<ToolResponse> {
    const isCamoufox = this.deps.getActiveDriver() === 'camoufox';
    const results: {
      selector: string;
      success: boolean;
      path?: string;
      size?: number;
      error?: string;
    }[] = [];

    for (const selector of selectors) {
      const { absolutePath, displayPath } = await resolveScreenshotOutputPath({
        requestedPath: requestedPath
          ? requestedPath.replace(/(\.\w+)$/, `-${selector.replace(/[^a-zA-Z0-9]/g, '_')}$1`)
          : undefined,
        type,
        fallbackName: `element-${selector.replace(/[^a-zA-Z0-9]/g, '_')}`,
        fallbackDir: 'screenshots/manual',
      });

      try {
        let size = 0;
        if (isCamoufox) {
          const page = (await this.deps.getCamoufoxPage()) as CamoufoxPageLike;
          const element = await page.$(selector);
          if (!element) {
            results.push({ selector, success: false, error: `Element not found: ${selector}` });
            continue;
          }
          const buf = await element.screenshot({ path: absolutePath, type, quality });
          size = buf?.length ?? 0;
        } else {
          const page = await this.deps.pageController.getPage();
          const element = await page.$(selector);
          if (!element) {
            results.push({ selector, success: false, error: `Element not found: ${selector}` });
            continue;
          }
          const buf = (await element.screenshot({ path: absolutePath, type, quality })) as Buffer;
          size = buf.length;
        }
        results.push({ selector, success: true, path: displayPath, size });
      } catch (err) {
        results.push({ selector, success: false, error: String(err) });
      }
    }

    return R.ok().build({
      mode: 'batch',
      total: selectors.length,
      succeeded: results.filter((r) => r.success).length,
      results,
      tab: this.getScreenshotTabIdentity(),
      capture: this.buildScreenshotCaptureMetadata({
        type,
        quality,
        fullPage: false,
        size: results.reduce((total, result) => total + (result.size ?? 0), 0),
        pathRewritten: false,
        mode: 'batch',
      }),
    });
  }

  async handlePageInjectScript(args: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const script = argString(args, 'script', '');

      await this.deps.pageController.injectScript(script);

      return R.ok().build({
        message: 'Script injected',
      });
    } catch (e) {
      return R.fail(e).build();
    }
  }

  async handlePageWaitForSelector(args: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const selector = argString(args, 'selector', '');
      const timeout = argNumber(args, 'timeout');

      if (this.deps.getActiveDriver() === 'camoufox') {
        const page = (await this.deps.getCamoufoxPage()) as CamoufoxPageLike;

        try {
          await page.waitForSelector(selector, { timeout: timeout || PAGE_OPERATION_TIMEOUT_MS });

          const element = await page.evaluate((sel: string) => {
            const el = document.querySelector(sel);
            if (!el) return null;

            return {
              tagName: el.tagName.toLowerCase(),
              id: el.id || undefined,
              className: el.className || undefined,
              textContent: el.textContent?.trim().substring(0, 100) || undefined,
              attributes: Array.from(el.attributes).reduce(
                (acc, attr) => {
                  acc[attr.name] = attr.value;
                  return acc;
                },
                {} as Record<string, string>,
              ),
            };
          }, selector);

          return R.ok().build({
            driver: 'camoufox',
            element,
            message: `Selector appeared: ${selector}`,
          });
        } catch {
          return R.fail(`Timeout waiting for selector: ${selector}`).build({ driver: 'camoufox' });
        }
      }

      const result = await this.deps.pageController.waitForSelector(selector, timeout);
      // Chrome 控制器通过返回值报告超时，需同步设置 MCP 错误标记。
      if (!result.success) {
        return R.fail(result.message).build();
      }
      return R.ok().build(result);
    } catch (e) {
      return R.fail(e).build();
    }
  }
}

/** Normalise the `selector` argument (string | string[] | undefined); drops
 * empty entries and the "all" alias. */
function normalizeScreenshotSelectors(rawSelector: unknown): string[] {
  const selectors: string[] = [];
  const push = (value: unknown): void => {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (trimmed.length > 0 && trimmed.toLowerCase() !== 'all') selectors.push(trimmed);
  };
  if (Array.isArray(rawSelector)) {
    for (const s of rawSelector) push(s);
  } else if (typeof rawSelector === 'string') {
    push(rawSelector);
  }
  return selectors;
}
