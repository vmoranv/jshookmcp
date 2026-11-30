import type { PageController } from '@server/domains/shared/modules/collector';
import type { ConsoleMonitor } from '@server/domains/shared/modules/collector';
import type { EventBus, ServerEventMap } from '@server/EventBus';
import type { TabRegistry } from '@modules/browser/TabRegistry';
import type { PageNavigationWaitUntil } from '@modules/browser/navigation-wait-until';
import { ToolError } from '@errors/ToolError';
import { argString, argNumber, argBool, argEnum } from '@server/domains/shared/parse-args';
import { parsePageNavigationWaitUntil } from '@server/domains/browser/page-navigation-wait-until';
import { handleSafe, type ToolResponse } from '@server/domains/shared/ResponseBuilder';

type PageNavigationType = 'url' | 'back' | 'forward' | 'reload';
type BeforeUnloadHandling = 'accept' | 'decline';

const PAGE_NAVIGATION_TYPES: ReadonlySet<PageNavigationType> = new Set([
  'url',
  'back',
  'forward',
  'reload',
]);

const BEFORE_UNLOAD_HANDLING: ReadonlySet<BeforeUnloadHandling> = new Set(['accept', 'decline']);

const DEFAULT_HISTORY_TIMEOUT_MS = 10_000;

let initScriptSequence = 0;

interface CamoufoxNavigationOptions {
  waitUntil?: string;
  timeout?: number;
}

interface CamoufoxPageLike {
  goto(url: string, options?: CamoufoxNavigationOptions): Promise<unknown>;
  reload(options?: CamoufoxNavigationOptions): Promise<unknown>;
  goBack(options?: CamoufoxNavigationOptions): Promise<unknown>;
  goForward(options?: CamoufoxNavigationOptions): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  once?(event: string, handler: (arg: unknown) => void): unknown;
  off?(event: string, handler: (arg: unknown) => void): unknown;
}

interface CDPSessionLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach?: () => Promise<void>;
}

interface PageNavigationHandlersDeps {
  pageController: PageController;
  consoleMonitor: ConsoleMonitor;
  getActiveDriver: () => 'chrome' | 'camoufox';
  getCamoufoxPage: () => Promise<unknown>;
  getTabRegistry?: () => TabRegistry;
  eventBus?: EventBus<ServerEventMap>;
  onBrowserAttachStateChanged?: (snapshot: {
    selectedUrl?: string | null;
    selectedTitle?: string | null;
    rendererPid?: number | null;
  }) => void;
}

interface ResolvedNavigationArgs {
  type: PageNavigationType;
  url: string;
  waitUntil: PageNavigationWaitUntil;
  timeout?: number;
  enableNetworkMonitoring: boolean;
  ignoreCache: boolean;
  initScript: string;
  handleBeforeUnload: BeforeUnloadHandling;
}

interface InitScriptRegistration {
  id: string;
  identifier?: string;
}

export class PageNavigationHandlers {
  private deps: PageNavigationHandlersDeps;
  constructor(deps: PageNavigationHandlersDeps) {
    this.deps = deps;
  }

  private syncCurrentTabMeta(page: unknown, meta: { url?: string; title?: string }): void {
    const registry = this.deps.getTabRegistry?.();
    if (!registry || !page || !meta.url || meta.title === undefined) {
      return;
    }

    const url = meta.url;
    const title = meta.title;
    const pageId = registry.upsertPage(page, { url, title });
    registry.setCurrentPageId(pageId);
  }

  private syncRuntimeAttachMeta(meta: { url?: string; title?: string }): void {
    if (!this.deps.onBrowserAttachStateChanged) {
      return;
    }
    if (!meta.url || meta.title === undefined) {
      return;
    }
    this.deps.onBrowserAttachStateChanged({
      selectedUrl: meta.url,
      selectedTitle: meta.title,
      // Force renderer re-resolution after navigation or cross-site process swaps.
      rendererPid: null,
    });
  }

  private async getChromePageIfAvailable(): Promise<unknown | null> {
    const pageControllerRecord = this.deps.pageController as unknown as Record<string, unknown>;
    const getPage = pageControllerRecord['getPage'];
    if (typeof getPage !== 'function') {
      return null;
    }
    return await Reflect.apply(getPage, this.deps.pageController, []);
  }

  private async getCamoufoxTitleIfAvailable(page: unknown): Promise<string | undefined> {
    const record = page as Record<string, unknown>;
    const getTitle = record['title'];
    if (typeof getTitle !== 'function') {
      return undefined;
    }
    const title = await Reflect.apply(getTitle, page, []);
    return typeof title === 'string' ? title : undefined;
  }

