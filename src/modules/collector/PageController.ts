import type { CodeCollector } from '@modules/collector/CodeCollector';
import { logger } from '@utils/logger';
import { checkPageCDPHealth as checkPageCDPHealthShared } from '@modules/collector/PageCDPTimeoutGuard';
import {
  PAGE_FRAME_SELECTOR_TIMEOUT_MS,
  PAGE_NETWORK_IDLE_TIMEOUT_MS,
  PAGE_OPERATION_TIMEOUT_MS,
  PAGE_EVALUATE_TIMEOUT_MS,
  PAGE_CDP_HEALTH_CHECK_TIMEOUT_MS,
} from '@src/constants';
import { writeFile } from 'node:fs/promises';
import {
  PageDialogController,
  type DialogHandlerOptions,
} from '@modules/collector/PageDialogController';
import {
  PageEmulationController,
  type EmulatedDevice,
} from '@modules/collector/PageEmulationController';
import type { Page, Frame, NewDocumentScriptEvaluation } from 'rebrowser-puppeteer-core';
import type { BrowserTargetInfo } from '@modules/browser/BrowserTargetSessionManager.shared';
import {
  toChromeCompatibleWaitUntil,
  type PageNavigationWaitUntil,
} from '@modules/cdp/navigation-wait-until';
import {
  PageStorageController,
  type CookieReadOptions,
  type PageCookie,
} from '@modules/collector/PageStorageController';

export interface FrameResolveOptions {
  /** URL substring to match against frame URLs */
  frameUrl?: string;
  /** CSS selector of the iframe element whose content frame to use */
  frameSelector?: string;
}

export interface NavigationOptions {
  waitUntil?: PageNavigationWaitUntil;
  timeout?: number;
  /** Bypass the browser HTTP cache for reload navigations. */
  ignoreCache?: boolean;
}

export type { CookieReadOptions, PageCookie } from '@modules/collector/PageStorageController';

export type { DialogHandlerOptions } from '@modules/collector/PageDialogController';

export interface ClickOptions {
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  delay?: number;
  offset?: { x: number; y: number };
  timeout?: number;
}

export interface TypeOptions {
  delay?: number;
}

export interface ScrollOptions {
  x?: number;
  y?: number;
}

export interface ScreenshotClip {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotOptions {
  path?: string;
  type?: 'png' | 'jpeg';
  quality?: number;
  fullPage?: boolean;
  clip?: ScreenshotClip;
}

interface WaitForSelectorElement {
  tagName: string;
  id?: string;
  className?: string;
  textContent?: string;
  attributes: Record<string, string>;
}

interface UploadableElementHandle {
  uploadFile: (...filePaths: string[]) => Promise<void>;
}

interface UploadContextLike {
  $(selector: string): Promise<UploadableElementHandle | null>;
}

export class PageController {
  private collector: CodeCollector;
  private readonly storage: PageStorageController;
  private readonly dialog: PageDialogController;
  private readonly emulation: PageEmulationController;
  private pagePersistentScripts = new WeakMap<
    Page,
    Map<string, { source: string; identifier: string }>
  >();

  constructor(collector: CodeCollector) {
    this.collector = collector;
    this.storage = new PageStorageController(collector);
    this.dialog = new PageDialogController(collector);
    this.emulation = new PageEmulationController(collector);
  }

  private getChromeNavigationWaitUntil(
    waitUntil: PageNavigationWaitUntil = 'networkidle',
  ): ReturnType<typeof toChromeCompatibleWaitUntil> {
    return toChromeCompatibleWaitUntil(waitUntil);
  }

  async getBrowser(): Promise<ReturnType<CodeCollector['getBrowser']>> {
    return this.collector.getBrowser();
  }

  hasAttachedTargetSession(): boolean {
    return this.collector.getAttachedTargetSession() !== null;
  }

  getAttachedTargetInfo(): BrowserTargetInfo | null {
    return this.collector.getAttachedTargetInfo();
  }

  async evaluateAttachedTarget<T = unknown>(
    code: string,
    options?: { returnByValue?: boolean; awaitPromise?: boolean },
  ): Promise<T> {
    return (await this.collector.getBrowserTargetSessionManager().evaluate(code, options)) as T;
  }

  async addScriptToAttachedTarget(source: string): Promise<unknown> {
    return await this.collector
      .getBrowserTargetSessionManager()
      .addScriptToEvaluateOnNewDocument(source);
  }

