/**
 * P0: atomic performance primitives — browser_performance_observer,
 * browser_resource_timing, browser_cdp_performance_metrics, v8_type_profile.
 *
 * Phase 2 additions: browser_get_metrics, browser_trace_start/stop,
 * browser_cpu_profile_start/stop (split from network's action-enum tools).
 *
 * Each handler is a single CDP / Web API primitive (no pipeline orchestration):
 * - observer: in-page PerformanceObserver subscription (buffered + live)
 * - resource timing: read-only Resource Timing API snapshot
 * - cdp metrics: CDP Performance.getMetrics()
 * - type profile: CDP Profiler.startTypeProfile / takeTypeProfile / stopTypeProfile
 * - get_metrics / trace / cpu_profile: thin facade over @modules/monitor/PerformanceMonitor
 */

import { PerformanceMonitor } from '@modules/monitor/PerformanceMonitor';
import type { TraceStopResult } from '@modules/monitor/PerformanceMonitor.tracing';
import {
  argBool,
  argEnum,
  argNumber,
  argString,
  argStringArray,
} from '@server/domains/shared/parse-args';
import { handleSafe, R } from '@server/domains/shared/ResponseBuilder';
import { ToolError } from '@errors/ToolError';
import { logger } from '@utils/logger';
import { resolveArtifactPath } from '@utils/artifacts';
import { getSafeOutputRoots } from '@utils/outputPaths';
import { writeOutputFile } from '@utils/safeOutput';
import { writeFile } from 'node:fs/promises';
import {
  buildHotFunctions,
  type CpuProfilePayload,
  toCpuProfilePayload,
} from '@server/domains/shared/cpu-profile';
import type { CodeCollector } from '@server/domains/shared/modules/collector';
import type { ToolResponse } from '@server/types';

// ── Shared structural guards (page abstraction: Puppeteer | Camoufox) ──

interface PerformanceToolsDeps {
  collector: {
    getActivePage(): Promise<unknown>;
  };
}

interface CDPSessionLike {
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  detach(): Promise<void>;
}

interface CDPPageLike {
  createCDPSession(): Promise<CDPSessionLike>;
}

interface EvaluatePageLike {
  evaluate(pageFunction: unknown, ...args: unknown[]): Promise<unknown>;
}

interface TypeProfileEntry {
  offset: number;
  types: Array<{ name: string; count: number }>;
}

interface TypeProfileScript {
  scriptId: string;
  url: string;
  entries: TypeProfileEntry[];
}

/**
 * A timing row is masked when the browser withheld every size field AND the
 * response is cross-origin OR its measured timings are all zero. That is what
 * a cross-origin response without Timing-Allow-Origin yields: the size fields
 * are forced to 0 and the phase deltas collapse to 0, so `ttfb` computes to a
 * fake 0 rather than being absent. Averaging those zeros would report a
 * perfect TTFB.
 *
 * The three-size-fields test alone is NOT sufficient: a same-origin resource
 * served with `Cache-Control: no-store` legitimately reports
 * `transferSize/encodedBodySize/decodedBodySize === 0` (Chromium's
 * "No timing allowed" / zero-length paths) while its timing deltas stay real
 * and measurable. Those rows are genuine samples and must stay in the average.
 */
function isMaskedTimingRow(row: Record<string, unknown>): boolean {
  if (row.transferSize !== 0 || row.encodedBodySize !== 0 || row.decodedBodySize !== 0) {
    return false;
  }
  // An unparseable/absent origin cannot be classified as cross-origin, so fall
  // back to the timing phases: masked entries report all-zero deltas.
  if (row.sameOrigin === true) {
    return isZeroTimingRow(row);
  }
  return true;
}

/** True when every measured phase of a Resource Timing entry is zero. */
function isZeroTimingRow(row: Record<string, unknown>): boolean {
  const phases = ['startTime', 'ttfb', 'download', 'dns', 'connect'];
  return phases.every((key) => {
    const value = row[key];
    return typeof value !== 'number' || value === 0;
  });
}

// ── PerformanceMonitor facade (Phase 2) ──
//
// Both browser_get_metrics / browser_trace_* / browser_cpu_profile_* and the
// legacy network tools (performance_get_metrics / performance_trace /
// profiler_cpu) share the same underlying module. The browser facade owns a
// single lazy PerformanceMonitor instance per browser handler instance — the
// network domain owns its own; start/stop pairs must be issued from the same
// domain to see consistent state. resetPerformanceMonitorForTest clears the
// cached instance for isolation in forks-mode tests.
//
// We intentionally reuse the lighter `PerformanceToolsDeps` shape (only
// `getActivePage()` is needed at runtime — see PerformanceMonitor class) so
// test mocks can satisfy the dep with just `createCodeCollectorMock()`.

interface PerformanceMonitorDeps {
  collector: {
    getActivePage(): Promise<unknown>;
  };
}

/** Per-collector monitor and start/stop pairing state for tracing and CPU profiling. */
interface PerformanceSessionState {
  monitor: PerformanceMonitor;
  tracingActive: boolean;
  traceStartedAt: number | null;
  traceCategories: string[] | null;
  traceScreenshots: boolean;
  cpuProfilingActive: boolean;
  cpuProfileStartedAt: number | null;
  cpuProfileSamplingInterval: number | null;
}

