/**
 * Network domain — composition facade.
 *
 * Delegates to six sub-handler modules:
 *   - CoreHandlers:       enable/disable/status/requests/response/stats
 *   - PerformanceHandlers: metrics/tracing/CPU profiling
 *   - ConsoleHandlers:     exceptions/interceptors/tracers
 *   - ReplayHandlers:      auth extraction, HAR export, request replay
 *   - InterceptHandlers:   response interception
 *   - RawHandlers:         HTTP, HTTP/2, RTT, ICMP
 */

import type { CodeCollector } from '@server/domains/shared/modules/collector';
import type { ConsoleMonitor } from '@server/domains/shared/modules/collector';
import { PerformanceMonitor } from '@modules/monitor/PerformanceMonitor';
import type { EventBus, ServerEventMap } from '@server/EventBus';
import { DetailedDataManager } from '@utils/DetailedDataManager';

import { CoreHandlers } from './handlers/core-handlers';
import { PerformanceHandlers } from './handlers/performance-handlers';
import { ConsoleHandlers } from './handlers/console-handlers';
import { ReplayHandlers } from './handlers/replay-handlers';
import { InterceptHandlers } from './handlers/intercept-handlers';
import { RawHandlers } from './handlers/raw-handlers';
import { TlsBotHandlers } from './handlers/tls-bot-handlers';
import {
  handleNetworkGetCookieDecisions,
  handleNetworkGetRawHeaders,
  handleNetworkGetTimingDetails,
  handleNetworkReplayXhr,
  handleNetworkGetCertStatus,
  type ExtraInfoDeps,
  type ReplaySessionHandle,
} from './handlers/extra-info-handlers';

export class AdvancedToolHandlers {
  protected collector: CodeCollector;
  protected consoleMonitor: ConsoleMonitor;
  protected eventBus?: EventBus<ServerEventMap>;

  protected performanceMonitor: PerformanceMonitor | null = null;
  protected detailedDataManager: DetailedDataManager = DetailedDataManager.getInstance();

  private core: CoreHandlers;
  private perf: PerformanceHandlers;
  private consoleHandlers: ConsoleHandlers;
  private replay: ReplayHandlers;
  private intercept: InterceptHandlers;
  private raw: RawHandlers;
  private tlsBot: TlsBotHandlers;

  constructor(
    collector: CodeCollector,
    consoleMonitor: ConsoleMonitor,
    eventBus?: EventBus<ServerEventMap>,
  ) {
    this.collector = collector;
    this.consoleMonitor = consoleMonitor;
    this.eventBus = eventBus;

    this.core = new CoreHandlers({ collector, consoleMonitor, eventBus });
    this.perf = new PerformanceHandlers({
      collector,
      getPerformanceMonitor: () => this.getPerformanceMonitor(),
    });
    this.consoleHandlers = new ConsoleHandlers({ consoleMonitor });
    this.replay = new ReplayHandlers({ consoleMonitor });
    this.intercept = new InterceptHandlers({ consoleMonitor, eventBus });
    this.raw = new RawHandlers(eventBus);
    this.tlsBot = new TlsBotHandlers({ consoleMonitor });
  }

  protected getPerformanceMonitor(): PerformanceMonitor {
    if (!this.performanceMonitor) {
      this.performanceMonitor = new PerformanceMonitor(this.collector);
    }
    return this.performanceMonitor;
  }

  async close(): Promise<void> {
    if (this.performanceMonitor) {
      await this.performanceMonitor.close();
      this.performanceMonitor = null;
    }
  }

  handleNetworkEnable = (args: Record<string, unknown>) => this.core.handleNetworkEnable(args);
  handleNetworkDisable = (args: Record<string, unknown>) => this.core.handleNetworkDisable(args);
  handleNetworkGetStatus = (args: Record<string, unknown>) =>
    this.core.handleNetworkGetStatus(args);
  handleNetworkMonitor = (args: Record<string, unknown>) => this.core.handleNetworkMonitor(args);
  handleNetworkGetRequests = (args: Record<string, unknown>) =>
    this.core.handleNetworkGetRequests(args);
  // fallow-ignore-next-line unused-class-member
  handleNetworkGetRequest = (args: Record<string, unknown>) =>
    this.core.handleNetworkGetRequest(args);
  handleNetworkGetResponseBody = (args: Record<string, unknown>) =>
    this.core.handleNetworkGetResponseBody(args);
  handleNetworkGetStats = (args: Record<string, unknown>) => this.core.handleNetworkGetStats(args);

  // ── Performance ──

