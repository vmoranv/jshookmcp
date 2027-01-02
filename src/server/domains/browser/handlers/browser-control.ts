import type { CodeCollector } from '@server/domains/shared/modules/collector';
import type { PageController } from '@server/domains/shared/modules/collector';
import type { ConsoleMonitor } from '@server/domains/shared/modules/collector';
import type { CamoufoxBrowserManager } from '@modules/browser/CamoufoxBrowserManager';
import type { TabRegistry } from '@modules/browser/TabRegistry';
import { argBool, argNumber, argString, argStringArray } from '@server/domains/shared/parse-args';
import { R } from '@server/domains/shared/ResponseBuilder';
import type { ToolResponse } from '@server/types';
import { emitBusEvent, type EventBus, type ServerEventMap } from '@server/EventBus';
import { logger } from '@utils/logger';
import { readFile, writeFile } from 'node:fs/promises';
import type { BrowserAttachRuntimeSnapshot } from '@server/runtime/ServerRuntimeState';
import type { BrowserSessionCoordinator } from '@server/runtime/BrowserSessionCoordinator';
import type { BrowserFleetRouter } from '@server/runtime/BrowserFleetRouter';
import { readEnvBoolean } from '@src/config/environment';
import { bootstrapRuntimeEnv } from '@src/config/env-bootstrap';
import type { ElicitationBridge } from '@server/ElicitationBridge';

const projectEnvPath = bootstrapRuntimeEnv().envPath;
const CHROME_CHANNELS = new Set(['stable', 'beta', 'dev', 'canary'] as const);
const BROWSER_DRIVERS = new Set(['chrome', 'camoufox'] as const);
const BROWSER_LAUNCH_MODES = new Set(['launch', 'connect'] as const);

type ChromeChannel = 'stable' | 'beta' | 'dev' | 'canary';
type BrowserDriver = 'chrome' | 'camoufox';
type BrowserLaunchMode = 'launch' | 'connect';

type ChromeConnectRequest = {
  browserURL?: string;
  wsEndpoint?: string;
  autoConnect?: boolean;
  channel?: ChromeChannel;
  userDataDir?: string;
};

type ChromeLaunchRequest = {
  headless?: boolean;
  args?: string[];
  enableV8NativesSyntax?: boolean;
};

interface BrowserControlHandlersDeps {
  collector: CodeCollector;
  pageController: PageController;
  consoleMonitor: ConsoleMonitor;
  getActiveDriver: () => 'chrome' | 'camoufox';
  getCamoufoxManager: () => CamoufoxBrowserManager | null;
  getCamoufoxPage: () => Promise<unknown>;
  getTabRegistry: () => TabRegistry;
  clearAttachedTargetContext: (context: string) => Promise<{
    detached: boolean;
    targetId: string | null;
    type: string | null;
  }>;
  sessionCoordinator?: BrowserSessionCoordinator;
  fleetRouter?: BrowserFleetRouter;
  elicitationBridge?: ElicitationBridge;
  eventBus?: EventBus<ServerEventMap>;
  onBrowserAttachStateChanged?: (snapshot: Partial<BrowserAttachRuntimeSnapshot>) => void;
}

export class BrowserControlHandlers {
  private deps: BrowserControlHandlersDeps;
  private connectOperation: Promise<void> = Promise.resolve();

  constructor(deps: BrowserControlHandlersDeps) {
    this.deps = deps;
  }