// Monitors and start/stop pairing flags are keyed per collector so concurrent
// sessions never clobber each other's tracing or CPU profiling state. A WeakMap
// drops the old state once nothing references a closed/replaced collector.
let performanceSessions = new WeakMap<
  PerformanceMonitorDeps['collector'],
  PerformanceSessionState
>();
// GC-safe fallback for legacy 0-arg calls to handleBrowserTraceStatus() /
// handleBrowserProfilerStatus(); multi-session callers pass `deps`.
let lastCollectorRef: WeakRef<PerformanceMonitorDeps['collector']> | null = null;

interface CoveragePayload {
  result?: CoverageScript[];
}

interface CoverageSession {
  session: CDPSessionLike;
  /** Cumulative snapshot: later take() calls may return only fresh data. */
  payload: CoveragePayload | null;
}

// Precise coverage lives on a persistent CDP session: startPreciseCoverage /
// takePreciseCoverage / stopPreciseCoverage are session-scoped, so taking a
// snapshot on a fresh session would return nothing.
let coverageSessions = new WeakMap<object, CoverageSession>();

function resetTracingState(state: PerformanceSessionState): void {
  state.tracingActive = false;
  state.traceStartedAt = null;
  state.traceCategories = null;
  state.traceScreenshots = false;
}

function resetCpuProfileState(state: PerformanceSessionState): void {
  state.cpuProfilingActive = false;
  state.cpuProfileStartedAt = null;
  state.cpuProfileSamplingInterval = null;
}

function instantiatePerformanceMonitor(
  collector: PerformanceMonitorDeps['collector'],
): PerformanceMonitor {
  // Some test mocks use vi.fn(() => mockMethods) — vi.fn() returns an
  // arrow-function-shaped callable that throws "is not a constructor"
  // when invoked with `new`. Try `new` first (production / class-mock
  // path); fall back to a plain call when the target isn't constructable.
  try {
    return new PerformanceMonitor(collector as unknown as CodeCollector);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('not a constructor')) {
      throw err;
    }
    return (PerformanceMonitor as unknown as (c: typeof collector) => PerformanceMonitor)(
      collector,
    );
  }
}

function getPerformanceSessionState(
  collector: PerformanceMonitorDeps['collector'],
): PerformanceSessionState {
  let state = performanceSessions.get(collector);
  if (!state) {
    state = {
      monitor: instantiatePerformanceMonitor(collector),
      tracingActive: false,
      traceStartedAt: null,
      traceCategories: null,
      traceScreenshots: false,
      cpuProfilingActive: false,
      cpuProfileStartedAt: null,
      cpuProfileSamplingInterval: null,
    };
    performanceSessions.set(collector, state);
  }
  lastCollectorRef = new WeakRef(collector);
  return state;
}

function getReadOnlySessionState(
  deps?: PerformanceMonitorDeps,
): PerformanceSessionState | undefined {
  if (deps) {
    return performanceSessions.get(deps.collector);
  }
  const fallbackCollector = lastCollectorRef?.deref();
  return fallbackCollector ? performanceSessions.get(fallbackCollector) : undefined;
}

export function resetPerformanceMonitorForTest(): void {
  performanceSessions = new WeakMap<PerformanceMonitorDeps['collector'], PerformanceSessionState>();
  lastCollectorRef = null;
}

export function resetCoverageSessionsForTest(): void {
  coverageSessions = new WeakMap<object, CoverageSession>();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCDPPageLike(value: unknown): value is CDPPageLike {
  return isRecord(value) && typeof value.createCDPSession === 'function';
}

function isEvaluatePageLike(value: unknown): value is EvaluatePageLike {
  return isRecord(value) && typeof value.evaluate === 'function';
}

// ── Handlers ──

/** browser_performance_observer — PerformanceObserver subscription (buffered + live). */
export async function handleBrowserPerformanceObserver(
  deps: PerformanceToolsDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const entryTypes = argStringArray(args, 'entryTypes');
    const durationMs = argNumber(args, 'durationMs', 5000);
    const buffered = argBool(args, 'buffered', true);

    if (entryTypes.length === 0) {
      return R.fail('entryTypes is required — at least one PerformanceObserver entry type').build();
    }

    const page = await deps.collector.getActivePage();
    if (!isEvaluatePageLike(page)) {
      throw new Error('Active page does not support evaluate()');
    }

    // One observer per type — PerformanceObserver.observe() accepts a single entry type.
    // Unsupported entry types (or entry types disabled) are skipped silently.
    const entries = await page.evaluate(
      (
        types: string[],
        ms: number,
        bufferedFlag: boolean,
      ): Promise<Array<Record<string, unknown>>> =>
        new Promise((resolve) => {
          const collected: Array<Record<string, unknown>> = [];
          const observers: PerformanceObserver[] = [];
          for (const type of types) {
            try {
              const obs = new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) {
                  collected.push(entry.toJSON() as Record<string, unknown>);
                }
              });
              obs.observe({ type, buffered: bufferedFlag });
              observers.push(obs);
            } catch {
              // Unsupported entry type — skip.
            }
          }
          setTimeout(() => {
            for (const obs of observers) {
              obs.disconnect();
            }
            resolve(collected);
          }, ms);
        }),
      entryTypes,
      durationMs,
      buffered,
    );

    return {
      success: true,
      entryTypes,
      durationMs,
      buffered,
      entryCount: (entries as unknown[]).length,
      entries,
    };
  });
}

