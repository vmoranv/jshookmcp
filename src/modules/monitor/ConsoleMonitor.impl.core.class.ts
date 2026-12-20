import type { CodeCollector } from '@modules/collector/CodeCollector';
import type { CDPSessionLike } from '@modules/browser/CDPSessionLike';
import { logger } from '@utils/logger';
import { NetworkMonitor } from '@modules/monitor/NetworkMonitor';
import { PlaywrightNetworkMonitor } from '@modules/monitor/PlaywrightNetworkMonitor';
import type { NetworkMonitorLike } from '@modules/monitor/NetworkMonitor.types';
import { FetchInterceptor } from '@modules/monitor/FetchInterceptor';
import type {
  FetchInterceptRule,
  FetchInterceptRuleInput,
} from '@modules/monitor/FetchInterceptor';
import { createCDPSessionWithTimeout } from '@modules/monitor/cdp-utils';
import {
  clearExceptionsCore,
  clearLogsCore,
  getExceptionsCore,
  getLogsCore,
  getPreservedNavigationInfoCore,
  getStatsCore,
} from '@modules/monitor/ConsoleMonitor.impl.core.logs';
import {
  clearInjectedBuffersCore,
  clearNetworkRecordsCore,
  getAllJavaScriptResponsesCore,
  getFetchRequestsCore,
  getNetworkActivityCore,
  getNetworkRequestsCore,
  getNetworkResponsesCore,
  getNetworkStatsCore,
  getNetworkStatusCore,
  getResponseBodyCore,
  getXHRRequestsCore,
  injectFetchInterceptorCore,
  injectXHRInterceptorCore,
  isNetworkEnabledCore,
  resetInjectedInterceptorsCore,
} from '@modules/monitor/ConsoleMonitor.impl.core.network';
import {
  clearObjectCacheCore,
  inspectObjectCore,
} from '@modules/monitor/ConsoleMonitor.impl.core.object-cache';
import type { InspectedObjectProperties } from '@modules/monitor/ConsoleMonitor.impl.core.object-cache';
import {
  clearDynamicScriptBufferCore,
  enableDynamicScriptMonitoringCore,
  getDynamicScriptsCore,
  injectFunctionTracerCore,
  injectPropertyWatcherCore,
  resetDynamicScriptMonitoringCore,
} from '@modules/monitor/ConsoleMonitor.impl.core.dynamic';
import type {
  CdpRemoteObject,
  ConsoleMessage,
  ExceptionInfo,
  PageFrameNavigatedEvent,
  PlaywrightConsoleMessageLike,
  PlaywrightFrameLike,
  RuntimeEvaluateResult,
} from './ConsoleMonitor.types';
import {
  appendExternalConsoleMessage,
  cdpSendWithTimeout,
  detachPlaywrightNavigationListener,
  disableCore,
  doEnableCdpCore,
  enablePlaywrightCore,
} from './ConsoleMonitor.impl.core.session';
export type { NetworkRequest, NetworkResponse } from '@modules/monitor/NetworkMonitor';
export type {
  FetchInterceptRule,
  FetchInterceptRuleInput,
} from '@modules/monitor/FetchInterceptor';
export type { ConsoleMessage, StackFrame, ExceptionInfo } from './ConsoleMonitor.types';

type PlaywrightNetworkMonitorPage = ConstructorParameters<typeof PlaywrightNetworkMonitor>[0];

const SESSION_HEALTH_PROBE_TIMEOUT_MS = 3000;
const ZOMBIE_DETACH_TIMEOUT_MS = 500;

/**
 * Detach an unresponsive CDP session on a best-effort basis with a short timeout.
 *
 * @param session - CDP session to detach before creating a replacement.
 */