  async addPersistentScriptToManagedTargets(
    source: string,
    options?: { id?: string; targetTypes?: string[]; evaluateNow?: boolean },
  ): Promise<{ identifier: string; appliedTargets: number }> {
    return await this.collector
      .getBrowserTargetSessionManager()
      .registerPersistentScript(source, options);
  }

  async addScriptToPageEvaluateOnNewDocument(
    source: string,
    options?: { id?: string },
  ): Promise<NewDocumentScriptEvaluation | { identifier: string; reused: true }> {
    const page = await this.collector.getActivePage();
    if (!options?.id) {
      return (await evaluateOnNewDocumentWithTimeout(page, source)) as NewDocumentScriptEvaluation;
    }

    const registry = this.getPagePersistentScriptRegistry(page);
    const existing = registry.get(options.id);
    if (existing?.source === source) {
      return {
        identifier: existing.identifier,
        reused: true,
      };
    }

    if (existing?.identifier) {
      await page.removeScriptToEvaluateOnNewDocument(existing.identifier).catch(() => {
        // Ignore stale identifier races; replacement registration below is the source of truth.
      });
    }

    const registration = (await evaluateOnNewDocumentWithTimeout(
      page,
      source,
    )) as NewDocumentScriptEvaluation;
    registry.set(options.id, {
      source,
      identifier: registration.identifier,
    });
    return registration;
  }

  /**
   * Remove a script registered through `addScriptToPageEvaluateOnNewDocument`.
   *
   * Used by one-shot `initScript` navigations so the script does not leak into
   * later documents. The registry entry is dropped even when the browser-side
   * removal fails (the page may already be gone).
   */
  async removeScriptFromPageEvaluateOnNewDocument(
    id: string,
    identifier?: string,
  ): Promise<boolean> {
    const page = await this.collector.getActivePage();
    const registry = this.pagePersistentScripts.get(page);
    const targetIdentifier = identifier ?? registry?.get(id)?.identifier;
    registry?.delete(id);
    if (!targetIdentifier) {
      return false;
    }
    try {
      await page.removeScriptToEvaluateOnNewDocument(targetIdentifier);
      return true;
    } catch {
      // The document may have been closed; the registry entry is already gone.
      return false;
    }
  }

  private getPagePersistentScriptRegistry(
    page: Page,
  ): Map<string, { source: string; identifier: string }> {
    let registry = this.pagePersistentScripts.get(page);
    if (!registry) {
      registry = new Map<string, { source: string; identifier: string }>();
      this.pagePersistentScripts.set(page, registry);
    }
    return registry;
  }

  async navigate(
    url: string,
    options?: NavigationOptions,
  ): Promise<{
    url: string;
    title: string;
    loadTime: number;
  }> {
    const page = await this.collector.getActivePage();
    const startTime = Date.now();

    await page.goto(url, {
      waitUntil: this.getChromeNavigationWaitUntil(options?.waitUntil),
      timeout: options?.timeout || PAGE_OPERATION_TIMEOUT_MS,
    });

    const loadTime = Date.now() - startTime;
    const title = await page.title();
    const currentUrl = page.url();

    logger.info(`Navigated to: ${url}`);

    return {
      url: currentUrl,
      title,
      loadTime,
    };
  }

  async reload(options?: NavigationOptions): Promise<void> {
    const page = await this.collector.getActivePage();
    await page.reload({
      waitUntil: this.getChromeNavigationWaitUntil(options?.waitUntil),
      timeout: options?.timeout || PAGE_OPERATION_TIMEOUT_MS,
      ...(options?.ignoreCache !== undefined ? { ignoreCache: options.ignoreCache } : {}),
    });
    logger.info('Page reloaded');
  }

  /** Make an already-open page the active page (used by tab selection flows). */
  // fallow-ignore-next-line unused-class-member -- invoked through the tab_workflow PageControllerLike seam
  async selectPage(index: number): Promise<void> {
    await this.collector.selectPage(index);
  }

  /**
   * Return the cached page handle selected by the collector, when resolution
   * succeeded. Browser tab workflows use this to report a real verification
   * result after opening a foreground tab.
   */
  // fallow-ignore-next-line unused-class-member -- invoked through the tab_workflow PageControllerLike seam
  getSelectedPageHandle(): ReturnType<CodeCollector['getSelectedPageHandle']> {
    return this.collector.getSelectedPageHandle();
  }