/** browser_resource_timing — Resource Timing API decomposition snapshot. */
export async function handleBrowserResourceTiming(
  deps: PerformanceToolsDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const urlPattern = argString(args, 'urlPattern', '');
    const includeServerTiming = argBool(args, 'includeServerTiming', false);
    const limit = argNumber(args, 'limit', 50);

    const page = await deps.collector.getActivePage();
    if (!isEvaluatePageLike(page)) {
      throw new Error('Active page does not support evaluate()');
    }

    const resources = (await page.evaluate(
      (filterLower: string, withServerTiming: boolean): Array<Record<string, unknown>> => {
        const out: Array<Record<string, unknown>> = [];
        const pageOrigin = location.origin;
        for (const e of performance.getEntriesByType('resource') as PerformanceResourceTiming[]) {
          const name = String(e.name ?? '');
          if (filterLower && !name.toLowerCase().includes(filterLower)) {
            continue;
          }
          let origin = '';
          try {
            origin = new URL(name, pageOrigin).origin;
          } catch {
            origin = '';
          }
          const row: Record<string, unknown> = {
            name,
            initiatorType: e.initiatorType,
            // Resource Timing zeroes the size fields for cross-origin
            // responses that omit Timing-Allow-Origin; surfacing the origin
            // lets the caller tell "masked" from "actually zero bytes".
            origin,
            sameOrigin: origin !== '' && origin === pageOrigin,
            startTime: e.startTime,
            duration: e.duration,
            transferSize: e.transferSize,
            encodedBodySize: e.encodedBodySize,
            decodedBodySize: e.decodedBodySize,
            dns: e.domainLookupEnd - e.domainLookupStart,
            connect: e.connectEnd - e.connectStart,
            tls: e.secureConnectionStart > 0 ? e.connectEnd - e.secureConnectionStart : null,
            ttfb: e.responseStart - e.requestStart,
            download: e.responseEnd - e.responseStart,
          };
          if (withServerTiming && e.serverTiming) {
            row.serverTiming = e.serverTiming.map((s) => ({
              name: s.name,
              duration: s.duration,
              description: s.description,
            }));
          }
          out.push(row);
        }
        return out;
      },
      urlPattern.toLowerCase(),
      includeServerTiming,
    )) as Array<Record<string, unknown>>;

    const limited = resources.slice(0, limit);

    const masked = limited.filter(isMaskedTimingRow);
    const timed = limited.filter(
      (r) => !isMaskedTimingRow(r) && typeof r.ttfb === 'number' && (r.ttfb as number) >= 0,
    );
    const timingMasked = masked.length > 0 && timed.length === 0;

    return {
      success: true,
      totalResources: resources.length,
      returned: limited.length,
      truncated: resources.length > limit,
      urlFilter: urlPattern || null,
      includeServerTiming,
      totalTransferSize: limited.reduce(
        (s, r) => s + (typeof r.transferSize === 'number' ? (r.transferSize as number) : 0),
        0,
      ),
      // null means "no usable timing sample", not "zero latency". An all-masked
      // page is the common cause and is reported below.
      avgTtfbMs:
        timed.length > 0
          ? Math.round(timed.reduce((s, r) => s + (r.ttfb as number), 0) / timed.length)
          : null,
      diagnostics: {
        timingSamples: timed.length,
        maskedResources: masked.length,
        crossOriginResources: limited.filter((r) => r.sameOrigin === false).length,
        timingMasked,
        // Only stated when it actually applies — no speculation on pages whose
        // timings are simply fine.
        reason: timingMasked
          ? 'All returned resources report zeroed size/timing fields. Resource Timing masks these for cross-origin responses that do not send Timing-Allow-Origin; the browser cannot measure them back. Per-resource `origin`/`sameOrigin` identifies which entries are affected.'
          : undefined,
        note:
          masked.length > 0 && !timingMasked
            ? 'Some resources are masked (cross-origin without Timing-Allow-Origin) and are excluded from avgTtfbMs.'
            : undefined,
      },
      resources: limited,
    };
  });
}

/** browser_cdp_performance_metrics — CDP Performance.getMetrics(). */
export async function handleBrowserCdpPerformanceMetrics(
  deps: PerformanceToolsDeps,
  _args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const page = await deps.collector.getActivePage();
    if (!isCDPPageLike(page)) {
      throw new Error('Active page does not support CDP session creation');
    }

    const cdp = await page.createCDPSession();
    try {
      await cdp.send('Performance.enable');
      const result = await cdp.send<{ metrics?: Array<{ name: string; value: number }> }>(
        'Performance.getMetrics',
      );
      const metrics = result.metrics ?? [];
      const asObject: Record<string, number> = {};
      for (const m of metrics) {
        asObject[m.name] = m.value;
      }
      return { success: true, metricCount: metrics.length, metrics: asObject };
    } finally {
      await cdp.detach().catch(() => {
        // Session already detached — nothing to clean up.
      });
    }
  });
}