  private getCamoufoxUrlIfAvailable(page: unknown): string | undefined {
    const record = page as Record<string, unknown>;
    const getUrl = record['url'];
    if (typeof getUrl !== 'function') {
      return undefined;
    }
    const url = Reflect.apply(getUrl, page, []);
    return typeof url === 'string' ? url : undefined;
  }

  private resolveArgs(args: Record<string, unknown>): ResolvedNavigationArgs {
    const type = argEnum(args, 'type', PAGE_NAVIGATION_TYPES, 'url');
    const url = argString(args, 'url', '').trim();
    if (type === 'url' && url.length === 0) {
      throw new ToolError('VALIDATION', 'url is required when type="url"', {
        toolName: 'page_navigate',
      });
    }

    return {
      type,
      url,
      waitUntil: parsePageNavigationWaitUntil(args),
      timeout: argNumber(args, 'timeout'),
      enableNetworkMonitoring: argBool(args, 'enableNetworkMonitoring') ?? false,
      ignoreCache: argBool(args, 'ignoreCache') ?? false,
      initScript: argString(args, 'initScript', '').trim(),
      handleBeforeUnload: argEnum(args, 'handleBeforeUnload', BEFORE_UNLOAD_HANDLING, 'accept'),
    };
  }

  /**
   * Attach a one-shot `dialog` listener before a navigation. A beforeunload
   * dialog blocks the navigation until it is answered: accept = leave the
   * page, decline = stay. Returns a disposer that removes an unused listener.
   */
  private attachBeforeUnloadHandler(
    page: unknown,
    handling: BeforeUnloadHandling,
  ): (() => void) | null {
    const record = page as Record<string, unknown>;
    const once = record['once'];
    if (typeof once !== 'function') {
      return null;
    }

    const handler = (dialog: unknown): void => {
      const dialogRecord = (dialog ?? {}) as Record<string, unknown>;
      const invoke = dialogRecord[handling === 'accept' ? 'accept' : 'dismiss'];
      if (typeof invoke !== 'function') {
        return;
      }
      try {
        const result = Reflect.apply(invoke, dialog, []);
        if (result && typeof (result as Promise<unknown>).catch === 'function') {
          (result as Promise<unknown>).catch(() => {
            // The dialog may have been auto-dismissed already.
          });
        }
      } catch {
        // Navigation raced past the dialog.
      }
    };

    try {
      Reflect.apply(once, page, ['dialog', handler]);
    } catch {
      return null;
    }

    const off = record['off'] ?? record['removeListener'];
    return () => {
      if (typeof off !== 'function') {
        return;
      }
      try {
        Reflect.apply(off, page, ['dialog', handler]);
      } catch {
        // Best-effort cleanup only.
      }
    };
  }

  /**
   * Disable the HTTP cache through a page CDP session for the duration of
   * `fn`, restoring the previous state best-effort afterwards. Falls back to a
   * plain call when the page exposes no CDP session.
   */
  private async withCacheDisabled<T>(page: unknown, fn: () => Promise<T>): Promise<T> {
    const record = page as Record<string, unknown>;
    const createCDPSession = record['createCDPSession'];
    let session: CDPSessionLike | null = null;
    if (typeof createCDPSession === 'function') {
      try {
        const created = await Reflect.apply(createCDPSession, page, []);
        const candidate = created as Record<string, unknown> | null;
        if (candidate && typeof candidate['send'] === 'function') {
          session = created as CDPSessionLike;
          await session.send('Network.enable');
          await session.send('Network.setCacheDisabled', { cacheDisabled: true });
        }
      } catch {
        session = null;
      }
    }

    try {
      return await fn();
    } finally {
      if (session) {
        try {
          await session.send('Network.setCacheDisabled', { cacheDisabled: false });
        } catch {
          // Cache state is per-session and discarded with the session.
        }
        try {
          await session.detach?.();
        } catch {
          // Best-effort.
        }
      }
    }
  }

  private readScriptIdentifier(result: unknown): string | undefined {
    if (typeof result !== 'object' || result === null) {
      return undefined;
    }
    const identifier = (result as Record<string, unknown>)['identifier'];
    return typeof identifier === 'string' ? identifier : undefined;
  }