async function detachZombieSession(session: { detach?: () => unknown }): Promise<void> {
  const detachFn = session.detach;
  if (typeof detachFn !== 'function') {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const detachPromise = Promise.resolve().then(() => detachFn.call(session));
    void detachPromise.catch(() => undefined);
    await Promise.race([
      detachPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ZOMBIE_DETACH_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } catch {
    // Best-effort detach for dead or half-open CDP sockets.
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export class ConsoleMonitor {
  private collector: CodeCollector;
  private cdpSession: CDPSessionLike | null = null;
  private networkMonitor: NetworkMonitorLike | null = null;
  /** Remembered ExtraInfo opt-in so monitors created by later enable() calls inherit it. */
  private captureExtraInfoOptIn = false;

  /**
   * Opt the next (or current) network monitor into wire-level ExtraInfo
   * capture. Applies to the live CDP monitor when present and is remembered so
   * monitors created by later enable() calls inherit the opt-in.
   * No-op on the Playwright path (ExtraInfo events are CDP-only).
   */
  // fallow-ignore-next-line unused-class-member -- surface for the network domain's opt-in flow
  setCaptureExtraInfo(enabled: boolean): void {
    this.captureExtraInfoOptIn = enabled;
    const monitor = this.networkMonitor as { setCaptureExtraInfo?: (v: boolean) => void } | null;
    monitor?.setCaptureExtraInfo?.(enabled);
  }

  getNetworkMonitorForInspection(): NetworkMonitorLike | null {
    return this.networkMonitor;
  }
  private fetchInterceptor: FetchInterceptor | null = null;
  private playwrightNetworkMonitor: PlaywrightNetworkMonitor | null = null;
  private playwrightPage: unknown = null;
  private usingManagedTargetSession = false;
  private contextSwitchPending = false;
  private playwrightConsoleHandler: ((msg: PlaywrightConsoleMessageLike) => void) | null = null;
  private playwrightErrorHandler: ((error: Error) => void) | null = null;
  private messages: ConsoleMessage[] = [];
  private readonly MAX_MESSAGES = 1000;
  /** Snapshot buffers of the last main-frame navigations, oldest first. */
  private preservedNavigations: ConsoleMessage[][] = [];
  private readonly MAX_PRESERVED_NAVIGATIONS = 3;
  private cdpFrameNavigatedHandler: ((params: PageFrameNavigatedEvent) => void) | null = null;
  private playwrightFrameNavigatedHandler: ((frame: PlaywrightFrameLike) => void) | null = null;
  private exceptions: ExceptionInfo[] = [];
  private readonly MAX_EXCEPTIONS = 500;
  private readonly MAX_INJECTED_DYNAMIC_SCRIPTS = 500;
  private readonly MAX_OBJECT_CACHE_SIZE = 1000;
  private objectCache: Map<string, InspectedObjectProperties> = new Map();
  private inflight: Map<string, Promise<InspectedObjectProperties>> = new Map();
  private initPromise?: Promise<void>;
  private lastEnableOptions: { enableNetwork?: boolean; enableExceptions?: boolean } = {};
  constructor(collector: CodeCollector) {
    this.collector = collector;
    this.touchSplitMembersForTypeCheck();
  }
  private touchSplitMembersForTypeCheck(): void {
    void this.MAX_INJECTED_DYNAMIC_SCRIPTS;
    void this.MAX_OBJECT_CACHE_SIZE;
    void this.inflight;
    void this.clearDynamicScriptBuffer;
    void this.resetDynamicScriptMonitoring;
    void this.usingManagedTargetSession;
    void this.playwrightErrorHandler;
    void this.messages;
    void this.MAX_MESSAGES;
    void this.preservedNavigations;
    void this.MAX_PRESERVED_NAVIGATIONS;
    void this.cdpFrameNavigatedHandler;
    void this.playwrightFrameNavigatedHandler;
    void this.exceptions;
    void this.MAX_EXCEPTIONS;
    void this.formatRemoteObject;
    void this.extractValue;
  }
  setPlaywrightPage(page: unknown): void {
    if (this.playwrightPage && this.playwrightPage !== page) {
      // The console/pageerror listeners are bound to the old page; leaving them
      // attached makes enablePlaywrightCore() early-return (handler != null) and
      // keeps events flowing from the stale page. Detach and reset so the next
      // enable() re-registers on the new page.
      this.detachPlaywrightConsoleHandlers(this.playwrightPage);
    }
    this.playwrightPage = page;
    this.playwrightNetworkMonitor?.setPage(page as PlaywrightNetworkMonitorPage | null);
  }
  clearPlaywrightPage(): void {
    if (this.playwrightPage) {
      this.detachPlaywrightConsoleHandlers(this.playwrightPage);
    }
    // Fire-and-forget: clearPlaywrightPage is synchronous, but the network
    // monitor still needs its page listeners removed.
    void this.playwrightNetworkMonitor?.disable().catch(() => undefined);
    this.playwrightPage = null;
    this.contextSwitchPending = false;
    this.playwrightNetworkMonitor = null;
  }
  private detachPlaywrightConsoleHandlers(page: unknown): void {
    detachPlaywrightNavigationListener(this, page);
    const detachable = page as {
      off?: (event: string, handler: (...args: never[]) => void) => void;
    };
    if (this.playwrightConsoleHandler) {
      try {
        detachable.off?.('console', this.playwrightConsoleHandler as never);
      } catch {
        /* best-effort detach during a page switch */
      }
      this.playwrightConsoleHandler = null;
    }
    if (this.playwrightErrorHandler) {
      try {
        detachable.off?.('pageerror', this.playwrightErrorHandler as never);
      } catch {
        /* best-effort detach during a page switch */
      }
      this.playwrightErrorHandler = null;
    }
  }
  private getManagedTargetSession(): CDPSessionLike | null {
    const collectorWithTargets = this.collector as CodeCollector & {
      getAttachedTargetSession?: () => CDPSessionLike | null;
    };
    return collectorWithTargets.getAttachedTargetSession?.() ?? null;
  }
  private getManagedTargetNetworkMonitor(): NetworkMonitorLike | null {
    const collectorWithTargets = this.collector as CodeCollector & {
      getBrowserTargetSessionManager?: () => NetworkMonitorLike | null;
    };
    return collectorWithTargets.getBrowserTargetSessionManager?.() ?? null;
  }
  private async createCdpSession(): Promise<{ session: CDPSessionLike; managed: boolean }> {
    const managedSession = this.getManagedTargetSession();
    if (managedSession) {
      return {
        session: managedSession,
        managed: true,
      };
    }
    const page = await this.collector.getActivePage();
    const session = await createCDPSessionWithTimeout(page);
    return {
      session,
      managed: false,
    };
  }
  markContextChanged(): void {
    if (
      !this.cdpSession &&
      !this.playwrightPage &&
      !this.networkMonitor &&
      !this.playwrightNetworkMonitor &&
      !this.fetchInterceptor
    ) {
      return;
    }
    this.contextSwitchPending = true;
    this.clearLogs();
    this.clearExceptions();
    if (!this.networkMonitor?.persistsAcrossContextSwitches?.()) {
      this.clearNetworkRecords();
    }
    this.clearObjectCache();
    logger.info('ConsoleMonitor marked stale after active context switch');
  }
  async enable(options?: { enableNetwork?: boolean; enableExceptions?: boolean }): Promise<void> {
    if (this.contextSwitchPending) {
      await this.disable();
    }
    if (this.initPromise) {
      await this.initPromise;
      await this.applyPostEnableOptions(options);
      return;
    }
    this.initPromise = this.doEnable(options);
    try {
      await this.initPromise;
    } catch (error) {
      // doEnable can leave partially installed state behind (a CDP session with
      // no domain listeners, or Playwright handlers already attached). Roll it
      // back before rethrowing so the next enable() starts clean.
      await this.disable().catch(() => undefined);
      throw error;
    } finally {
      this.initPromise = undefined;
    }
  }
  private async doEnable(options?: {
    enableNetwork?: boolean;
    enableExceptions?: boolean;
  }): Promise<void> {
    if (this.playwrightPage) {
      this.lastEnableOptions = { ...options };
      return enablePlaywrightCore(this, options);
    }
    if (this.cdpSession) {
      if (options?.enableNetwork && !this.networkMonitor) {
        this.networkMonitor =
          this.getManagedTargetNetworkMonitor() ?? new NetworkMonitor(this.cdpSession);
        if (this.captureExtraInfoOptIn) {
          this.networkMonitor.setCaptureExtraInfo?.(true);
        }
        await this.networkMonitor.enable();
        logger.info('Network monitoring added to existing ConsoleMonitor session');
      }
      return;
    }
    const { session, managed } = await this.createCdpSession();
    await doEnableCdpCore(this, session, managed, options);
  }
  private async applyPostEnableOptions(options?: {
    enableNetwork?: boolean;
    enableExceptions?: boolean;
  }): Promise<void> {
    if (!options?.enableNetwork) {
      return;
    }
    this.lastEnableOptions = { ...this.lastEnableOptions, ...options };
    if (this.playwrightPage && this.playwrightConsoleHandler && !this.playwrightNetworkMonitor) {
      await enablePlaywrightCore(this, options);
      return;
    }
    if (this.cdpSession && !this.networkMonitor) {
      this.networkMonitor =
        this.getManagedTargetNetworkMonitor() ?? new NetworkMonitor(this.cdpSession);
      if (this.captureExtraInfoOptIn) {
        this.networkMonitor.setCaptureExtraInfo?.(true);
      }
      await this.networkMonitor.enable();
      logger.info('Network monitoring added to existing ConsoleMonitor session');
    }
  }
  async disable(): Promise<void> {
    try {
      if (this.cdpSession && this.fetchInterceptor) {
        await this.fetchInterceptor.disable();
        this.fetchInterceptor = null;
      }
      await disableCore(this);
    } finally {
      this.fetchInterceptor = null;
      this.initPromise = undefined;
      this.contextSwitchPending = false;
      this.objectCache.clear();
    }
  }
  /**
   * Ensure the active CDP or Playwright monitoring session is healthy using a pause-safe protocol probe.
   * When a zombie CDP session is detected, detaches the dead session and reinitializes monitoring.
   */
  async ensureSession(): Promise<void> {
    if (this.contextSwitchPending) {
      logger.info('ConsoleMonitor context switched, rebinding on demand...');
      const rebindOptions = { ...this.lastEnableOptions };
      await this.disable();
      await this.enable(rebindOptions);
      return;
    }
    if (!this.cdpSession && !this.playwrightPage) {
      logger.info('ConsoleMonitor CDP session lost, reinitializing...');
      await this.enable(this.lastEnableOptions);
      return;
    }

    if (this.cdpSession) {
      const probed = this.cdpSession;
      const wasManaged = this.usingManagedTargetSession;
      let probeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const probeCommand = probed.send('DOM.getDocument', { depth: 0 });
        void probeCommand.catch(() => undefined);
        await Promise.race([
          probeCommand,
          new Promise<never>((unusedResolve, reject) => {
            void unusedResolve;
            probeTimer = setTimeout(() => {
              reject(new Error('session_unreachable'));
            }, SESSION_HEALTH_PROBE_TIMEOUT_MS);
            probeTimer.unref();
          }),
        ]);
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/DOM\.getDocument.*wasn't found/i.test(message)) {
          // Worker targets lack a DOM agent; receiving this protocol response proves the socket is live.
          return;
        }
        logger.warn('ConsoleMonitor CDP session unresponsive (zombie), reinitializing...');
        if (this.cdpSession !== probed) {
          return;
        }
        this.cdpSession = null;
        this.networkMonitor = null;
        this.fetchInterceptor = null;
        this.usingManagedTargetSession = false;
        if (!wasManaged) {
          await detachZombieSession(probed);
        }
        await this.enable(this.lastEnableOptions);
      } finally {
        if (probeTimer !== undefined) {
          clearTimeout(probeTimer);
        }
      }
    }
  }
  isSessionActive(): boolean {
    return !this.contextSwitchPending && (this.cdpSession !== null || this.playwrightPage !== null);
  }
  getLogs(filter?: {
    type?: 'log' | 'warn' | 'error' | 'info' | 'debug';
    limit?: number;
    since?: number;
    /** Prepend messages archived from previous main-frame navigations (oldest first). */
    includePreservedMessages?: boolean;
  }): ConsoleMessage[] {
    return getLogsCore(this, filter);
  }
  getPreservedNavigationInfo(): {
    preservedNavigationCount: number;
    navigationArchived: boolean;
  } {
    return getPreservedNavigationInfoCore(this);
  }
  /**
   * Record a message captured by another CDP session (DevTools logpoints).
   * It enters the same buffer and id sequence as natively captured messages.
   */
  recordExternalMessage(message: Omit<ConsoleMessage, 'id'>): void {
    appendExternalConsoleMessage(this, message);
  }
  async execute(expression: string): Promise<unknown> {
    await this.ensureSession();
    const session = this.cdpSession;
    if (!session) {
      // Playwright mode (or a failed zombie re-init) has no CDP session; fail
      // with a clear cause instead of a null-dereference.
      throw new Error('No CDP session available for console execute');
    }
    try {
      // Wrap with 30s timeout to avoid hanging on stale CDP sessions
      const result = (await cdpSendWithTimeout(session, 'Runtime.evaluate', {
        expression,
        returnByValue: true,
      })) as RuntimeEvaluateResult;
      if (result.exceptionDetails) {
        logger.error('Console execute error:', result.exceptionDetails);
        throw new Error(result.exceptionDetails.text);
      }
      logger.info('Console expression executed');
      return result.result.value;
    } catch (error) {
      logger.error('Console execute failed:', error);
      throw error;
    }
  }
  clearLogs(): void {
    clearLogsCore(this);
  }
  getStats(): {
    totalMessages: number;
    byType: Record<string, number>;
  } {
    return getStatsCore(this);
  }
  async close(): Promise<void> {
    try {
      await this.disable();
    } finally {
      this.initPromise = undefined;
      this.objectCache.clear();
    }
  }
  isNetworkEnabled(): boolean {
    return isNetworkEnabledCore(this);
  }
  getNetworkStatus(): {
    enabled: boolean;
    requestCount: number;
    responseCount: number;
    listenerCount: number;
    cdpSessionActive: boolean;
    preservedNavigationCount?: number;
  } {
    return getNetworkStatusCore(this);
  }
  getNetworkRequests(filter?: {
    url?: string;
    method?: string;
    limit?: number;
    includePreservedRequests?: boolean;
  }) {
    return getNetworkRequestsCore(this, filter);
  }
  getNetworkResponses(filter?: { url?: string; status?: number; limit?: number }) {
    return getNetworkResponsesCore(this, filter);
  }
  getNetworkActivity(requestId: string) {
    return getNetworkActivityCore(this, requestId);
  }
  async getResponseBody(requestId: string): Promise<{
    body: string;
    base64Encoded: boolean;
  } | null> {
    return getResponseBodyCore(this, requestId);
  }
  async getAllJavaScriptResponses() {
    return getAllJavaScriptResponsesCore(this);
  }
  clearNetworkRecords(): void {
    clearNetworkRecordsCore(this);
  }
  async clearInjectedBuffers(): Promise<{
    xhrCleared: number;
    fetchCleared: number;
    dynamicScriptsCleared: number;
  }> {
    return clearInjectedBuffersCore(this);
  }
  async resetInjectedInterceptors(): Promise<{
    xhrReset: boolean;
    fetchReset: boolean;
    scriptMonitorReset: boolean;
  }> {
    return resetInjectedInterceptorsCore(this);
  }
  getNetworkStats() {
    return getNetworkStatsCore(this);
  }
  async injectXHRInterceptor(options?: { persistent?: boolean }): Promise<void> {
    return injectXHRInterceptorCore(this, options);
  }
  async injectFetchInterceptor(options?: { persistent?: boolean }): Promise<void> {
    return injectFetchInterceptorCore(this, options);
  }
  async getXHRRequests(): Promise<unknown[]> {
    return getXHRRequestsCore(this);
  }
  async getFetchRequests(): Promise<unknown[]> {
    return getFetchRequestsCore(this);
  }
  getExceptions(filter?: { url?: string; limit?: number; since?: number }): ExceptionInfo[] {
    return getExceptionsCore(this, filter);
  }
  clearExceptions(): void {
    clearExceptionsCore(this);
  }
  async inspectObject(objectId: string): Promise<InspectedObjectProperties> {
    return inspectObjectCore(this, objectId);
  }
  clearObjectCache(): void {
    clearObjectCacheCore(this);
  }
  async enableDynamicScriptMonitoring(options?: { persistent?: boolean }): Promise<void> {
    return enableDynamicScriptMonitoringCore(this, options);
  }
  private async clearDynamicScriptBuffer(): Promise<{ dynamicScriptsCleared: number }> {
    return clearDynamicScriptBufferCore(this);
  }
  private async resetDynamicScriptMonitoring(): Promise<{ scriptMonitorReset: boolean }> {
    return resetDynamicScriptMonitoringCore(this);
  }
  async getDynamicScripts(): Promise<unknown[]> {
    return getDynamicScriptsCore(this);
  }
  async injectFunctionTracer(
    functionName: string,
    options?: { persistent?: boolean },
  ): Promise<void> {
    return injectFunctionTracerCore(this, functionName, options);
  }
  async injectPropertyWatcher(
    objectPath: string,
    propertyName: string,
    options?: { persistent?: boolean },
  ): Promise<void> {
    return injectPropertyWatcherCore(this, objectPath, propertyName, options);
  }

  // ── Fetch Interception ──

  async enableFetchIntercept(rules: FetchInterceptRuleInput[]): Promise<FetchInterceptRule[]> {
    await this.ensureSession();
    if (!this.cdpSession) {
      throw new Error('No CDP session available for Fetch interception');
    }
    if (!this.fetchInterceptor) {
      this.fetchInterceptor = new FetchInterceptor(this.cdpSession);
    }
    return this.fetchInterceptor.enable(rules);
  }

  async disableFetchIntercept(): Promise<{ removedRules: number }> {
    if (!this.fetchInterceptor) {
      return { removedRules: 0 };
    }
    const result = await this.fetchInterceptor.disable();
    this.fetchInterceptor = null;
    return result;
  }

  async removeFetchInterceptRule(ruleId: string): Promise<boolean> {
    if (!this.fetchInterceptor) {
      return false;
    }
    const removed = await this.fetchInterceptor.removeRule(ruleId);
    if (!this.fetchInterceptor.isEnabled()) {
      this.fetchInterceptor = null;
    }
    return removed;
  }

  getFetchInterceptStatus(): {
    enabled: boolean;
    rules: FetchInterceptRule[];
    totalHits: number;
  } {
    if (!this.fetchInterceptor) {
      return { enabled: false, rules: [], totalHits: 0 };
    }
    return this.fetchInterceptor.listRules();
  }
  private formatRemoteObject(obj: CdpRemoteObject): string {
    if (obj.value !== undefined) {
      return String(obj.value);
    }
    if (obj.description) {
      return obj.description;
    }
    if (obj.type === 'undefined') {
      return 'undefined';
    }
    if (obj.type === 'object' && obj.subtype === 'null') {
      return 'null';
    }
    return `[${obj.type}]`;
  }
  private extractValue(obj: CdpRemoteObject): unknown {
    if (obj.value !== undefined) {
      return obj.value;
    }
    if (obj.type === 'undefined') {
      return undefined;
    }
    if (obj.type === 'object' && obj.subtype === 'null') {
      return null;
    }
    if (obj.objectId) {
      return {
        __objectId: obj.objectId,
        __type: obj.type,
        __description: obj.description,
      };
    }
    return obj.description || `[${obj.type}]`;
  }
}