/** v8_type_profile — CDP Profiler type profiling (start / stop). */
export async function handleV8TypeProfile(
  deps: PerformanceToolsDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = argEnum(args, 'action', new Set(['start', 'stop'] as const));
    const artifactPath = argString(args, 'artifactPath', '');
    const topN = argNumber(args, 'topN', 20);

    const page = await deps.collector.getActivePage();
    if (!isCDPPageLike(page)) {
      throw new Error('Active page does not support CDP session creation');
    }

    const cdp = await page.createCDPSession();
    try {
      if (action === 'start') {
        await cdp.send('Profiler.enable');
        await cdp.send('Profiler.startTypeProfile');
        return {
          success: true,
          action: 'started',
          message:
            'V8 type profiling started. Call v8_type_profile with action="stop" to collect results.',
        };
      }

      const profile = await cdp.send<{ scripts?: TypeProfileScript[] }>('Profiler.takeTypeProfile');
      await cdp.send('Profiler.stopTypeProfile');
      await cdp.send('Profiler.disable');

      const scripts = profile.scripts ?? [];
      const summaries = scripts.map((script) => ({
        scriptId: script.scriptId,
        url: script.url,
        entryCount: script.entries.length,
        totalTypes: script.entries.reduce((s, e) => s + e.types.length, 0),
        topEntries: [...script.entries]
          .map((e) => ({
            offset: e.offset,
            totalSamples: e.types.reduce((s, t) => s + t.count, 0),
            types: e.types,
          }))
          .toSorted((a, b) => b.totalSamples - a.totalSamples)
          .slice(0, topN),
      }));

      const result: Record<string, unknown> = {
        success: true,
        action: 'stopped',
        scriptCount: scripts.length,
        scripts: summaries,
      };

      if (artifactPath) {
        result.artifactPath = await writeOutputFile(
          artifactPath,
          JSON.stringify(profile, null, 2),
          {
            allowedRoots: getSafeOutputRoots(),
            allowedRootsDescription: 'project root or system temp directory',
          },
        );
      } else {
        const { absolutePath, displayPath } = await resolveArtifactPath({
          category: 'profiles',
          toolName: 'type-profile',
          ext: 'json',
        });
        await writeFile(absolutePath, JSON.stringify(profile, null, 2), 'utf-8');
        result.artifactPath = displayPath;
      }

      return result;
    } finally {
      await cdp.detach().catch(() => {
        // Session already detached — nothing to clean up.
      });
    }
  });
}

// ── Phase 2: split action-enum tools into atomic start/stop pairs ──

/** browser_get_metrics — Web Vitals + memory + engine counters (no action enum). */
export async function handleBrowserGetMetrics(
  deps: PerformanceMonitorDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const includeTimeline = args['includeTimeline'] === true;
    const { monitor } = getPerformanceSessionState(deps.collector);
    const metrics = await monitor.getPerformanceMetrics();
    const result: Record<string, unknown> = { success: true, metrics };
    if (includeTimeline) {
      result['timeline'] = await monitor.getPerformanceTimeline();
    }
    return result;
  });
}

/** browser_trace_start/stop helpers. */

const TRACE_RELOAD_TIMEOUT_MS = 30_000;
const TRACE_AUTO_STOP_SETTLE_MS = 1_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDomContentLoaded(page: unknown, timeoutMs: number): Promise<void> {
  const record = page as Record<string, unknown>;
  const evaluate = record['evaluate'];
  if (typeof evaluate !== 'function') {
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const state = await Reflect.apply(evaluate, page, [() => document.readyState]);
      if (state === 'complete' || state === 'interactive') {
        return;
      }
    } catch {
      // The execution context is swapped during reload — keep polling.
    }
    await sleep(100);
  }
  throw new ToolError('TIMEOUT', `Page did not finish reloading within ${timeoutMs}ms`, {
    toolName: 'browser_trace_start',
  });
}

/**
 * Reload the active page so the trace captures the full document lifecycle.
 * Uses `page.reload({ ignoreCache })` (Puppeteer/Playwright both expose it) and
 * falls back to CDP Page.reload when the page has no reload helper. Cache
 * disabling through CDP is restored best-effort afterwards.
 */
async function reloadActivePageForTrace(
  collector: PerformanceMonitorDeps['collector'],
  ignoreCache: boolean,
): Promise<void> {
  const page = await collector.getActivePage();
  const record = page as Record<string, unknown>;
  const reload = record['reload'];
  if (typeof reload === 'function') {
    await Reflect.apply(reload, page, [
      {
        waitUntil: 'load',
        timeout: TRACE_RELOAD_TIMEOUT_MS,
        ...(ignoreCache ? { ignoreCache: true } : {}),
      },
    ]);
    return;
  }

  const createCDPSession = record['createCDPSession'];
  if (typeof createCDPSession !== 'function') {
    throw new ToolError(
      'PREREQUISITE',
      'Cannot reload while tracing: active page exposes neither reload() nor a CDP session',
      { toolName: 'browser_trace_start' },
    );
  }

  const created = await Reflect.apply(createCDPSession, page, []);
  const session = created as CDPSessionLike | null;
  if (!session || typeof session.send !== 'function') {
    throw new ToolError('PREREQUISITE', 'Cannot reload while tracing: invalid CDP session', {
      toolName: 'browser_trace_start',
    });
  }

  try {
    if (ignoreCache) {
      await session.send('Network.enable');
      await session.send('Network.setCacheDisabled', { cacheDisabled: true });
    }
    await session.send('Page.reload', { ignoreCache });
  } finally {
    if (ignoreCache) {
      try {
        await session.send('Network.setCacheDisabled', { cacheDisabled: false });
      } catch {
        // Session-scoped state; discarded with the session.
      }
    }
    try {
      await session.detach();
    } catch {
      // Best-effort.
    }
  }

  await waitForDomContentLoaded(page, TRACE_RELOAD_TIMEOUT_MS);
}