  private toNavigationError(error: unknown): ToolError {
    if (error instanceof ToolError) {
      return error;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (/timeout|timed out/i.test(message)) {
      return new ToolError('TIMEOUT', message, { toolName: 'page_navigate' });
    }
    if (/no active page|not connected|browser not|has not been launched/i.test(message)) {
      return new ToolError('PREREQUISITE', message, { toolName: 'page_navigate' });
    }
    return new ToolError('RUNTIME', message, {
      toolName: 'page_navigate',
      cause: error instanceof Error ? error : undefined,
    });
  }

  private async navigateChrome(args: ResolvedNavigationArgs): Promise<Record<string, unknown>> {
    const { pageController } = this.deps;

    if (args.enableNetworkMonitoring) {
      await this.deps.consoleMonitor.enable({ enableNetwork: true, enableExceptions: true });
    }

    const page = await this.getChromePageIfAvailable();
    const disposeDialog = page
      ? this.attachBeforeUnloadHandler(page, args.handleBeforeUnload)
      : null;

    let registration: InitScriptRegistration | null = null;
    let initScriptRemoved: boolean | null = null;
    try {
      if (args.initScript) {
        if (!page) {
          throw new ToolError(
            'PREREQUISITE',
            'Cannot register initScript: no active page is available',
            { toolName: 'page_navigate' },
          );
        }
        const addScript = (pageController as unknown as Record<string, unknown>)[
          'addScriptToPageEvaluateOnNewDocument'
        ];
        if (typeof addScript !== 'function') {
          throw new ToolError(
            'PREREQUISITE',
            'Active page controller does not support initScript registration',
            { toolName: 'page_navigate' },
          );
        }
        const id = `page_navigate_init_${Date.now()}_${++initScriptSequence}`;
        const added = await Reflect.apply(addScript, pageController, [args.initScript, { id }]);
        registration = { id, identifier: this.readScriptIdentifier(added) };
      }

      await this.performChromeNavigation(args, page);
    } catch (error) {
      throw this.toNavigationError(error);
    } finally {
      disposeDialog?.();
      if (registration) {
        const removeScript = (pageController as unknown as Record<string, unknown>)[
          'removeScriptFromPageEvaluateOnNewDocument'
        ];
        if (typeof removeScript === 'function') {
          try {
            const removed = await Reflect.apply(removeScript, pageController, [
              registration.id,
              registration.identifier,
            ]);
            initScriptRemoved = removed === true;
          } catch {
            initScriptRemoved = false;
          }
        } else {
          initScriptRemoved = false;
        }
      }
    }

    const currentUrl = await pageController.getURL();
    const title = await pageController.getTitle();
    this.syncCurrentTabMeta(page, { url: currentUrl, title });
    this.syncRuntimeAttachMeta({ url: currentUrl, title });
    void this.deps.eventBus?.emit('browser:navigated', {
      url: currentUrl,
      timestamp: new Date().toISOString(),
    });

    const result: Record<string, unknown> = {
      type: args.type,
      url: currentUrl,
      title,
      network_monitoring: {
        enabled: this.deps.consoleMonitor.isNetworkEnabled(),
      },
    };
    if (args.type === 'url') {
      result['requestedUrl'] = args.url;
    }
    if (args.ignoreCache) {
      result['ignoreCache'] = true;
    }
    if (registration) {
      result['initScript'] = {
        id: registration.id,
        identifier: registration.identifier ?? null,
        removed: initScriptRemoved === true,
      };
    }
    return result;
  }

  private async performChromeNavigation(
    args: ResolvedNavigationArgs,
    page: unknown,
  ): Promise<void> {
    const { pageController } = this.deps;

    switch (args.type) {
      case 'url': {
        const navigate = (): Promise<unknown> =>
          pageController.navigate(args.url, {
            waitUntil: args.waitUntil,
            timeout: args.timeout,
          });
        if (args.ignoreCache && page) {
          await this.withCacheDisabled(page, navigate);
          return;
        }
        await navigate();
        return;
      }
      case 'reload':
        await pageController.reload({
          waitUntil: args.waitUntil,
          timeout: args.timeout,
          ignoreCache: args.ignoreCache,
        });
        return;
      case 'back':
        await pageController.goBack(args.timeout ?? DEFAULT_HISTORY_TIMEOUT_MS);
        return;
      case 'forward':
        await pageController.goForward(args.timeout ?? DEFAULT_HISTORY_TIMEOUT_MS);
        return;
    }
  }

  private async navigateCamoufox(args: ResolvedNavigationArgs): Promise<Record<string, unknown>> {
    if (args.initScript) {
      throw new ToolError(
        'PREREQUISITE',
        'initScript is only supported on the Chrome driver (Camoufox exposes no script removal API)',
        { toolName: 'page_navigate' },
      );
    }

    const page = (await this.deps.getCamoufoxPage()) as CamoufoxPageLike;
    const disposeDialog = this.attachBeforeUnloadHandler(page, args.handleBeforeUnload);
    try {
      const options: CamoufoxNavigationOptions = {
        waitUntil: args.waitUntil,
        timeout: args.timeout,
      };
      switch (args.type) {
        case 'url':
          await page.goto(args.url, options);
          break;
        case 'reload':
          await page.reload(options);
          break;
        case 'back':
          await page.goBack(options);
          break;
        case 'forward':
          await page.goForward(options);
          break;
      }
    } catch (error) {
      throw this.toNavigationError(error);
    } finally {
      disposeDialog?.();
    }

    // setPlaywrightPage must come before enable() so the Playwright path is used
    this.deps.consoleMonitor.setPlaywrightPage(page);
    if (args.enableNetworkMonitoring) {
      await this.deps.consoleMonitor.enable({ enableNetwork: true, enableExceptions: true });
    }

    const navigatedUrl = this.getCamoufoxUrlIfAvailable(page) ?? '';
    const title = await this.getCamoufoxTitleIfAvailable(page);
    this.syncCurrentTabMeta(page, { url: navigatedUrl, title });
    this.syncRuntimeAttachMeta({ url: navigatedUrl, title });
    void this.deps.eventBus?.emit('browser:navigated', {
      url: navigatedUrl,
      timestamp: new Date().toISOString(),
    });

    return {
      driver: 'camoufox',
      type: args.type,
      url: navigatedUrl,
      title: title ?? '',
      network_monitoring: {
        enabled: this.deps.consoleMonitor.isNetworkEnabled(),
      },
    };
  }

  async handlePageNavigate(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleSafe(async () => {
      const resolved = this.resolveArgs(args);
      if (this.deps.getActiveDriver() === 'camoufox') {
        return await this.navigateCamoufox(resolved);
      }
      return await this.navigateChrome(resolved);
    });
  }

  async handlePageReload(_args: Record<string, unknown>): Promise<ToolResponse> {
    return handleSafe(async () => {
      if (this.deps.getActiveDriver() === 'camoufox') {
        const page = (await this.deps.getCamoufoxPage()) as CamoufoxPageLike;
        await page.reload();
        const url = this.getCamoufoxUrlIfAvailable(page);
        const title = await this.getCamoufoxTitleIfAvailable(page);
        this.syncCurrentTabMeta(page, { url, title });
        this.syncRuntimeAttachMeta({ url, title });
        return { message: 'Page reloaded', driver: 'camoufox' };
      }

      await this.deps.pageController.reload();
      const page = await this.getChromePageIfAvailable();
      const url = await this.deps.pageController.getURL();
      const title = await this.deps.pageController.getTitle();
      this.syncCurrentTabMeta(page, { url, title });
      this.syncRuntimeAttachMeta({ url, title });

      return { message: 'Page reloaded' };
    });
  }

  async handlePageBack(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleSafe(async () => {
      const timeout = argNumber(args, 'timeout', DEFAULT_HISTORY_TIMEOUT_MS);

      if (this.deps.getActiveDriver() === 'camoufox') {
        const page = (await this.deps.getCamoufoxPage()) as CamoufoxPageLike;
        await page.goBack();
        const url = this.getCamoufoxUrlIfAvailable(page);
        const title = await this.getCamoufoxTitleIfAvailable(page);
        this.syncCurrentTabMeta(page, { url, title });
        this.syncRuntimeAttachMeta({ url, title });
        return { url, driver: 'camoufox' };
      }

      await this.deps.pageController.goBack(timeout);
      const page = await this.getChromePageIfAvailable();
      const url = await this.deps.pageController.getURL();
      const title = await this.deps.pageController.getTitle();
      this.syncCurrentTabMeta(page, { url, title });
      this.syncRuntimeAttachMeta({ url, title });

      return { url };
    });
  }

  async handlePageForward(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleSafe(async () => {
      const timeout = argNumber(args, 'timeout', DEFAULT_HISTORY_TIMEOUT_MS);

      if (this.deps.getActiveDriver() === 'camoufox') {
        const page = (await this.deps.getCamoufoxPage()) as CamoufoxPageLike;
        await page.goForward();
        const url = this.getCamoufoxUrlIfAvailable(page);
        const title = await this.getCamoufoxTitleIfAvailable(page);
        this.syncCurrentTabMeta(page, { url, title });
        this.syncRuntimeAttachMeta({ url, title });
        return { url, driver: 'camoufox' };
      }

      await this.deps.pageController.goForward(timeout);
      const page = await this.getChromePageIfAvailable();
      const url = await this.deps.pageController.getURL();
      const title = await this.deps.pageController.getTitle();
      this.syncCurrentTabMeta(page, { url, title });
      this.syncRuntimeAttachMeta({ url, title });

      return { url };
    });
  }
}