  handlePerformanceGetMetrics = (args: Record<string, unknown>) =>
    this.perf.handlePerformanceGetMetrics(args);
  handlePerformanceTraceStart = (args: Record<string, unknown>) =>
    this.perf.handlePerformanceTraceStart(args);
  handlePerformanceTraceStop = (args: Record<string, unknown>) =>
    this.perf.handlePerformanceTraceStop(args);
  handlePerformanceTraceDispatch = (args: Record<string, unknown>) =>
    String(args['action'] ?? '') === 'stop'
      ? this.perf.handlePerformanceTraceStop(args)
      : this.perf.handlePerformanceTraceStart(args);
  handleProfilerCpuStart = (args: Record<string, unknown>) =>
    this.perf.handleProfilerCpuStart(args);
  handleProfilerCpuStop = (args: Record<string, unknown>) => this.perf.handleProfilerCpuStop(args);
  handleProfilerCpuDispatch = (args: Record<string, unknown>) =>
    String(args['action'] ?? '') === 'stop'
      ? this.perf.handleProfilerCpuStop(args)
      : this.perf.handleProfilerCpuStart(args);

  // ── Console ──

  handleConsoleGetExceptions = (args: Record<string, unknown>) =>
    this.consoleHandlers.handleConsoleGetExceptions(args);
  handleConsoleInjectDispatch = (args: Record<string, unknown>) => {
    const type = String(args['type'] ?? '');
    switch (type) {
      case 'xhr':
        return this.consoleHandlers.handleConsoleInjectXhrInterceptor(args);
      case 'fetch':
        return this.consoleHandlers.handleConsoleInjectFetchInterceptor(args);
      case 'function':
        return this.consoleHandlers.handleConsoleInjectFunctionTracer(args);
      default:
        return this.consoleHandlers.handleConsoleInjectScriptMonitor(args);
    }
  };
  handleConsoleBuffersDispatch = (args: Record<string, unknown>) => {
    const action = String(args['action'] ?? '');
    return action === 'reset'
      ? this.consoleHandlers.handleConsoleResetInjectedInterceptors(args)
      : this.consoleHandlers.handleConsoleClearInjectedBuffers(args);
  };
  handleConsoleInjectScriptMonitor = (args: Record<string, unknown>) =>
    this.consoleHandlers.handleConsoleInjectScriptMonitor(args);
  handleConsoleInjectXhrInterceptor = (args: Record<string, unknown>) =>
    this.consoleHandlers.handleConsoleInjectXhrInterceptor(args);
  handleConsoleInjectFetchInterceptor = (args: Record<string, unknown>) =>
    this.consoleHandlers.handleConsoleInjectFetchInterceptor(args);
  handleConsoleClearInjectedBuffers = (args: Record<string, unknown>) =>
    this.consoleHandlers.handleConsoleClearInjectedBuffers(args);
  handleConsoleResetInjectedInterceptors = (args: Record<string, unknown>) =>
    this.consoleHandlers.handleConsoleResetInjectedInterceptors(args);
  handleConsoleInjectFunctionTracer = (args: Record<string, unknown>) =>
    this.consoleHandlers.handleConsoleInjectFunctionTracer(args);

  // ── Replay ──

  handleNetworkExtractAuth = (args: Record<string, unknown>) =>
    this.replay.handleNetworkExtractAuth(args);
  handleNetworkExportHar = (args: Record<string, unknown>) =>
    this.replay.handleNetworkExportHar(args);
  handleNetworkReplayRequest = (args: Record<string, unknown>) =>
    this.replay.handleNetworkReplayRequest(args);

  // ── Wire-level ExtraInfo inspection (Network ExtraInfo event pair outlets) ──

  /**
   * Per-instance ExtraInfo dependencies.
   *
   * Deliberately built from `this` on every access (never a module-level
   * singleton): a factory captured at first construction binds the first
   * collector/session forever, so a second session would replay XHRs into the
   * wrong page. The replay session is resolved per requestId because
   * `Network.replayXHR` only works on the CDP session that captured that
   * request — a fresh page session for a managed target gets "No resource with
   * given identifier".
   */
  private get extraInfoDeps(): ExtraInfoDeps {
    return {
      getNetworkMonitor: () => this.consoleMonitor.getNetworkMonitorForInspection(),
      // The opt-in is remembered by ConsoleMonitor and replayed onto every
      // monitor it creates later, so the flag survives monitor rebuilds.
      setCaptureExtraInfo: (enabled: boolean) => this.consoleMonitor.setCaptureExtraInfo(enabled),
      createReplaySession: (requestId: string) => this.resolveReplaySession(requestId),
    };
  }

  /**
   * Pick the CDP session that captured `requestId`.
   *
   * Priority mirrors how the monitors were wired: the managed-target session
   * that owns the record, then the attached target session, then a page
   * session opened here. Only the last one is ours to detach.
   */
  private async resolveReplaySession(requestId: string): Promise<ReplaySessionHandle> {
    const manager = this.collector.getBrowserTargetSessionManager();
    const ownerSession = manager.findCaptureSession?.(requestId) ?? null;
    if (ownerSession) {
      return { session: ownerSession, borrowed: true };
    }

    const attached = this.collector.getAttachedTargetSession();
    if (attached) {
      return { session: attached, borrowed: true };
    }

    const page = await this.collector.getActivePage();
    if (!page || typeof page.createCDPSession !== 'function') {
      throw new Error('No active page with a CDP session factory');
    }
    return { session: await page.createCDPSession(), borrowed: false };
  }