function buildTraceStopPayload(result: TraceStopResult): Record<string, unknown> {
  const out: Record<string, unknown> = {
    success: true,
    artifactPath: result.artifactPath,
    filePath: result.artifactPath,
    eventCount: result.eventCount,
    sizeBytes: result.sizeBytes,
    sizeKB: (result.sizeBytes / 1024).toFixed(1),
  };
  if (result.compressed) {
    out['compressed'] = true;
    out['contentEncoding'] = result.contentEncoding ?? 'gzip';
    if (result.uncompressedSizeBytes !== undefined) {
      out['uncompressedSizeBytes'] = result.uncompressedSizeBytes;
    }
  }
  if (result.truncated) {
    out['truncated'] = true;
    out['originalSizeBytes'] = result.originalSizeBytes;
    out['hint'] = '⚠️ Trace was truncated (exceeded size limit). Open in Chrome DevTools may fail.';
  } else {
    out['hint'] = 'Open the trace file in Chrome DevTools → Performance tab → Load profile';
  }
  return out;
}

/** browser_trace_start — begin a Chrome performance trace. */
export async function handleBrowserTraceStart(
  deps: PerformanceMonitorDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const state = getPerformanceSessionState(deps.collector);
    if (state.tracingActive) {
      throw new ToolError(
        'PREREQUISITE',
        'Tracing already in progress. Call browser_trace_stop first.',
        {
          toolName: 'browser_trace_start',
        },
      );
    }
    const { monitor } = state;
    const categories = argStringArray(args, 'categories');
    // Pass undefined (not false) when the agent didn't opt in, so the
    // PerformanceMonitor default-categories path picks the default set.
    const screenshots = args['screenshots'] === true ? true : undefined;
    const reload = argBool(args, 'reload', false);
    const ignoreCache = argBool(args, 'ignoreCache', false);
    const autoStop = argBool(args, 'autoStop', false);
    const filePath = argString(args, 'filePath', '') || undefined;

    await monitor.startTracing({
      categories: categories.length > 0 ? categories : undefined,
      screenshots,
    });
    state.tracingActive = true;
    state.traceStartedAt = Date.now();
    state.traceCategories = categories.length > 0 ? [...categories] : null;
    state.traceScreenshots = screenshots === true;

    if (reload) {
      // A failed reload leaves the trace running so the caller can still stop
      // it; only a successful navigation proceeds to autoStop.
      await reloadActivePageForTrace(deps.collector, ignoreCache);
    }

    if (autoStop) {
      if (!reload) {
        await sleep(TRACE_AUTO_STOP_SETTLE_MS);
      }
      // stopTracing resets monitor state in its own finally; the wrapper flag
      // must be reset even when the stop itself fails.
      const result = await monitor.stopTracing({ artifactPath: filePath }).finally(() => {
        resetTracingState(state);
      });
      return buildTraceStopPayload(result);
    }

    const out: Record<string, unknown> = {
      success: true,
      message: 'Performance tracing started. Call browser_trace_stop to save the trace.',
    };
    if (reload) {
      out['reloaded'] = true;
    }
    return out;
  });
}

/** browser_trace_stop — finalize a Chrome performance trace and persist it. */
export async function handleBrowserTraceStop(
  deps: PerformanceMonitorDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const state = performanceSessions.get(deps.collector);
    if (!state?.tracingActive) {
      throw new ToolError(
        'PREREQUISITE',
        'Tracing not in progress. Call browser_trace_start first.',
        {
          toolName: 'browser_trace_stop',
        },
      );
    }
    const { monitor } = state;
    const artifactPath =
      argString(args, 'artifactPath', '') || argString(args, 'filePath', '') || undefined;
    const maxSizeMB = argNumber(args, 'maxSizeMB');
    const stopOptions: { artifactPath?: string; maxSizeMB?: number } = {};
    if (artifactPath !== undefined) {
      stopOptions.artifactPath = artifactPath;
    }
    if (maxSizeMB !== undefined) {
      stopOptions.maxSizeMB = maxSizeMB;
    }

    const result = await monitor.stopTracing(stopOptions).finally(() => {
      resetTracingState(state);
    });
    return buildTraceStopPayload(result);
  });
}

/** browser_cpu_profile_start — begin CDP CPU profiling. */
export async function handleBrowserCpuProfileStart(
  deps: PerformanceMonitorDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const state = getPerformanceSessionState(deps.collector);
    if (state.cpuProfilingActive) {
      throw new Error('CPU profiling already in progress. Call browser_cpu_profile_stop first.');
    }
    const { monitor } = state;
    const samplingInterval =
      typeof args['samplingInterval'] === 'number'
        ? (args['samplingInterval'] as number)
        : undefined;
    await monitor.startCPUProfiling({ samplingInterval });
    state.cpuProfilingActive = true;
    state.cpuProfileStartedAt = Date.now();
    state.cpuProfileSamplingInterval = samplingInterval ?? null;
    return {
      success: true,
      message: 'CPU profiling started. Call browser_cpu_profile_stop to save the profile.',
    };
  });
}