  async goBack(timeout = 10_000): Promise<void> {
    const page = await this.collector.getActivePage();
    await page.goBack({ waitUntil: 'domcontentloaded', timeout });
    logger.info('Navigated back');
  }

  async goForward(timeout = 10_000): Promise<void> {
    const page = await this.collector.getActivePage();
    await page.goForward({ waitUntil: 'domcontentloaded', timeout });
    logger.info('Navigated forward');
  }

  async click(
    selector: string,
    options?: ClickOptions,
    frameOptions?: FrameResolveOptions,
  ): Promise<void> {
    const page = await this.collector.getActivePage();
    const context = await this.resolveFrame(page, frameOptions);
    const timeout = options?.timeout;
    const clickOptions: ClickOptions = {
      button: options?.button || 'left',
      clickCount: options?.clickCount || 1,
      delay: options?.delay,
    };
    if (options?.offset) {
      clickOptions.offset = options.offset;
    }
    if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0) {
      // Restore the timeout that was actually in effect, not a guessed one:
      // another caller may have configured it differently on this page.
      const previousTimeout =
        typeof page.getDefaultTimeout === 'function' ? page.getDefaultTimeout() : undefined;
      page.setDefaultTimeout(timeout);
      try {
        await context.click(selector, clickOptions);
      } finally {
        page.setDefaultTimeout(
          previousTimeout ?? this.collector['config']?.timeout ?? PAGE_OPERATION_TIMEOUT_MS,
        );
      }
    } else {
      await context.click(selector, clickOptions);
    }
    logger.info(
      `Clicked: ${selector}${frameOptions?.frameUrl || frameOptions?.frameSelector ? ' (in frame)' : ''}`,
    );
  }

  async type(
    selector: string,
    text: string,
    options?: TypeOptions,
    frameOptions?: FrameResolveOptions,
  ): Promise<void> {
    const page = await this.collector.getActivePage();
    const context = await this.resolveFrame(page, frameOptions);
    await context.type(selector, text, {
      delay: options?.delay,
    });
    logger.info(`Typed into ${selector}: ${text.substring(0, 20)}...`);
  }

  async select(
    selector: string,
    values: string[],
    frameOptions?: FrameResolveOptions,
  ): Promise<void> {
    const page = await this.collector.getActivePage();
    const context = await this.resolveFrame(page, frameOptions);
    await context.select(selector, ...values);
    logger.info(`Selected in ${selector}: ${values.join(', ')}`);
  }

  async hover(selector: string, frameOptions?: FrameResolveOptions): Promise<void> {
    const page = await this.collector.getActivePage();
    const context = await this.resolveFrame(page, frameOptions);
    await context.hover(selector);
    logger.info(`Hovered: ${selector}`);
  }

  async scroll(options: ScrollOptions): Promise<void> {
    const page = await this.collector.getActivePage();
    await page.evaluate((opts) => {
      window.scrollTo(opts.x || 0, opts.y || 0);
    }, options);
    logger.info(`Scrolled to: x=${options.x || 0}, y=${options.y || 0}`);
  }