  // fallow-ignore-next-line unused-class-member -- dispatched by name via manifest registrations
  handleNetworkGetCookieDecisions = (args: Record<string, unknown>) =>
    handleNetworkGetCookieDecisions(this.extraInfoDeps, args);
  // fallow-ignore-next-line unused-class-member -- dispatched by name via manifest registrations
  handleNetworkGetRawHeaders = (args: Record<string, unknown>) =>
    handleNetworkGetRawHeaders(this.extraInfoDeps, args);
  // fallow-ignore-next-line unused-class-member -- dispatched by name via manifest registrations
  handleNetworkGetTimingDetails = (args: Record<string, unknown>) =>
    handleNetworkGetTimingDetails(this.extraInfoDeps, args);
  // fallow-ignore-next-line unused-class-member -- dispatched by name via manifest registrations
  handleNetworkReplayXhr = (args: Record<string, unknown>) =>
    handleNetworkReplayXhr(this.extraInfoDeps, args);
  // fallow-ignore-next-line unused-class-member -- dispatched by name via manifest registrations
  handleNetworkGetCertStatus = (args: Record<string, unknown>) =>
    handleNetworkGetCertStatus(this.extraInfoDeps, args);

  // ── Intercept ──

  handleNetworkInterceptResponse = (args: Record<string, unknown>) =>
    this.intercept.handleNetworkInterceptResponse(args);
  handleNetworkInterceptList = (args: Record<string, unknown>) =>
    this.intercept.handleNetworkInterceptList(args);
  handleNetworkInterceptDisable = (args: Record<string, unknown>) =>
    this.intercept.handleNetworkInterceptDisable(args);

  handleNetworkInterceptDispatch = (args: Record<string, unknown>) => {
    const action = String(args['action'] ?? '');
    switch (action) {
      case 'add':
        return this.intercept.handleNetworkInterceptResponse(args);
      case 'list':
        return this.intercept.handleNetworkInterceptList(args);
      case 'disable':
        return this.intercept.handleNetworkInterceptDisable(args);
      default:
        return Promise.resolve({
          content: [
            {
              type: 'text',
              text: `Invalid action: "${action}". Expected one of: add, list, disable`,
            },
          ],
          isError: true,
        });
    }
  };

  // ── Raw (HTTP / HTTP2 / RTT / ICMP) ──

  handleNetworkTraceroute = (args: Record<string, unknown>) =>
    this.raw.handleNetworkTraceroute(args);
  handleNetworkIcmpProbe = (args: Record<string, unknown>) => this.raw.handleNetworkIcmpProbe(args);
  handleDnsResolve = (args: Record<string, unknown>) => this.raw.handleDnsResolve(args);
  handleDnsReverse = (args: Record<string, unknown>) => this.raw.handleDnsReverse(args);
  handleDnsProbe = (args: Record<string, unknown>) => this.raw.handleDnsProbe(args);
  handleDnsCnameChain = (args: Record<string, unknown>) => this.raw.handleDnsCnameChain(args);
  handleDnsBulkResolve = (args: Record<string, unknown>) => this.raw.handleDnsBulkResolve(args);
  handleHttpRequestBuild = (args: Record<string, unknown>) => this.raw.handleHttpRequestBuild(args);
  handleHttpPlainRequest = (args: Record<string, unknown>) => this.raw.handleHttpPlainRequest(args);
  handleHttp2Probe = (args: Record<string, unknown>) => this.raw.handleHttp2Probe(args);
  handleHttp2FrameBuild = (args: Record<string, unknown>) => this.raw.handleHttp2FrameBuild(args);
  handleHttp2FrameParse = (args: Record<string, unknown>) => this.raw.handleHttp2FrameParse(args);
  handleNetworkHttp2Fingerprint = (args: Record<string, unknown>) =>
    this.raw.handleNetworkHttp2Fingerprint(args);
  handleGrpcFrameParse = (args: Record<string, unknown>) => this.raw.handleGrpcFrameParse(args);
  handleGrpcFrameBuild = (args: Record<string, unknown>) => this.raw.handleGrpcFrameBuild(args);
  handleNetworkRttMeasure = (args: Record<string, unknown>) =>
    this.raw.handleNetworkRttMeasure(args);
  handleNetworkLatencyStats = (args: Record<string, unknown>) =>
    this.raw.handleNetworkLatencyStats(args);

  // ── TLS Fingerprint & Bot Detection ──

  handleNetworkTlsFingerprint = (args: Record<string, unknown>) =>
    this.tlsBot.handleNetworkTlsFingerprint(args);
  handleNetworkBotDetectAnalyze = (args: Record<string, unknown>) =>
    this.tlsBot.handleNetworkBotDetectAnalyze(args);
}