/** browser_cpu_profile_stop — finalize CPU profiling, rank hot functions, persist .cpuprofile. */
export async function handleBrowserCpuProfileStop(
  deps: PerformanceMonitorDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const state = performanceSessions.get(deps.collector);
    if (!state?.cpuProfilingActive) {
      throw new Error('CPU profiling not in progress. Call browser_cpu_profile_start first.');
    }
    const { monitor } = state;
    const artifactPath = argString(args, 'artifactPath', '') || undefined;
    const topN = typeof args['topN'] === 'number' ? (args['topN'] as number) : undefined;

    const profileRaw = await monitor.stopCPUProfiling().finally(() => {
      resetCpuProfileState(state);
    });

    const profile: CpuProfilePayload =
      toCpuProfilePayload(profileRaw) || (profileRaw as CpuProfilePayload);

    const profileJson = JSON.stringify(profile, null, 2);
    let savedPath: string;
    if (artifactPath) {
      savedPath = await writeOutputFile(artifactPath, profileJson, {
        allowedRoots: getSafeOutputRoots(),
        allowedRootsDescription: 'project root or system temp directory',
      });
    } else {
      const { absolutePath, displayPath } = await resolveArtifactPath({
        category: 'profiles',
        toolName: 'cpu-profile',
        ext: 'cpuprofile',
      });
      await writeFile(absolutePath, profileJson, 'utf-8');
      savedPath = displayPath;
    }

    // buildHotFunctions is capped at 20; if the caller asks for fewer, slice
    // locally so the response stays bounded to the requested topN. Larger
    // requests get the 20-node ceiling (matches the existing network tool).
    const { hotFunctions: ranked, message } = buildHotFunctions(profile);
    const hotFunctions =
      topN !== undefined && topN >= 0 && topN < ranked.length ? ranked.slice(0, topN) : ranked;

    const out: Record<string, unknown> = {
      success: true,
      artifactPath: savedPath,
      totalNodes: profile.nodes.length,
      totalSamples: profile.samples?.length || 0,
      durationMs: profile.endTime - profile.startTime,
      hotFunctions,
      hint: 'Open the .cpuprofile file in Chrome DevTools → Performance tab',
    };
    if (message) out['message'] = message;
    logger.success('browser_cpu_profile_stop saved', {
      path: savedPath,
      hotCount: hotFunctions.length,
    });
    return out;
  });
}

// ── Profiler precise coverage ──

interface CoverageRange {
  startOffset: number;
  endOffset: number;
  count: number;
}

interface CoverageFunction {
  functionName: string;
  isBlockCoverage?: boolean;
  ranges?: CoverageRange[];
}

interface CoverageScript {
  scriptId: string;
  url: string;
  functions?: CoverageFunction[];
}