  /** Serialize the full connect-and-select transaction against the shared collector. */
  private async runSerializedConnect<T>(operation: () => Promise<T>): Promise<T> {
    const predecessor = this.connectOperation;
    let release!: () => void;
    this.connectOperation = new Promise<void>((resolve) => {
      release = resolve;
    });

    await predecessor;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private pickPreferredAttachPage(
    pages: Array<{ index: number; url: string; title: string }>,
    requestedIndex: number | null,
  ): { selectedIndex: number; selected: { index: number; url: string; title: string } | null } {
    if (pages.length === 0) {
      return { selectedIndex: 0, selected: null };
    }

    if (requestedIndex !== null && requestedIndex >= 0 && requestedIndex < pages.length) {
      return {
        selectedIndex: requestedIndex,
        selected: pages[requestedIndex] ?? null,
      };
    }

    const firstUsableIndex = pages.findIndex(
      (page) => page.url.trim().length > 0 && page.url !== 'about:blank',
    );
    if (firstUsableIndex >= 0) {
      return {
        selectedIndex: firstUsableIndex,
        selected: pages[firstUsableIndex] ?? null,
      };
    }

    return {
      selectedIndex: 0,
      selected: pages[0] ?? null,
    };
  }

  private markMonitoringContextChanged(context: string): void {
    try {
      this.deps.consoleMonitor.markContextChanged();
    } catch (error) {
      logger.warn(
        `[${context}] Failed to mark monitoring context as stale: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async syncTabRegistryWithCollectorPages(context: string): Promise<string | null> {
    try {
      const pages = await this.deps.collector.listPages();
      const registry = this.deps.getTabRegistry();
      for (const page of pages) {
        const known = registry.getTabByIndex(page.index);
        if (known) registry.upsertPage(known.page, page);
      }

      const selected = this.deps.collector.getSelectedPageHandle();
      if (!selected) return registry.getCurrentPageId();
      const meta = pages[selected.index];
      if (!meta) return registry.getCurrentPageId();
      const pageId = registry.upsertPage(selected.page, meta);
      registry.setCurrentPageId(pageId);
      return pageId;
    } catch (error) {
      logger.warn(
        `[${context}] Failed to sync attached tabs into TabRegistry: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private getCurrentSessionId(): string | null {
    const coordinator = this.deps.sessionCoordinator as
      | { getCurrentSessionId?: () => string | null | undefined }
      | undefined;
    return typeof coordinator?.getCurrentSessionId === 'function'
      ? (coordinator.getCurrentSessionId() ?? null)
      : null;
  }

  /**
   * Return the tab context that should accompany browser state responses.
   * TabRegistry is session-scoped, so this is deliberately resolved for every
   * call instead of being cached on the handler instance. Older registry mocks
   * and degraded startup paths only expose getContextMeta, which remains a
   * valid compact fallback.
   */
  private getCurrentTabSnapshot(): {
    pageId: string | null;
    index: number | null;
    url: string | null;
    title: string | null;
    aliases: unknown[];
    staleAliases: string[];
  } {
    const registry = this.deps.getTabRegistry();
    const withSnapshot = registry as unknown as {
      getCurrentTabInfo?: (driver: 'chrome' | 'camoufox') => {
        currentPageId?: string | null;
        currentIndex?: number | null;
        url?: string | null;
        title?: string | null;
        aliases?: unknown[];
        staleAliases?: string[];
      };
    };

    try {
      if (typeof withSnapshot.getCurrentTabInfo === 'function') {
        const info = withSnapshot.getCurrentTabInfo(this.deps.getActiveDriver());
        return {
          pageId: info.currentPageId ?? null,
          index: info.currentIndex ?? null,
          url: info.url ?? null,
          title: info.title ?? null,
          aliases: info.aliases ?? [],
          staleAliases: info.staleAliases ?? [],
        };
      }

      const meta = registry.getContextMeta();
      return {
        pageId: meta.pageId ?? null,
        index: meta.tabIndex ?? null,
        url: meta.url ?? null,
        title: meta.title ?? null,
        aliases: [],
        staleAliases: [],
      };
    } catch (error) {
      logger.debug(
        `[browser_status] Failed to read current tab context: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { pageId: null, index: null, url: null, title: null, aliases: [], staleAliases: [] };
    }
  }

  private getSelectedPageIndex(): number | null {
    try {
      return this.deps.collector.getSelectedPageHandle()?.index ?? null;
    } catch (error) {
      logger.debug(
        `[browser] Failed to read selected page handle: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private getTabRevision(): number | null {
    const registry = this.deps.getTabRegistry() as TabRegistry & {
      getRevision?: () => number;
    };
    return typeof registry.getRevision === 'function' ? registry.getRevision() : null;
  }

  /**
   * Announce that `browser_launch` established a browser session for this
   * session. `mode` is the resolved launch mode the handler actually used
   * (`launch` | `connect`), not a literal — the same value the tool response
   * reports. Fire-and-forget: a missing bus (partial/degraded startup) or a
   * throwing subscriber must never break the launch path.
   */
  private emitBrowserLaunched(mode: BrowserLaunchMode): void {
    emitBusEvent(this.deps.eventBus, 'session:browser_launched', {
      mode,
      timestamp: new Date().toISOString(),
    });
  }

  private parseHeadlessArg(value: unknown): boolean | undefined {
    if (typeof value === 'boolean') {
      return value;
    }

    if (typeof value === 'number') {
      if (value === 1) return true;
      if (value === 0) return false;
      return undefined;
    }

    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(normalized)) {
        return true;
      }
      if (['false', '0', 'no', 'off'].includes(normalized)) {
        return false;
      }
    }

    return undefined;
  }

  private parseChromeConnectRequest(args: Record<string, unknown>): ChromeConnectRequest {
    const channelValue = argString(args, 'channel');
    if (channelValue && !CHROME_CHANNELS.has(channelValue as ChromeChannel)) {
      throw new Error(
        `Invalid channel "${channelValue}". Expected one of: stable, beta, dev, canary.`,
      );
    }

    return {
      browserURL: argString(args, 'browserURL'),
      wsEndpoint: argString(args, 'wsEndpoint'),
      autoConnect: argBool(args, 'autoConnect'),
      userDataDir: argString(args, 'userDataDir'),
      channel: channelValue as ChromeChannel | undefined,
    };
  }

  private parseChromeLaunchRequest(args: Record<string, unknown>): ChromeLaunchRequest {
    const baseArgs = argStringArray(args, 'args');
    const sslKeyLogFile = argString(args, 'sslKeyLogFile');
    // Chrome emits NSS-format TLS secrets to this file when launched with
    // --ssl-key-log; tls_keylog_parse can then decrypt captured traffic.
    const mergedArgs = sslKeyLogFile
      ? [...(baseArgs ?? []), `--ssl-key-log=${sslKeyLogFile}`]
      : baseArgs;
    return {
      headless: this.parseHeadlessArg(args.headless),
      args: mergedArgs,
      enableV8NativesSyntax: argBool(args, 'enableV8NativesSyntax'),
    };
  }

  private parseBrowserLaunchEnum<T extends string>(
    args: Record<string, unknown>,
    key: string,
    allowed: ReadonlySet<T>,
    fallback: T,
  ): T {
    const value = args[key];
    if (value === undefined) {
      return fallback;
    }
    if (typeof value !== 'string' || !allowed.has(value as T)) {
      const actual = typeof value === 'string' ? `"${value}"` : String(value);
      throw new Error(`Invalid ${key} ${actual}. Expected one of: ${[...allowed].join(', ')}.`);
    }
    return value as T;
  }

  private parseBrowserDriver(args: Record<string, unknown>): BrowserDriver {
    return this.parseBrowserLaunchEnum(args, 'driver', BROWSER_DRIVERS, 'chrome');
  }

  private parseBrowserLaunchMode(args: Record<string, unknown>): BrowserLaunchMode {
    return this.parseBrowserLaunchEnum(args, 'mode', BROWSER_LAUNCH_MODES, 'launch');
  }

  private hasChromeConnectRequest(request: ChromeConnectRequest): boolean {
    return Boolean(
      request.browserURL ||
      request.wsEndpoint ||
      request.autoConnect ||
      request.userDataDir ||
      request.channel,
    );
  }

  private describeChromeConnectRequest(request: ChromeConnectRequest): string {
    if (request.wsEndpoint) {
      return request.wsEndpoint;
    }
    if (request.browserURL) {
      return request.browserURL;
    }
    if (request.userDataDir) {
      return `autoConnect:${request.userDataDir}`;
    }
    return `autoConnect:${request.channel ?? 'stable'}`;
  }

  private isAutoConnectRequest(request: ChromeConnectRequest): boolean {
    return Boolean(request.autoConnect || request.userDataDir || request.channel);
  }

  private getAutoConnectApprovalHint(request: ChromeConnectRequest): string | null {
    if (!this.isAutoConnectRequest(request)) {
      return null;
    }
    return (
      'Chrome 144+ autoConnect may prompt for manual approval. Switch to Chrome and click Allow for this client if ' +
      'prompted.'
    );
  }

  private isChromeApprovalError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    // An explicit approval prompt takes precedence even when the connection
    // attempt also reports a timeout or handshake failure.
    if (/remote debugging approval|manual approval|click Allow/i.test(message)) {
      return true;
    }

    // Generic transport failures do not establish that Chrome displayed an
    // approval prompt.
    if (
      /DevToolsActivePort|ECONNREFUSED|timed?\s*out|CDP handshake|handshake did not complete/i.test(
        message,
      )
    ) {
      return false;
    }
    return false;
  }

  private serializeChromeConnectRequest(request: ChromeConnectRequest): string {
    return JSON.stringify({
      browserURL: request.browserURL ?? null,
      wsEndpoint: request.wsEndpoint ?? null,
      autoConnect: request.autoConnect === true,
      channel: request.channel ?? null,
      userDataDir: request.userDataDir ?? null,
    });
  }

  /**
   * Connect to an existing Chrome instance and, only when Chrome explicitly
   * points at its own approval UI, return a resumable request for the connected
   * MCP client to let the user complete that step. The server never attempts to
   * click browser chrome and retries the CDP connection at most once.
   */
  private async connectChromeWithApproval(
    request: ChromeConnectRequest,
    args: Record<string, unknown>,
  ): Promise<ToolResponse | null> {
    const bridge = this.deps.elicitationBridge;
    const approvalHint = this.getAutoConnectApprovalHint(request);
    const resumeToken = argString(args, 'resumeToken');

    if (resumeToken) {
      if (!bridge) {
        return R.fail(
          'This client cannot resume the Chrome approval flow. Start a fresh browser_attach call.',
        )
          .set('approvalHint', approvalHint)
          .json();
      }
      const currentSessionId = this.getCurrentSessionId() ?? 'default';
      const matchesApprovalState = (state: {
        connectRequest?: ChromeConnectRequest;
        sessionId?: string;
      }) =>
        state.sessionId === currentSessionId &&
        !!state.connectRequest &&
        this.serializeChromeConnectRequest(state.connectRequest) ===
          this.serializeChromeConnectRequest(request);

      // Validate the token before looking at the user response, but defer the
      // single-use commit until approval is explicitly confirmed.
      const decoded = bridge.resumeFromState<{
        connectRequest?: ChromeConnectRequest;
        sessionId?: string;
      }>(resumeToken, 'chrome_connect_approval', matchesApprovalState, { consume: false });
      if (!decoded) {
        return R.fail(
          'resumeToken is invalid, expired, bound to another session, or from a different Chrome approval flow. Retry the attach call.',
        )
          .set('approvalHint', approvalHint)
          .json();
      }

      const responses = (args.resumeResponses ?? {}) as Record<string, unknown>;
      if (responses.approved !== true) {
        return R.fail('Chrome connection approval was not confirmed by the user.')
          .set('inputResult', responses.approved === false ? 'declined' : 'incomplete')
          .set('approvalHint', approvalHint)
          .json();
      }

      // Re-validate and atomically consume after approval. A concurrent or
      // later retry can therefore not reuse the token after a failed connect.
      const consumed = bridge.resumeFromState(
        resumeToken,
        'chrome_connect_approval',
        matchesApprovalState,
      );
      if (!consumed) {
        return R.fail(
          'resumeToken is invalid, expired, bound to another session, or already used. Retry the attach call.',
        )
          .set('approvalHint', approvalHint)
          .json();
      }

      try {
        await this.deps.collector.connect(request);
        return null;
      } catch (error) {
        return R.fail(error)
          .set('approvalHint', approvalHint)
          .set('manualApprovalRetried', true)
          .json();
      }
    }

    try {
      await this.deps.collector.connect(request);
      return null;
    } catch (error) {
      if (!bridge || !this.isAutoConnectRequest(request) || !this.isChromeApprovalError(error)) {
        throw error;
      }

      const suspension = bridge.buildInputRequiredSuspension(
        {
          message:
            'Chrome requires approval for this CDP connection. Switch to the Chrome window, click Allow for this client if shown, then confirm that the browser is ready.',
          requestedSchema: {
            type: 'object',
            properties: {
              approved: {
                type: 'boolean',
                title: 'Chrome approval completed',
                description: 'Confirm that the Chrome approval prompt was handled.',
                default: false,
              },
            },
            required: ['approved'],
          },
        },
        { connectRequest: request, sessionId: this.getCurrentSessionId() ?? 'default' },
        {
          ttlMs: 10 * 60_000,
          kind: 'chrome_connect_approval',
          instruction:
            'After clicking Allow in Chrome, repeat the same call with the returned requestState as resumeToken and set resumeResponses.approved to true.',
        },
      );
      return bridge.suspensionToResponse(suspension);
    }
  }

  private shouldAttemptLinuxHeadfulFallback(
    headlessArg: boolean | undefined,
    error: unknown,
  ): boolean {
    const requestedHeadful =
      headlessArg === false ||
      (headlessArg === undefined && !readEnvBoolean('PUPPETEER_HEADLESS', false));
    const linuxRuntime =
      process.platform === 'linux' || readEnvBoolean('JSHOOK_FORCE_LINUX_FALLBACK', false);
    if (!requestedHeadful || !linuxRuntime) {
      return false;
    }

    const message = error instanceof Error ? error.message : String(error);
    return /Missing X server|cannot open display|Failed to launch the browser process|ozone|No protocol specified|X11|Wayland|DevToolsActivePort/i.test(
      message,
    );
  }

  private async persistHeadlessEnv(value: 'true' | 'false'): Promise<void> {
    try {
      let envContent = '';
      try {
        envContent = await readFile(projectEnvPath, 'utf-8');
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code !== 'ENOENT') {
          throw error;
        }
      }

      const nextLine = `PUPPETEER_HEADLESS=${value}`;
      const updated = /^PUPPETEER_HEADLESS=.*$/m.test(envContent)
        ? envContent.replace(/^PUPPETEER_HEADLESS=.*$/m, nextLine)
        : `${envContent.trimEnd()}\n${nextLine}\n`;

      await writeFile(projectEnvPath, updated, 'utf-8');
    } catch (error) {
      logger.warn(`Failed to persist PUPPETEER_HEADLESS=${value} to .env: ${String(error)}`);
    }
  }

  async handleBrowserLaunch(args: Record<string, unknown>): Promise<ToolResponse> {
    return this.runSerializedConnect(() => this.handleBrowserLaunchInner(args));
  }

  private async handleBrowserLaunchInner(args: Record<string, unknown>): Promise<ToolResponse> {
    let claimedLease: { alreadyOwned: boolean; totalOwners: number } | undefined;
    const sessionId = this.getCurrentSessionId() ?? '';
    try {
      const driver = this.parseBrowserDriver(args);
      const mode = this.parseBrowserLaunchMode(args);
      const lease = this.deps.sessionCoordinator?.getBrowserLease(sessionId);

      const leaseBlock = browserLaunchLeaseBlock(mode, lease);
      if (leaseBlock) return leaseBlock;

      if (driver === 'camoufox') {
        return camoufoxLaunchResponse(mode, args);
      }

      if (mode === 'connect') {
        return await this.connectChromeBrowser(args, sessionId);
      }

      const launchRequest = this.parseChromeLaunchRequest(args);
      try {
        const launch = await this.deps.collector.launch(launchRequest);
        // Claim immediately after a successful launch. Tab discovery and
        // registry synchronization below can fail, so keep the claim in scope
        // for rollback by the outer catch.
        claimedLease = this.deps.sessionCoordinator?.claimBrowserLease(sessionId);
        if (launch.action === 'relaunched') {
          this.markMonitoringContextChanged('browser_launch_relaunch');
        }

        // Auto-select the first tab so page_navigate / page_evaluate work immediately after launch.
        const { pages, claim, currentPage } = await this.finishLaunch(
          'browser_launch',
          sessionId,
          claimedLease,
        );

        const status = await this.deps.collector.getStatus();

        this.emitBrowserLaunched('launch');

        return R.ok()
          .merge({
            driver: 'chrome',
            message:
              launch.action === 'relaunched'
                ? 'Browser relaunched successfully'
                : 'Browser launched successfully',
            launchAction: launch.action,
            relaunchReason: launch.reason ?? null,
            v8NativeSyntaxEnabled: launch.launchOptions.v8NativeSyntaxEnabled,
            launchArgs: launch.launchOptions.args,
            selectedIndex: pages.length > 0 ? 0 : null,
            currentUrl: currentPage?.url ?? null,
            currentTitle: currentPage?.title ?? null,
            totalPages: pages.length,
            browserSessionOwners: claim?.totalOwners ?? 1,
            status,
          })
          .json();
      } catch (error) {
        if (!this.shouldAttemptLinuxHeadfulFallback(launchRequest.headless, error)) {
          throw error;
        }
        if (claimedLease && !claimedLease.alreadyOwned) {
          this.deps.sessionCoordinator?.releaseBrowserLease(sessionId);
        }
        claimedLease = undefined;

        const reason = error instanceof Error ? error.message : String(error);
        logger.warn(`Headful launch failed on Linux, fallback to headless=true: ${reason}`);
        await this.persistHeadlessEnv('true');
        const launch = await this.deps.collector.launch({
          ...launchRequest,
          headless: true,
        });
        claimedLease = this.deps.sessionCoordinator?.claimBrowserLease(sessionId);
        const { pages, claim, currentPage } = await this.finishLaunch(
          'browser_launch_fallback',
          sessionId,
          claimedLease,
        );
        const fallbackStatus = await this.deps.collector.getStatus();

        this.emitBrowserLaunched('launch');

        return R.ok()
          .merge({
            driver: 'chrome',
            message: 'Browser launched with Linux fallback (headless=true)',
            launchAction: launch.action,
            relaunchReason: launch.reason ?? null,
            v8NativeSyntaxEnabled: launch.launchOptions.v8NativeSyntaxEnabled,
            launchArgs: launch.launchOptions.args,
            selectedIndex: pages.length > 0 ? 0 : null,
            currentUrl: currentPage?.url ?? null,
            currentTitle: currentPage?.title ?? null,
            totalPages: pages.length,
            browserSessionOwners: claim?.totalOwners ?? 1,
            status: fallbackStatus,
            fallback: {
              applied: true,
              reason:
                'Headful browser is unavailable in current Linux runtime; switched to headless and updated .env',
              newEnv: 'PUPPETEER_HEADLESS=true',
            },
          })
          .json();
      }
    } catch (error) {
      if (claimedLease && !claimedLease.alreadyOwned) {
        this.deps.sessionCoordinator?.releaseBrowserLease(sessionId);
      }
      return R.fail(error).json();
    }
  }

  async handleBrowserClose(_args: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const sessionId = this.getCurrentSessionId();
      try {
        await this.deps.consoleMonitor.disable();
      } catch (error) {
        logger.warn(
          `[browser_close] Failed to disable the calling session monitor: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const release = this.deps.sessionCoordinator?.releaseBrowserLease(sessionId);
      this.deps.sessionCoordinator?.clearSessionContext(sessionId);
      if (release && release.remainingOwners > 0) {
        return R.ok()
          .merge({
            message: 'Browser session released; shared Chrome connection remains active',
            browserClosed: false,
            remainingSessionOwners: release.remainingOwners,
          })
          .json();
      }
      await this.deps.collector.close();
      this.deps.sessionCoordinator?.clearBrowserLeases();
      // Only reachable when this session was the last owner, so the browser was
      // actually torn down (the shared-lease branch above returns early). The
      // reason is the operation that caused the close — the `browser_close`
      // tool this handler serves — not a fabricated value.
      emitBusEvent(this.deps.eventBus, 'session:browser_closed', {
        reason: 'browser_close',
        timestamp: new Date().toISOString(),
      });
      return R.ok()
        .merge({
          message: 'Browser closed successfully',
          browserClosed: true,
          remainingSessionOwners: 0,
        })
        .json();
    } catch (e) {
      return R.fail(e).json();
    }
  }

  async handleBrowserStatus(_args: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const status = await this.deps.collector.getStatus();
      const currentTab = this.getCurrentTabSnapshot();
      const attachedTarget = this.deps.collector.getAttachedTargetInfo();
      const browserPid = this.deps.collector.getChromePid();
      const sessionId = this.getCurrentSessionId();
      const coordinator = this.deps.sessionCoordinator as
        | {
            getBrowserLease?: (id: string | null) => unknown;
            getQueueStats?: () => unknown;
          }
        | undefined;
      const lease =
        typeof coordinator?.getBrowserLease === 'function'
          ? coordinator.getBrowserLease(sessionId)
          : undefined;
      const statusRecord = status as Record<string, unknown>;
      const connected =
        typeof statusRecord.connected === 'boolean'
          ? statusRecord.connected
          : typeof statusRecord.running === 'boolean'
            ? statusRecord.running
            : null;

      return R.ok()
        .merge({
          driver: 'chrome',
          ...status,
          state: connected === null ? 'unknown' : connected ? 'ready' : 'disconnected',
          stateCheckedAt: new Date().toISOString(),
          currentTab,
          attachedTarget,
          browserPid,
          browserLease: lease ?? null,
          recoverable: connected === false,
          reconnectHint:
            connected === false
              ? 'Call browser_launch or browser_attach to restore a browser connection.'
              : null,
          scheduler:
            typeof coordinator?.getQueueStats === 'function'
              ? coordinator.getQueueStats()
              : undefined,
          fleet:
            typeof this.deps.fleetRouter?.getStats === 'function'
              ? this.deps.fleetRouter.getStats()
              : undefined,
          tabRevision: this.getTabRevision(),
        })
        .json();
    } catch (e) {
      return R.fail(e)
        .set('driver', 'chrome')
        .set('state', 'unavailable')
        .set('stateCheckedAt', new Date().toISOString())
        .set('currentTab', this.getCurrentTabSnapshot())
        .set('attachedTarget', this.deps.collector.getAttachedTargetInfo())
        .set('browserPid', this.deps.collector.getChromePid())
        .set('recoverable', true)
        .set(
          'reconnectHint',
          'Call browser_launch or browser_attach to restore a browser connection.',
        )
        .json();
    }
  }

  async handleBrowserListTabs(args: Record<string, unknown>): Promise<ToolResponse> {
    return this.runSerializedConnect(() => this.handleBrowserListTabsInner(args));
  }

  private async handleBrowserListTabsInner(args: Record<string, unknown>): Promise<ToolResponse> {
    let connectRequest: ChromeConnectRequest = {};
    try {
      connectRequest = this.parseChromeConnectRequest(args);
      if (this.hasChromeConnectRequest(connectRequest)) {
        const approvalResponse = await this.connectChromeWithApproval(connectRequest, args);
        if (approvalResponse) return approvalResponse;
      }

      const pages = await this.deps.collector.listPages();
      const registry = this.deps.getTabRegistry();
      await this.syncTabRegistryWithCollectorPages('browser_list_tabs');
      const currentInfo = registry.getContextMeta();

      const enrichedPages = pages.map((page: { index: number; url: string; title: string }) => {
        const tab = registry.getTabByIndex(page.index);
        return {
          ...page,
          pageId: tab?.pageId ?? null,
          aliases: tab?.aliases ?? [],
          isCurrent:
            (tab?.pageId !== undefined && tab?.pageId === currentInfo.pageId) ||
            (tab?.pageId === undefined && page.index === currentInfo.tabIndex),
        };
      });

      const stalePages =
        typeof (registry as unknown as { listAllTabs?: () => unknown[] }).listAllTabs === 'function'
          ? (registry as unknown as { listAllTabs: () => Array<Record<string, unknown>> })
              .listAllTabs()
              .filter((tab) => tab.stale === true)
              .map((tab) => ({
                pageId: tab.pageId ?? null,
                index: tab.index ?? null,
                url: tab.url ?? null,
                title: tab.title ?? null,
                aliases: tab.aliases ?? [],
              }))
          : [];

      return R.ok()
        .merge({
          count: pages.length,
          pages: enrichedPages,
          currentPageId: currentInfo.pageId,
          currentIndex: currentInfo.tabIndex,
          currentTab: this.getCurrentTabSnapshot(),
          stalePages,
          tabRevision: this.getTabRevision(),
          autoConnect: this.isAutoConnectRequest(connectRequest),
          manualApprovalMayBeRequired: this.isAutoConnectRequest(connectRequest),
          approvalHint: this.getAutoConnectApprovalHint(connectRequest),
          manualApprovalCompleted: Boolean(argString(args, 'resumeToken')),
          hint: 'Use browser_select_tab(index=N) to switch to a specific tab',
        })
        .json();
    } catch (error) {
      return R.fail(error)
        .set(
          'hint',
          'Make sure browser is attached via browser_attach first, or provide browserURL/autoConnect. Chrome 144+' +
            ' autoConnect may require manual approval in the Chrome window.',
        )
        .set('approvalHint', this.getAutoConnectApprovalHint(connectRequest))
        .json();
    }
  }

  async handleBrowserSelectTab(args: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const index = argNumber(args, 'index');
      const requestedPageId = argString(args, 'pageId');
      const urlPattern = argString(args, 'urlPattern');
      const titlePattern = argString(args, 'titlePattern');
      const registry = this.deps.getTabRegistry();

      let effectiveIndex = index;
      if (effectiveIndex === undefined && requestedPageId !== undefined) {
        const tabById = registry.getTabById(requestedPageId);
        if (!tabById || tabById.stale) {
          const reason = tabById?.stale ? 'stale' : 'unknown';
          return R.fail(
            `${reason === 'stale' ? 'Stale' : 'Unknown'} pageId "${requestedPageId}". Call browser_list_tabs to refresh the tab list.`,
          )
            .set('availablePages', registry.listTabs())
            .set('recoverable', true)
            .set(
              'reconnectHint',
              'Refresh tabs with browser_list_tabs, then retry with a current pageId.',
            )
            .json();
        }
        effectiveIndex = tabById.index;
      }

      if (effectiveIndex !== undefined) {
        const clearedTarget = await this.deps.clearAttachedTargetContext('browser_select_tab');
        await this.deps.collector.selectPage(effectiveIndex);
        let selectedPages: Array<{ index: number; url: string; title: string }> = [];
        try {
          selectedPages = await this.deps.collector.listPages();
          await this.syncTabRegistryWithCollectorPages('browser_select_tab');
        } catch (error) {
          logger.warn(
            '[browser_select_tab] Selection succeeded but verification snapshot failed: ' +
              (error instanceof Error ? error.message : String(error)),
          );
        }
        const selected = selectedPages[effectiveIndex];
        const tab = registry.setCurrentByIndex(effectiveIndex);
        const selectedHandleIndex = this.getSelectedPageIndex();
        if (tab?.pageId || clearedTarget.detached) {
          this.markMonitoringContextChanged('browser_select_tab');
        }
        return R.ok()
          .merge({
            selectedIndex: effectiveIndex,
            selectedPageId: tab?.pageId ?? null,
            tabRevision: this.getTabRevision(),
            url: selected?.url,
            title: selected?.title,
            contextSwitched: true,
            selectionVerified: selectedHandleIndex === effectiveIndex,
            currentTab: this.getCurrentTabSnapshot(),
            detachedCdpTarget: clearedTarget.detached,
            detachedCdpTargetId: clearedTarget.targetId,
            monitoringBindingDeferred: Boolean(tab?.pageId),
            networkMonitoringEnabled: false,
            consoleMonitoringEnabled: false,
          })
          .json();
      }

      const pages = await this.deps.collector.listPages();
      let matchIndex = -1;
      for (const page of pages) {
        if (urlPattern && page.url.includes(urlPattern)) {
          matchIndex = page.index;
          break;
        }
        if (titlePattern && page.title.includes(titlePattern)) {
          matchIndex = page.index;
          break;
        }
      }

      if (matchIndex === -1) {
        return R.fail('No matching tab found').set('availablePages', pages).json();
      }

      const clearedTarget = await this.deps.clearAttachedTargetContext('browser_select_tab');
      await this.deps.collector.selectPage(matchIndex);
      let selectedPages: Array<{ index: number; url: string; title: string }> = [];
      try {
        selectedPages = await this.deps.collector.listPages();
        await this.syncTabRegistryWithCollectorPages('browser_select_tab');
      } catch (error) {
        logger.warn(
          '[browser_select_tab] Selection succeeded but verification snapshot failed: ' +
            (error instanceof Error ? error.message : String(error)),
        );
      }
      const selected = selectedPages[matchIndex] ?? pages[matchIndex];
      const tab = registry.setCurrentByIndex(matchIndex);
      const selectedHandleIndex = this.getSelectedPageIndex();
      if (tab?.pageId || clearedTarget.detached) {
        this.markMonitoringContextChanged('browser_select_tab');
      }
      return R.ok()
        .merge({
          selectedIndex: matchIndex,
          selectedPageId: tab?.pageId ?? null,
          tabRevision: this.getTabRevision(),
          url: selected?.url,
          title: selected?.title,
          contextSwitched: true,
          selectionVerified: selectedHandleIndex === matchIndex,
          currentTab: this.getCurrentTabSnapshot(),
          detachedCdpTarget: clearedTarget.detached,
          detachedCdpTargetId: clearedTarget.targetId,
          monitoringBindingDeferred: Boolean(tab?.pageId),
          networkMonitoringEnabled: false,
          consoleMonitoringEnabled: false,
        })
        .json();
    } catch (error) {
      return R.fail(error).json();
    }
  }

  async handleBrowserAttach(args: Record<string, unknown>): Promise<ToolResponse> {
    return this.runSerializedConnect(() => this.handleBrowserAttachInner(args));
  }

  private async handleBrowserAttachInner(args: Record<string, unknown>): Promise<ToolResponse> {
    let connectRequest: ChromeConnectRequest | null = null;
    let claimedLease: { alreadyOwned: boolean; totalOwners: number } | undefined;
    const sessionId = this.getCurrentSessionId();
    try {
      connectRequest = this.parseChromeConnectRequest(args);

      if (!this.hasChromeConnectRequest(connectRequest)) {
        return R.fail(
          'browserURL, wsEndpoint, autoConnect, userDataDir, or channel is required',
        ).json();
      }

      const existingLease = this.deps.sessionCoordinator?.getBrowserLease(sessionId);
      const approvalResponse = await this.connectChromeWithApproval(connectRequest, args);
      if (approvalResponse) return approvalResponse;
      // Claim immediately after collector.connect succeeds. The remaining
      // tab/monitor setup is then owned by this session and can be rolled back
      // cleanly if any setup step fails.
      claimedLease = this.deps.sessionCoordinator?.claimBrowserLease(sessionId);
      const clearedTarget = await this.deps.clearAttachedTargetContext('browser_attach');

      const { pageIndexProvided, requestedIndex } = parseAttachPageIndex(args);
      const { pages, isolatedTabCreated, selectedIndex } = await this.selectAttachPage(
        pageIndexProvided,
        requestedIndex,
        existingLease,
      );

      const registry = this.deps.getTabRegistry();
      const syncedPageId = await this.syncTabRegistryWithCollectorPages('browser_attach');
      const actualIndex = pages.length > 0 ? Math.min(selectedIndex, pages.length - 1) : 0;
      const tab = syncedPageId
        ? registry.getTabById(syncedPageId)
        : pages.length > 0
          ? registry.setCurrentByIndex(actualIndex)
          : null;
      const selected = pages[actualIndex];
      const pageHandleReady = Boolean(tab?.pageId);
      const browserPid = this.deps.collector.getChromePid();
      const capabilities = {
        pageControllerReady: pageHandleReady,
        v8InspectorReady: pageHandleReady,
        memoryRendererPidReady: browserPid !== null,
      };
      if (pageHandleReady) {
        this.markMonitoringContextChanged('browser_attach');
      }

      const status = await this.deps.collector.getStatus();
      const attachedTargetInfo = this.deps.collector.getAttachedTargetInfo();
      this.deps.onBrowserAttachStateChanged?.({
        endpoint: this.describeChromeConnectRequest(connectRequest),
        selectedIndex: actualIndex,
        selectedUrl: selected?.url ?? null,
        selectedTitle: selected?.title ?? null,
        selectedTargetId: attachedTargetInfo?.targetId ?? null,
        browserPid,
        attachedAt: new Date().toISOString(),
      });

      return R.ok()
        .merge({
          message: 'Attached to existing browser successfully',
          endpoint: this.describeChromeConnectRequest(connectRequest),
          autoConnect: this.isAutoConnectRequest(connectRequest),
          channel: connectRequest.channel ?? null,
          userDataDir: connectRequest.userDataDir ?? null,
          manualApprovalMayBeRequired: this.isAutoConnectRequest(connectRequest),
          approvalHint: this.getAutoConnectApprovalHint(connectRequest),
          selectedIndex: actualIndex,
          selectedPageId: tab?.pageId ?? null,
          currentUrl: selected?.url ?? null,
          currentTitle: selected?.title ?? null,
          totalPages: pages.length,
          connectionReused: Boolean(existingLease?.owned || existingLease?.otherOwners),
          sessionIsolation: resolveSessionIsolation(
            isolatedTabCreated,
            pageIndexProvided,
            existingLease,
          ),
          browserSessionOwners: claimedLease?.totalOwners ?? 1,
          contextSwitched: pages.length > 0,
          detachedCdpTarget: clearedTarget.detached,
          detachedCdpTargetId: clearedTarget.targetId,
          monitoringBindingDeferred: pageHandleReady,
          networkMonitoringEnabled: false,
          consoleMonitoringEnabled: false,
          takeoverReady: pageHandleReady,
          tabRevision: this.getTabRevision(),
          manualApprovalCompleted: Boolean(argString(args, 'resumeToken')),
          capabilities,
          note: pageHandleReady
            ? 'Monitoring will auto-rebind on the next console/network operation for the selected tab.'
            : 'Connected to existing Chrome, but the selected tab does not currently expose a stable Puppeteer Page' +
              ' handle. Tab discovery still works; try selecting a different tab or navigate the tab and retry. ' +
              'V8/page-bound tools will degrade until a stable Page handle is available.',
          status,
        })
        .json();
    } catch (error) {
      if (claimedLease && !claimedLease.alreadyOwned) {
        this.deps.sessionCoordinator?.releaseBrowserLease(sessionId);
      }
      this.deps.onBrowserAttachStateChanged?.({
        endpoint: connectRequest ? this.describeChromeConnectRequest(connectRequest) : null,
      });
      return R.fail(error)
        .set('approvalHint', this.getAutoConnectApprovalHint(connectRequest ?? {}))
        .json();
    }
  }
  /** Post-launch bookkeeping shared by the normal and Linux-fallback paths:
   * auto-select the first tab, sync the registry, claim the lease and
   * broadcast the attach state. */
  private async finishLaunch(
    registrySyncTag: string,
    sessionId: string,
    preclaimedLease?: { totalOwners?: number } | null,
  ): Promise<{
    pages: Awaited<ReturnType<CodeCollector['listPages']>>;
    claim: { totalOwners?: number } | null | undefined;
    currentPage: Awaited<ReturnType<CodeCollector['listPages']>>[number] | undefined;
  }> {
    const claim = preclaimedLease ?? this.deps.sessionCoordinator?.claimBrowserLease(sessionId);
    const pages = await this.deps.collector.listPages();
    if (pages.length > 0) {
      await this.deps.collector.selectPage(0);
      await this.syncTabRegistryWithCollectorPages(registrySyncTag);
    }
    const currentPage = pages[0];
    this.deps.onBrowserAttachStateChanged?.({
      endpoint: null,
      selectedIndex: pages.length > 0 ? 0 : null,
      selectedUrl: currentPage?.url ?? null,
      selectedTitle: currentPage?.title ?? null,
      selectedTargetId: null,
      browserPid: this.deps.collector.getChromePid(),
      rendererPid: null,
      attachedAt: new Date().toISOString(),
    });
    return { pages, claim, currentPage };
  }

  /** Chrome connect mode: validate the connect request, attach, claim the
   * lease and describe the attached endpoint. */
  private async connectChromeBrowser(
    args: Record<string, unknown>,
    sessionId: string,
  ): Promise<ToolResponse> {
    let connectRequest: ChromeConnectRequest;
    try {
      connectRequest = this.parseChromeConnectRequest(args);
    } catch (error) {
      return R.fail(error).json();
    }

    if (!this.hasChromeConnectRequest(connectRequest)) {
      return R.fail(
        'browserURL, wsEndpoint, autoConnect, userDataDir, or channel is required for chrome connect mode.',
      ).json();
    }

    const existingLease = this.deps.sessionCoordinator?.getBrowserLease(sessionId);
    const approvalResponse = await this.connectChromeWithApproval(connectRequest, args);
    if (approvalResponse) return approvalResponse;
    // Claim immediately after collector.connect succeeds. The remaining
    // target, tab, registry, and status setup can fail and must roll back a
    // newly-created lease instead of leaving the browser unowned.
    const claimedLease = this.deps.sessionCoordinator?.claimBrowserLease(sessionId);
    try {
      const clearedTarget = await this.deps.clearAttachedTargetContext('browser_launch_connect');
      const { pages, isolatedTabCreated, selectedIndex } = await this.selectAttachPage(
        false,
        0,
        existingLease,
      );
      const registry = this.deps.getTabRegistry();
      const syncedPageId = await this.syncTabRegistryWithCollectorPages('browser_launch_connect');
      const actualIndex = pages.length > 0 ? Math.min(selectedIndex, pages.length - 1) : 0;
      const tab =
        syncedPageId && typeof (registry as { getTabById?: unknown }).getTabById === 'function'
          ? registry.getTabById(syncedPageId)
          : pages.length > 0
            ? registry.setCurrentByIndex(actualIndex)
            : null;
      const selected = pages[actualIndex];
      const status = await this.deps.collector.getStatus();

      this.emitBrowserLaunched('connect');

      return R.ok()
        .merge({
          driver: 'chrome',
          mode: 'connect',
          endpoint: this.describeChromeConnectRequest(connectRequest),
          autoConnect: this.isAutoConnectRequest(connectRequest),
          channel: connectRequest.channel ?? null,
          userDataDir: connectRequest.userDataDir ?? null,
          manualApprovalMayBeRequired: this.isAutoConnectRequest(connectRequest),
          approvalHint: this.getAutoConnectApprovalHint(connectRequest),
          message: 'Connected to existing Chrome browser successfully',
          selectedIndex: pages.length > 0 ? actualIndex : null,
          selectedPageId: tab?.pageId ?? null,
          currentUrl: selected?.url ?? null,
          currentTitle: selected?.title ?? null,
          totalPages: pages.length,
          sessionIsolation: resolveSessionIsolation(isolatedTabCreated, false, existingLease),
          contextSwitched: pages.length > 0,
          detachedCdpTarget: clearedTarget.detached,
          detachedCdpTargetId: clearedTarget.targetId,
          tabRevision: this.getTabRevision(),
          manualApprovalCompleted: Boolean(argString(args, 'resumeToken')),
          browserSessionOwners: claimedLease?.totalOwners ?? 1,
          status,
        })
        .json();
    } catch (error) {
      if (claimedLease && !claimedLease.alreadyOwned) {
        this.deps.sessionCoordinator?.releaseBrowserLease(sessionId);
      }
      throw error;
    }
  }

  /** Attach target selection: isolated tab when joining a shared browser, else
   * the preferred page. Returns the fresh page list plus the selected index. */
  private async selectAttachPage(
    pageIndexProvided: boolean,
    requestedIndex: number,
    existingLease: { owned?: boolean; otherOwners?: number } | null | undefined,
  ): Promise<{
    pages: Awaited<ReturnType<CodeCollector['listPages']>>;
    isolatedTabCreated: boolean;
    selectedIndex: number;
  }> {
    let pages = await this.deps.collector.listPages();
    let isolatedTabCreated = false;
    if (
      !pageIndexProvided &&
      existingLease &&
      !existingLease.owned &&
      (existingLease.otherOwners ?? 0) > 0
    ) {
      await this.deps.collector.createPage();
      pages = await this.deps.collector.listPages();
      isolatedTabCreated = pages.length > 0;
    }
    const preferred = isolatedTabCreated
      ? { selectedIndex: pages.length - 1, selected: pages.at(-1) ?? null }
      : this.pickPreferredAttachPage(pages, pageIndexProvided ? requestedIndex : null);
    const selectedIndex = preferred.selectedIndex;

    if (pages.length > 0) {
      await this.deps.collector.selectPage(selectedIndex);
      if (requestedIndex !== selectedIndex) {
        logger.warn(
          `[browser_attach] requested pageIndex ${requestedIndex} resolved to ${selectedIndex}; ` +
            `preferred non-blank target when available`,
        );
      }
    }
    return { pages, isolatedTabCreated, selectedIndex };
  }
}

/** Refuse launch/connect combinations that would steal or hijack another
 * session's browser lease. Returns the failure response or null when allowed. */
function browserLaunchLeaseBlock(
  mode: string,
  lease: { owned?: boolean; otherOwners: number } | null | undefined,
): ReturnType<typeof R.fail>['json'] extends () => infer T ? T | null : never {
  if (mode === 'launch' && lease && lease.otherOwners > 0) {
    return R.fail(
      `browser_launch is blocked while ${lease.otherOwners} other browser session(s) are active. ` +
        'Use browser_attach to share the existing Chrome connection without replacing it.',
    ).json();
  }
  if (mode === 'connect' && lease && !lease.owned && lease.otherOwners > 0) {
    return R.fail(
      'browser_launch(mode="connect") cannot join a browser owned by another session because it does not ' +
        'allocate an isolated tab. Use browser_attach instead.',
    ).json();
  }
  return null;
}

/** Camoufox launch/connect responses (no Chrome session coordination). */
function camoufoxLaunchResponse(mode: string, args: Record<string, unknown>) {
  if (mode === 'connect') {
    const wsEndpoint = argString(args, 'wsEndpoint');
    if (!wsEndpoint) {
      return R.fail(
        'wsEndpoint is required for connect mode. Use camoufox_server({ action: "launch" }) first to get a ' +
          'wsEndpoint.',
      ).json();
    }
    return R.ok()
      .merge({
        driver: 'camoufox',
        mode: 'connect',
        wsEndpoint,
        message: 'Connected to Camoufox server. Use page_navigate to begin.',
      })
      .json();
  }

  return R.ok()
    .merge({
      driver: 'camoufox',
      mode: 'launch',
      message: 'Camoufox (Firefox) browser launched',
      note:
        'Use page_navigate to begin. CDP debugger is limited in Firefox; network_enable and console_monitor({ ' +
        'action: "enable" }) use Playwright events and are fully supported.',
    })
    .json();
}

/** Parse `pageIndex`: reports whether it was supplied and the numeric value. */
function parseAttachPageIndex(args: Record<string, unknown>): {
  pageIndexProvided: boolean;
  requestedIndex: number;
} {
  const rawPageIndex = args.pageIndex;
  const pageIndexProvided =
    rawPageIndex !== undefined &&
    rawPageIndex !== null &&
    !(typeof rawPageIndex === 'string' && rawPageIndex.trim() === '');
  const pageIndex =
    typeof rawPageIndex === 'number'
      ? rawPageIndex
      : typeof rawPageIndex === 'string' && rawPageIndex.trim() !== ''
        ? Number(rawPageIndex)
        : 0;
  return { pageIndexProvided, requestedIndex: Number.isFinite(pageIndex) ? pageIndex : 0 };
}

/** How the attach shares the browser: dedicated → explicit shared → existing. */
function resolveSessionIsolation(
  isolatedTabCreated: boolean,
  pageIndexProvided: boolean,
  existingLease: { otherOwners?: number } | null | undefined,
): string {
  if (isolatedTabCreated) return 'dedicated-tab';
  if (pageIndexProvided && existingLease?.otherOwners) return 'explicit-shared-tab';
  return 'existing-tab';
}