  async waitForSelector(
    selector: string,
    timeout?: number,
  ): Promise<{
    success: boolean;
    element?: WaitForSelectorElement | null;
    message: string;
  }> {
    try {
      const page = await this.collector.getActivePage();

      await page.waitForSelector(selector, {
        timeout: timeout || PAGE_OPERATION_TIMEOUT_MS,
      });

      const element = await page.evaluate((sel) => {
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

      logger.info(`Selector appeared: ${selector}`);

      return {
        success: true,
        element,
        message: `Selector appeared: ${selector}`,
      };
    } catch (error: unknown) {
      logger.error(`waitForSelector timeout for ${selector}:`, error);
      return {
        success: false,
        message: `Timeout waiting for selector: ${selector}`,
      };
    }
  }

  async waitForNavigation(timeout?: number): Promise<void> {
    const page = await this.collector.getActivePage();
    await page.waitForNavigation({
      waitUntil: this.getChromeNavigationWaitUntil(),
      timeout: timeout || PAGE_OPERATION_TIMEOUT_MS,
    });
    logger.info('Navigation completed');
  }

  async evaluate<T>(code: string, frameOptions?: FrameResolveOptions): Promise<T> {
    const page = await this.collector.getActivePage();
    if (frameOptions?.frameUrl || frameOptions?.frameSelector) {
      const frame = await this.resolveFrame(page, frameOptions);
      const result = await evaluateOnContextWithTimeout(page, frame, code);
      logger.info('JavaScript executed (in frame)');
      return result as T;
    }
    const result = await evaluateWithTimeout(page, code);
    logger.info('JavaScript executed');
    return result as T;
  }

  /**
   * Resolve a child frame from the active page.
   * When no options are provided (or both fields are undefined), returns page.mainFrame().
   */
  async resolveFrame(page: Page, options?: FrameResolveOptions): Promise<Frame> {
    if (!options) return page.mainFrame();

    if (options.frameUrl) {
      const frames = page.frames();
      const frame = frames.find((f) => f.url().includes(options.frameUrl!));
      if (!frame) {
        const available = frames.map((f) => f.url()).filter((u) => u && u !== 'about:blank');
        throw new Error(
          `No frame matching URL substring "${options.frameUrl}". Available frames: ` +
            `${available.join(', ') || '(none)'}`,
        );
      }
      return frame;
    }

    if (options.frameSelector) {
      await page
        .waitForSelector(options.frameSelector, { timeout: PAGE_FRAME_SELECTOR_TIMEOUT_MS })
        .catch(() => null);
      const handle = await page.$(options.frameSelector);
      if (!handle) {
        throw new Error(`No element found for iframe selector: ${options.frameSelector}`);
      }
      const frame = await handle.contentFrame();
      if (!frame) {
        throw new Error(
          `Element "${options.frameSelector}" exists but has no content frame (not an iframe or not yet loaded).`,
        );
      }
      return frame;
    }

    return page.mainFrame();
  }

  /** List all frames in the active page with URL and name info. */
  async listFrames(): Promise<
    Array<{
      frameId: string;
      url: string;
      name: string;
      parentFrameId: string | null;
      parentUrl: string | null;
      isMainFrame: boolean;
      crossOrigin: boolean;
    }>
  > {
    const page = await this.collector.getActivePage();
    const mainFrame = page.mainFrame();
    const frames = page.frames();
    const mainOrigin = safeFrameOrigin(mainFrame.url());

    return frames.map((frame, index) => {
      const frameId = readFrameId(frame) ?? `frame-${index}`;
      const parent = frame.parentFrame();
      const parentId = parent ? (readFrameId(parent) ?? null) : null;
      const frameOrigin = safeFrameOrigin(frame.url());

      return {
        frameId,
        url: frame.url(),
        name: frame.name() || '',
        parentFrameId: parentId,
        parentUrl: parent?.url() || null,
        isMainFrame: frame === mainFrame,
        crossOrigin: Boolean(
          frame !== mainFrame && frameOrigin && mainOrigin && frameOrigin !== mainOrigin,
        ),
      };
    });
  }

  async getURL(): Promise<string> {
    const page = await this.collector.getActivePage();
    return page.url();
  }

  async getTitle(): Promise<string> {
    const page = await this.collector.getActivePage();
    return await page.title();
  }

  async getContent(): Promise<string> {
    const page = await this.collector.getActivePage();
    return await page.content();
  }

  async screenshot(options?: ScreenshotOptions): Promise<Buffer> {
    // Prefer CDP path: avoids the Network.enable timeout that page.screenshot()
    // triggers on WebGL/Canvas-heavy tabs.
    if (this.hasAttachedTargetSession()) {
      const mgr = this.collector.getBrowserTargetSessionManager();
      if (mgr) {
        const buf = await mgr.captureScreenshot({
          format: options?.type ?? 'png',
          quality: options?.quality,
          clip: options?.clip,
        });
        logger.info(`Screenshot taken via CDP${options?.path ? `: ${options.path}` : ''}`);
        if (options?.path) {
          await writeFile(options.path, buf);
        }
        return buf;
      }
    }

    const page = await this.collector.getActivePage();
    const screenshotOpts: Record<string, unknown> = {
      path: options?.path,
      type: options?.type || 'png',
      quality: options?.quality,
      fullPage: options?.fullPage || false,
    };
    if (options?.clip) {
      screenshotOpts.clip = options.clip;
      screenshotOpts.fullPage = false;
    }
    const buffer = await page.screenshot(screenshotOpts);
    logger.info(`Screenshot taken${options?.path ? `: ${options.path}` : ''}`);
    return buffer as Buffer;
  }

  /**
   * Collect navigation timing metrics for the active page, returning zeroed
   * timing fields when no navigation entry exists (e.g. `about:blank`).
   *
   * @returns Navigation timing breakdown and resource count.
   */
  async getPerformanceMetrics() {
    const page = await this.collector.getActivePage();

    const metrics = await evaluateWithTimeout(page, () => {
      const perf = performance.getEntriesByType('navigation')[0] as
        | PerformanceNavigationTiming
        | undefined;
      const resources = performance.getEntriesByType('resource').length;
      if (!perf) {
        return {
          domContentLoaded: 0,
          loadComplete: 0,
          dns: 0,
          tcp: 0,
          request: 0,
          response: 0,
          total: 0,
          resources,
        };
      }

      return {
        domContentLoaded: perf.domContentLoadedEventEnd - perf.domContentLoadedEventStart,
        loadComplete: perf.loadEventEnd - perf.loadEventStart,

        dns: perf.domainLookupEnd - perf.domainLookupStart,
        tcp: perf.connectEnd - perf.connectStart,
        request: perf.responseStart - perf.requestStart,
        response: perf.responseEnd - perf.responseStart,

        total: perf.loadEventEnd - perf.fetchStart,

        resources,
      };
    });

    logger.info('Performance metrics retrieved');
    return metrics;
  }

  async injectScript(scriptContent: string): Promise<void> {
    const page = await this.collector.getActivePage();

    await evaluateWithTimeout(
      page,
      (script: string) => {
        const scriptElement = document.createElement('script');
        scriptElement.textContent = script;
        document.head.appendChild(scriptElement);
      },
      scriptContent,
    );

    logger.info('Script injected into page');
  }

  async setCookies(
    cookies: Array<{
      name: string;
      value: string;
      domain?: string;
      path?: string;
      url?: string;
      expires?: number;
      httpOnly?: boolean;
      secure?: boolean;
      sameSite?: 'Strict' | 'Lax' | 'None';
    }>,
  ): Promise<void> {
    return this.storage.setCookies(cookies);
  }

  async getCookies(options: CookieReadOptions = {}): Promise<PageCookie[]> {
    return this.storage.getCookies(options);
  }

  async clearCookies(): Promise<void> {
    return this.storage.clearCookies();
  }

  async handleDialog(options: DialogHandlerOptions = {}): Promise<{
    handled: boolean;
    message: string;
    type?: string;
    dialogMessage?: string;
  }> {
    return this.dialog.handleDialog(options);
  }

  async setViewport(width: number, height: number): Promise<void> {
    return this.emulation.setViewport(width, height);
  }

  async emulateDevice(deviceName: string): Promise<EmulatedDevice> {
    return this.emulation.emulateDevice(deviceName);
  }

  async waitForNetworkIdle(timeout = PAGE_NETWORK_IDLE_TIMEOUT_MS): Promise<void> {
    const page = await this.collector.getActivePage();
    await page.waitForNetworkIdle({ timeout });
    logger.info('Network is idle');
  }

  async getLocalStorage(): Promise<Record<string, string>> {
    return this.storage.getLocalStorage();
  }

  async setLocalStorage(key: string, value: string): Promise<void> {
    return this.storage.setLocalStorage(key, value);
  }

  async clearLocalStorage(): Promise<void> {
    return this.storage.clearLocalStorage();
  }

  // ── sessionStorage ──

  async getSessionStorage(): Promise<Record<string, string>> {
    return this.storage.getSessionStorage();
  }

  async setSessionStorage(key: string, value: string): Promise<void> {
    return this.storage.setSessionStorage(key, value);
  }

  async clearSessionStorage(): Promise<void> {
    return this.storage.clearSessionStorage();
  }

  // ── WebAuthn passkey seeding ──

  async seedWebAuthnCredential(options: {
    relyingPartyId: string;
    credentialId: string;
    userHandle: string;
    privateKey: string;
    publicKey?: string;
    userDisplayName?: string;
  }): Promise<{ authenticatorId: string; credentialId: string }> {
    return this.emulation.seedWebAuthnCredential(options);
  }

  async pressKey(key: string): Promise<void> {
    const page = await this.collector.getActivePage();
    await page.keyboard.press(key as Parameters<typeof page.keyboard.press>[0]);
    logger.info(`Pressed key: ${key}`);
  }

  async uploadFile(
    selector: string,
    filePath: string | string[],
    frameOptions?: FrameResolveOptions,
  ): Promise<void> {
    const page = await this.collector.getActivePage();
    const context = frameOptions
      ? ((await this.resolveFrame(page, frameOptions)) as unknown as UploadContextLike)
      : (page as unknown as UploadContextLike);
    const input = await context.$(selector);

    if (!input) {
      throw new Error(`File input not found: ${selector}`);
    }

    const filePaths = Array.isArray(filePath) ? filePath : [filePath];
    await (input as unknown as UploadableElementHandle).uploadFile(...filePaths);
    logger.info(`File uploaded: ${filePaths.join(', ')}`);
  }

  async getAllLinks(): Promise<Array<{ text: string; href: string }>> {
    const page = await this.collector.getActivePage();

    const links = await page.evaluate(() => {
      const anchors = document.querySelectorAll('a[href]');
      const result: Array<{ text: string; href: string }> = [];

      for (let i = 0; i < anchors.length; i++) {
        const anchor = anchors[i] as HTMLAnchorElement;
        result.push({
          text: anchor.textContent?.trim() || '',
          href: anchor.href,
        });
      }

      return result;
    });

    logger.info(`Found ${links.length} links`);
    return links;
  }

  async getPage() {
    return await this.collector.getActivePage();
  }

  async getActivePage() {
    return await this.collector.getActivePage();
  }
}

/**
 * Pre-flight CDP health check: verify the page CDP target is responsive.
 * After debugger enable + pause/resume, the Playwright CDP session can enter
 * a zombie state where Runtime.evaluate hangs indefinitely without firing
 * 'disconnected'. Without this check, page.evaluate() blocks for the full 30 s
 * timeout — with this check we fail fast (~3 s) with a clear message.
 */
async function checkPageCDPHealth(
  page: Page,
  timeoutMs = PAGE_CDP_HEALTH_CHECK_TIMEOUT_MS,
): Promise<void> {
  // Shared with PageCDPTimeoutGuard — one implementation, one failure message.
  return checkPageCDPHealthShared(page, timeoutMs);
}

interface EvaluateContextLike {
  evaluate<Result>(pageFunction: () => Result | Promise<Result>): Promise<Result>;
  evaluate<Arg, Result>(
    pageFunction: (arg: Arg) => Result | Promise<Result>,
    arg: Arg,
  ): Promise<Result>;
  evaluate<Args extends readonly unknown[], Result>(
    pageFunction: string | ((...args: Args) => Result | Promise<Result>),
    ...args: Args
  ): Promise<Result>;
}

/**
 * Wrap a page.evaluate() call with:
 * 1. A CDP pre-flight health check (fails fast at ~3 s instead of 30 s)
 * 2. A hard timeout (30 s) as a backstop
 *
 * Supports both string expressions and function callbacks.
 */
async function evaluateOnContextWithTimeout<Args extends readonly unknown[], Result>(
  page: Page,
  context: EvaluateContextLike,
  pageFunction: (...args: Args) => Result,
  ...args: Args
): Promise<Awaited<Result>>;
async function evaluateOnContextWithTimeout(
  page: Page,
  context: EvaluateContextLike,
  pageFunction: string,
  ...args: readonly unknown[]
): Promise<unknown>;
async function evaluateOnContextWithTimeout<Args extends readonly unknown[], Result>(
  page: Page,
  context: EvaluateContextLike,
  pageFunction: string | ((...args: never[]) => Result),
  ...args: Args
): Promise<Awaited<Result> | unknown> {
  const timeoutMs = PAGE_EVALUATE_TIMEOUT_MS;

  // Fail fast: detect zombie CDP sessions before they block evaluate().
  await checkPageCDPHealth(page);

  // Race evaluate against a timer; clear the timer when evaluate wins so we don't
  // leave a dangling setTimeout. NOTE: Playwright/Puppeteer don't expose a clean
  // way to cancel an in-flight evaluate(), so the JS still runs to completion in
  // the page — the timeout only protects the caller from blocking forever.
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      context.evaluate(
        pageFunction as string | ((...args: never[]) => Result),
        ...([...args] as never[]),
      ),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`page.evaluate timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

export async function evaluateWithTimeout<Args extends readonly unknown[], Result>(
  page: Page,
  pageFunction: (...args: Args) => Result,
  ...args: Args
): Promise<Awaited<Result>>;
export async function evaluateWithTimeout(
  page: Page,
  pageFunction: string,
  ...args: readonly unknown[]
): Promise<unknown>;
export async function evaluateWithTimeout<Args extends readonly unknown[], Result>(
  page: Page,
  pageFunction: string | ((...args: never[]) => Result),
  ...args: Args
): Promise<Awaited<Result> | unknown> {
  return evaluateOnContextWithTimeout(
    page,
    page,
    pageFunction as any,
    ...(args as unknown as never[]),
  );
}

/**
 * Wrap a page.evaluateOnNewDocument() call with:
 * 1. A CDP pre-flight health check
 * 2. A hard timeout (30 s) as a backstop
 */
export async function evaluateOnNewDocumentWithTimeout<Args extends readonly unknown[], Result>(
  page: Page,
  pageFunction: string | ((...args: never[]) => Result),
  ...args: Args
): Promise<unknown> {
  const timeoutMs = PAGE_EVALUATE_TIMEOUT_MS;

  // Fail fast: detect zombie CDP sessions before they block evaluateOnNewDocument().
  await checkPageCDPHealth(page);

  // Clear the timer on every outcome (resolve / timeout / reject) — otherwise a
  // busy loop accumulates one live 30 s timer per call, each holding a closure.
  // The abandoned loser keeps a handler attached so its rejection is not unhandled.
  const operation = page.evaluateOnNewDocument(
    pageFunction as string | ((...args: never[]) => Result),
    ...([...args] as never[]),
  );
  void operation.catch(() => undefined);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`page.evaluateOnNewDocument timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

function safeFrameOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Read Puppeteer's `@internal` frame id (the CDP frame id, or the BiDi browsing
 * context id). It is absent from Frame.d.ts, so the cast keeps TypeScript quiet
 * even if a future Puppeteer release renames or removes the field.
 *
 * shortcut: untyped `@internal` field access, never verified by the compiler.
 * `tests/modules/collector/PageController.frame-id.test.ts` asserts the field
 * still exists in the installed Puppeteer build, so an upgrade that removes it
 * fails there instead of silently degrading to synthetic ids.
 */
function readFrameId(frame: Frame): string | undefined {
  const id = (frame as unknown as Record<string, unknown>)['_id'];
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/** Structural type for pages with coverage API (Puppeteer / rebrowser-puppeteer). */
interface CoveragePage {
  coverage: {
    startJSCoverage(options?: {
      resetOnNavigation?: boolean;
      reportAnonymousScripts?: boolean;
    }): Promise<void>;
    stopJSCoverage(): Promise<unknown>;
    startCSSCoverage(options?: { resetOnNavigation?: boolean }): Promise<void>;
    stopCSSCoverage(): Promise<unknown>;
  };
}

/**
 * Race `operation` against a timer and clear the timer on every outcome
 * (resolve / timeout / reject), so a busy loop does not accumulate one live
 * 30 s timer per call. The abandoned loser keeps a handler attached so its
 * rejection never surfaces as an unhandled rejection.
 */
async function raceWithTimeout<T>(operation: Promise<T>, label: string): Promise<T> {
  const timeoutMs = PAGE_EVALUATE_TIMEOUT_MS;
  void operation.catch(() => undefined);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

/**
 * Wrap page.coverage.startJSCoverage() with a timeout.
 */
export async function coverageStartJSWithTimeout(
  page: CoveragePage,
  options?: { resetOnNavigation?: boolean; reportAnonymousScripts?: boolean },
): Promise<void> {
  return raceWithTimeout(page.coverage.startJSCoverage(options), 'coverage.startJSCoverage');
}

/**
 * Wrap page.coverage.startCSSCoverage() with a timeout.
 */
export async function coverageStartCSSWithTimeout(
  page: CoveragePage,
  options?: { resetOnNavigation?: boolean },
): Promise<void> {
  return raceWithTimeout(page.coverage.startCSSCoverage(options), 'coverage.startCSSCoverage');
}

/**
 * Wrap page.coverage.stopJSCoverage() with a timeout.
 */
export async function coverageStopJSWithTimeout(page: CoveragePage): Promise<unknown> {
  return raceWithTimeout(page.coverage.stopJSCoverage(), 'coverage.stopJSCoverage');
}

/**
 * Wrap page.coverage.stopCSSCoverage() with a timeout.
 */
export async function coverageStopCSSWithTimeout(page: CoveragePage): Promise<unknown> {
  return raceWithTimeout(page.coverage.stopCSSCoverage(), 'coverage.stopCSSCoverage');
}