function coverageBytes(ranges: CoverageRange[]): { usedBytes: number; totalBytes: number } {
  let totalBytes = 0;
  for (const range of ranges) {
    totalBytes = Math.max(totalBytes, range.endOffset);
  }
  const used = ranges
    .filter((range) => range.count > 0 && range.endOffset > range.startOffset)
    .toSorted((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset);
  let usedBytes = 0;
  let cursor = 0;
  for (const range of used) {
    const start = Math.max(range.startOffset, cursor);
    if (range.endOffset > start) {
      usedBytes += range.endOffset - start;
      cursor = range.endOffset;
    }
  }
  return { usedBytes, totalBytes };
}

interface FunctionCoverageRow {
  functionName: string;
  isBlockCoverage: boolean;
  rangeCount: number;
  callCount: number;
  usedBytes: number;
  totalBytes: number;
  coveragePct: number;
}

interface ScriptCoverageRow {
  scriptId: string;
  url: string;
  functionCount: number;
  rangeCount: number;
  callCount: number;
  usedBytes: number;
  totalBytes: number;
  coveragePct: number;
  functions?: FunctionCoverageRow[];
}

function mergeCoveragePayload(previous: CoveragePayload | null, next: unknown): CoveragePayload {
  const incoming = isRecord(next) ? (next as CoveragePayload) : null;
  const incomingScripts = Array.isArray(incoming?.result) ? incoming.result : [];
  if (!previous || !Array.isArray(previous.result) || previous.result.length === 0) {
    return { result: incomingScripts };
  }
  if (incomingScripts.length === 0) return previous;

  const scripts = new Map<string, CoverageScript>();
  for (const script of previous.result) {
    scripts.set(String(script.scriptId ?? ''), {
      ...script,
      functions: (script.functions ?? []).map((fn) => ({
        ...fn,
        ranges: (fn.ranges ?? []).map((range) => ({ ...range })),
      })),
    });
  }

  for (const script of incomingScripts) {
    const scriptId = String(script.scriptId ?? '');
    const existing = scripts.get(scriptId);
    if (!existing) {
      scripts.set(scriptId, script);
      continue;
    }
    const functions = new Map<string, CoverageFunction>();
    for (const fn of existing.functions ?? []) {
      functions.set(`${fn.functionName}:${fn.isBlockCoverage === true}`, fn);
    }
    for (const fn of script.functions ?? []) {
      const key = `${fn.functionName}:${fn.isBlockCoverage === true}`;
      const current = functions.get(key);
      if (!current) {
        functions.set(key, fn);
        continue;
      }
      const ranges = new Map<string, CoverageRange>();
      for (const range of current.ranges ?? []) {
        ranges.set(`${range.startOffset}:${range.endOffset}`, range);
      }
      for (const range of fn.ranges ?? []) {
        const rangeKey = `${range.startOffset}:${range.endOffset}`;
        const prior = ranges.get(rangeKey);
        ranges.set(rangeKey, {
          startOffset: range.startOffset,
          endOffset: range.endOffset,
          count: Math.max(prior?.count ?? 0, range.count),
        });
      }
      functions.set(key, { ...current, ranges: [...ranges.values()] });
    }
    scripts.set(scriptId, { ...existing, functions: [...functions.values()] });
  }

  return { result: [...scripts.values()] };
}

function summarizeCoverage(
  raw: unknown,
  includeFunctions: boolean,
  urlPattern: string,
  topN: number,
): Record<string, unknown> {
  const payload = isRecord(raw) ? (raw as CoveragePayload) : {};
  const scripts = Array.isArray(payload.result) ? payload.result : [];
  const needle = urlPattern.toLowerCase();
  let totalBytes = 0;
  let usedBytes = 0;

  const rows = scripts
    .filter(
      (script) =>
        needle === '' ||
        String(script.url ?? '')
          .toLowerCase()
          .includes(needle),
    )
    .map((script) => {
      const functions = Array.isArray(script.functions) ? script.functions : [];
      const allRanges = functions.flatMap((fn) => (Array.isArray(fn.ranges) ? fn.ranges : []));
      const scriptBytes = coverageBytes(allRanges);
      totalBytes += scriptBytes.totalBytes;
      usedBytes += scriptBytes.usedBytes;
      let callCount = 0;
      for (const range of allRanges) {
        callCount += Number.isFinite(range.count) ? range.count : 0;
      }

      const row: ScriptCoverageRow = {
        scriptId: String(script.scriptId ?? ''),
        url: String(script.url ?? ''),
        functionCount: functions.length,
        rangeCount: allRanges.length,
        callCount,
        usedBytes: scriptBytes.usedBytes,
        totalBytes: scriptBytes.totalBytes,
        coveragePct:
          scriptBytes.totalBytes > 0
            ? Number(((scriptBytes.usedBytes / scriptBytes.totalBytes) * 100).toFixed(2))
            : 0,
      };

      if (includeFunctions) {
        row.functions = functions
          .map((fn): FunctionCoverageRow => {
            const ranges = Array.isArray(fn.ranges) ? fn.ranges : [];
            const bytes = coverageBytes(ranges);
            const fnCalls = ranges.reduce(
              (sum, range) => sum + (Number.isFinite(range.count) ? range.count : 0),
              0,
            );
            return {
              functionName: String(fn.functionName ?? '(anonymous)'),
              isBlockCoverage: fn.isBlockCoverage === true,
              rangeCount: ranges.length,
              callCount: fnCalls,
              usedBytes: bytes.usedBytes,
              totalBytes: bytes.totalBytes,
              coveragePct:
                bytes.totalBytes > 0
                  ? Number(((bytes.usedBytes / bytes.totalBytes) * 100).toFixed(2))
                  : 0,
            };
          })
          .filter((fn) => fn.rangeCount > 0)
          .toSorted((a, b) => b.usedBytes - a.usedBytes || b.callCount - a.callCount)
          .slice(0, topN);
      }
      return row;
    })
    .toSorted((a, b) => b.usedBytes - a.usedBytes);

  return {
    scriptCount: rows.length,
    usedBytes,
    totalBytes,
    overallCoveragePct: totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(2)) : 0,
    scripts: rows,
  };
}

async function persistCoveragePayload(raw: unknown, artifactPath: string): Promise<string> {
  return writeOutputFile(artifactPath, JSON.stringify(raw, null, 2), {
    allowedRoots: getSafeOutputRoots(),
    allowedRootsDescription: 'project root or system temp directory',
  });
}

/** browser_profiler_coverage — CDP Profiler precise / best-effort JS coverage. */
export async function handleBrowserProfilerCoverage(
  deps: PerformanceToolsDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const action = argEnum(args, 'action', new Set(['start', 'take', 'stop', 'best_effort']));
    const includeFunctions = argBool(args, 'includeFunctions', false);
    const urlPattern = argString(args, 'urlPattern', '');
    const topN = argNumber(args, 'topN', 50);
    const artifactPath = argString(args, 'artifactPath', '');

    if (action === 'start') {
      if (coverageSessions.has(deps.collector)) {
        return {
          success: true,
          running: true,
          message: 'Precise coverage is already running. Use action="take" or "stop".',
        };
      }
      const page = await deps.collector.getActivePage();
      if (!isCDPPageLike(page)) {
        throw new Error('Active page does not support CDP session creation');
      }
      const cdp = await page.createCDPSession();
      try {
        await cdp.send('Profiler.enable');
        await cdp.send('Profiler.startPreciseCoverage', {
          callCount: argBool(args, 'callCount', true),
          detailed: argBool(args, 'detailed', true),
        });
      } catch (error) {
        await cdp.detach().catch(() => undefined);
        throw error;
      }
      coverageSessions.set(deps.collector, { session: cdp, payload: null });
      return {
        success: true,
        running: true,
        message: 'Precise coverage started. Use action="take" or "stop" to collect results.',
      };
    }

    if (action === 'best_effort') {
      const page = await deps.collector.getActivePage();
      if (!isCDPPageLike(page)) {
        throw new Error('Active page does not support CDP session creation');
      }
      const cdp = await page.createCDPSession();
      try {
        await cdp.send('Profiler.enable');
        const raw = await cdp.send<CoveragePayload>('Profiler.getBestEffortCoverage');
        const summary = summarizeCoverage(raw, includeFunctions, urlPattern, topN);
        const result: Record<string, unknown> = { success: true, action, ...summary };
        if (artifactPath) {
          result['artifactPath'] = await persistCoveragePayload(raw, artifactPath);
        }
        return result;
      } finally {
        await cdp.send('Profiler.disable').catch(() => undefined);
        await cdp.detach().catch(() => undefined);
      }
    }

    const state = coverageSessions.get(deps.collector);
    if (!state) {
      throw new ToolError(
        'PREREQUISITE',
        'Precise coverage is not running. Call browser_profiler_coverage action="start" first.',
        { toolName: 'browser_profiler_coverage' },
      );
    }

    let raw: unknown = null;
    try {
      raw = await state.session.send<CoveragePayload>('Profiler.takePreciseCoverage');
      state.payload = mergeCoveragePayload(state.payload, raw);
    } finally {
      if (action === 'stop') {
        await state.session.send('Profiler.stopPreciseCoverage').catch(() => undefined);
        await state.session.send('Profiler.disable').catch(() => undefined);
        await state.session.detach().catch(() => undefined);
        coverageSessions.delete(deps.collector);
      }
    }

    const summary = summarizeCoverage(state.payload, includeFunctions, urlPattern, topN);
    const result: Record<string, unknown> = { success: true, action, ...summary };
    if (artifactPath) {
      result['artifactPath'] = await persistCoveragePayload(state.payload, artifactPath);
    }
    if (action === 'take') {
      result['running'] = true;
    }
    return result;
  });
}

/** browser_trace_categories — list CDP Tracing categories. */
export async function handleBrowserTraceCategories(
  deps: PerformanceToolsDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const filter = argString(args, 'filter', '').toLowerCase();
    const page = await deps.collector.getActivePage();
    if (!isCDPPageLike(page)) {
      throw new Error('Active page does not support CDP session creation');
    }
    const cdp = await page.createCDPSession();
    try {
      const response = await cdp.send<{ categories?: string[] }>('Tracing.getCategories');
      const all = Array.isArray(response.categories) ? response.categories : [];
      const categories = all
        .filter((category) => filter === '' || category.toLowerCase().includes(filter))
        .toSorted((a, b) => a.localeCompare(b));
      return {
        success: true,
        totalAvailable: all.length,
        categoryCount: categories.length,
        categories,
      };
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  });
}

/** browser_trace_marker — insert a clock-sync marker into the active trace. */
export async function handleBrowserTraceMarker(
  deps: PerformanceToolsDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const syncId = argString(args, 'syncId', '').trim();
    if (!syncId) {
      throw new ToolError('VALIDATION', 'syncId is required for a clock-sync marker', {
        toolName: 'browser_trace_marker',
      });
    }
    const state = performanceSessions.get(deps.collector);
    if (!state?.tracingActive) {
      throw new ToolError(
        'PREREQUISITE',
        'No trace is running. Call browser_trace_start before inserting a marker.',
        { toolName: 'browser_trace_marker' },
      );
    }
    const page = await deps.collector.getActivePage();
    if (!isCDPPageLike(page)) {
      throw new Error('Active page does not support CDP session creation');
    }
    const cdp = await page.createCDPSession();
    try {
      await cdp.send('Tracing.recordClockSyncMarker', { syncId });
      return { success: true, syncId, message: 'Clock-sync marker recorded in the active trace.' };
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  });
}

/** browser_trace_status — report trace state without touching the trace. */
export async function handleBrowserTraceStatus(
  deps?: PerformanceMonitorDeps,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const state = getReadOnlySessionState(deps);
    const active = state?.tracingActive ?? false;
    const startedAt = state?.traceStartedAt ?? null;
    return {
      success: true,
      active,
      startedAt: startedAt ? new Date(startedAt).toISOString() : null,
      elapsedMs: startedAt ? Date.now() - startedAt : 0,
      categories: state?.traceCategories ?? null,
      screenshots: state?.traceScreenshots ?? false,
      hint: active
        ? 'Call browser_trace_stop to finalize and save the trace.'
        : 'Call browser_trace_start to begin a trace.',
    };
  });
}

/** browser_profiler_status — report CPU profiling state without touching the profile. */
export async function handleBrowserProfilerStatus(
  deps?: PerformanceMonitorDeps,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const state = getReadOnlySessionState(deps);
    const active = state?.cpuProfilingActive ?? false;
    const startedAt = state?.cpuProfileStartedAt ?? null;
    return {
      success: true,
      active,
      startedAt: startedAt ? new Date(startedAt).toISOString() : null,
      elapsedMs: startedAt ? Date.now() - startedAt : 0,
      samplingInterval: state?.cpuProfileSamplingInterval ?? null,
      hint: active
        ? 'Call browser_cpu_profile_stop to finalize and save the profile.'
        : 'Call browser_cpu_profile_start to begin CPU profiling.',
    };
  });
}
