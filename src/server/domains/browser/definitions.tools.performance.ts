import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

/**
 * Atomic performance primitives (P0 + Phase 2).
 *
 * Each tool is a single CDP / Web API primitive — no pipeline orchestration:
 * - browser_performance_observer     → in-page PerformanceObserver subscription
 * - browser_resource_timing          → Resource Timing API decomposition
 * - browser_cdp_performance_metrics  → CDP Performance.getMetrics()
 * - v8_type_profile                  → CDP Profiler type profile (start/stop)
 * - browser_get_metrics              → Web Vitals + memory + engine counters
 * - browser_trace_start / _stop      → Chrome performance trace (split pair)
 * - browser_cpu_profile_start / _stop → CDP CPU profiling (split pair)
 * - browser_profiler_coverage       → Profiler precise/best-effort JS coverage
 * - browser_trace_categories/_marker/_status → Tracing categories, clock sync, state
 */
export const browserPerformanceToolDefinitions: Tool[] = [
  tool('browser_performance_observer', (t) =>
    t
      .desc(
        'Atomic primitive: subscribe to PerformanceObserver entry types in the active page and ' +
          'return both buffered and live entries observed during a collection window. ' +
          'Entry types are passed through to PerformanceObserver.observe({ type }) verbatim ' +
          '(e.g. largest-contentful-paint, layout-shift, longtask, event, long-animation-frame); ' +
          'unsupported entry types are skipped silently. One observer per type — the API does ' +
          'not accept multiple types in a single observe() call.',
      )
      .array('entryTypes', { type: 'string' }, 'PerformanceObserver entry types to observe')
      .number('durationMs', 'Collection window in ms (live entries after buffered scan)', {
        default: 5000,
        minimum: 100,
      })
      .boolean('buffered', 'Include entries buffered before the observer was created', {
        default: true,
      })
      .required('entryTypes')
      .query(),
  ),
  tool('browser_resource_timing', (t) =>
    t
      .desc(
        'Atomic primitive: read Resource Timing API entries for the active page and decompose ' +
          'each resource into dns / connect / tls / ttfb / download phases plus transfer and ' +
          'body sizes. Optionally include Server-Timing headers and filter by URL substring. ' +
          'A read-only snapshot — no observers or listeners are installed.',
      )
      .string('urlPattern', 'Case-insensitive URL substring filter (empty = all resources)')
      .boolean('includeServerTiming', 'Include Server-Timing entries (entry.serverTiming)', {
        default: false,
      })
      .number('limit', 'Max resources to return', { default: 50, minimum: 1, maximum: 1000 })
      .query(),
  ),
  tool('browser_cdp_performance_metrics', (t) =>
    t
      .desc(
        'Atomic primitive: fetch browser runtime metrics via CDP Performance.getMetrics() on ' +
          'the active page. Returns raw CDP-level counters (LayoutCount, RecalcStyleCount, ' +
          'ScriptDuration, TaskDuration, JSHeapUsedSize, Nodes, Documents, Frames, ...) — ' +
          'not Web Vitals (use browser_get_metrics for those).',
      )
      .query(),
  ),
  tool('v8_type_profile', (t) =>
    t
      .desc(
        'Atomic primitive: start or stop V8 type profiling via CDP ' +
          'Profiler.startTypeProfile() / takeTypeProfile() / stopTypeProfile(). ' +
          'Type profiles record the runtime types flowing through each function entry ' +
          '(type:Array, type:Object, type:number, ...) — the raw material for deobfuscating ' +
          'VM dispatchers or polymorphic call sites. action="stop" returns per-script entries ' +
          'and optionally persists the raw profile to a JSON artifact (artifacts/profiles/).',
      )
      .enum('action', ['start', 'stop'], 'Action')
      .string(
        'artifactPath',
        'Write the raw profile JSON to this path on stop (auto path when omitted)',
      )
      .number('topN', 'Top N function entries per script in the summary', {
        default: 20,
        minimum: 1,
      })
      .required('action')
      .query(),
  ),
  // ── Phase 2: split action-enum tools + migrated perf metrics ──
  tool('browser_get_metrics', (t) =>
    t
      .desc(
        'Atomic primitive: collect page performance metrics via PerformanceMonitor — ' +
          'Web Vitals (FCP, LCP, CLS, TTFB), DOM timing (domContentLoaded, loadComplete), ' +
          'engine-level counters (scriptDuration, layoutDuration, recalcStyleDuration) and ' +
          'JS heap sizes (usedJSHeapSize / totalJSHeapSize / jsHeapSizeLimit). ' +
          'Optionally include the raw performance timeline entries. Replaces the legacy ' +
          'network-domain performance_get_metrics (still working as a backward-compat alias).',
      )
      .boolean('includeTimeline', 'Include raw performance timeline entries', {
        default: false,
      })
      .query(),
  ),
  tool('browser_trace_start', (t) =>
    t
      .desc(
        'Atomic primitive: begin a Chrome performance trace on the active page via ' +
          'page.tracing.start(). Pair with browser_trace_stop to save the trace to disk. ' +
          'Use a sensible categories list when you have a specific hypothesis (e.g. ' +
          '["devtools.timeline","v8.execute","blink.user_timing"]); the default set covers ' +
          'most profiling needs. reload=true reloads the page after tracing starts (so the ' +
          'trace covers the full document lifecycle); ignoreCache bypasses the HTTP cache for ' +
          'that reload; autoStop=true stops and saves the trace immediately to filePath.',
      )
      .array('categories', { type: 'string' }, 'Trace categories to capture (omit = default set)')
      .boolean('screenshots', 'Capture screenshots during tracing', { default: false })
      .boolean('reload', 'Reload the active page after tracing starts', { default: false })
      .boolean('ignoreCache', 'Bypass the HTTP cache for the reload (reload=true)', {
        default: false,
      })
      .boolean('autoStop', 'Stop tracing and save immediately after the reload', {
        default: false,
      })
      .string('filePath', 'Output path for autoStop (use .gz to gzip)'),
  ),
  tool('browser_trace_stop', (t) =>
    t
      .desc(
        'Atomic primitive: stop the Chrome performance trace started by browser_trace_start ' +
          'and persist it to artifacts/traces/ (or to a custom path). Pass filePath as an alias ' +
          'for artifactPath; a path ending in .gz gzip-compresses the trace. Returns event ' +
          'count, file size, and a Chrome DevTools hint. Fails clearly if tracing was never ' +
          'started or has already been stopped.',
      )
      .string('artifactPath', 'Custom output path (omit = auto path under artifacts/traces/)')
      .string('filePath', 'Alias for artifactPath (use a .gz suffix to gzip the trace)')
      .number('maxSizeMB', 'Cap the saved trace size in MB; larger traces are truncated', {
        minimum: 1,
        maximum: 100000,
      })
      .query(),
  ),
  tool('browser_profiler_status', (t) =>
    t
      .desc(
        'Report whether CDP CPU profiling is running, when it started, elapsed time, and the ' +
          'sampling interval requested at start. Read-only; does not touch the profile.',
      )
      .query(),
  ),
  tool('browser_cpu_profile_start', (t) =>
    t
      .desc(
        'Atomic primitive: begin CDP CPU profiling on the active page (Profiler.start). ' +
          'Pair with browser_cpu_profile_stop to save the .cpuprofile. Set samplingInterval ' +
          'to 30-100 µs for high-resolution profiles (default 1000 µs / 1 ms).',
      )
      .number(
        'samplingInterval',
        'Sampling interval in microseconds. Default: 1000 (1ms). 30-100 for high-res. Range: 30-10000',
        { minimum: 30, maximum: 10000 },
      ),
  ),
  tool('browser_cpu_profile_stop', (t) =>
    t
      .desc(
        'Atomic primitive: stop CDP CPU profiling, rank hot functions by sample count, ' +
          'and persist the raw profile to artifacts/profiles/ (or a custom path). The hot ' +
          'function list is derived from the samples array — modern Chrome profiles do not ' +
          'populate hitCount. Fails clearly if profiling was never started.',
      )
      .string('artifactPath', 'Custom output path (omit = auto path under artifacts/profiles/)')
      .number('topN', 'Cap the hot-functions list to N entries (default 20)', {
        default: 20,
        minimum: 1,
      })
      .query(),
  ),
  tool('browser_profiler_coverage', (t) =>
    t
      .desc(
        'Atomic primitive: collect JavaScript coverage through CDP Profiler precise coverage. ' +
          'action="start" enables call-count and block-level collection; "take" returns coverage ' +
          'without stopping; "stop" takes the final snapshot and releases the persistent session; ' +
          '"best_effort" reads coverage accumulated before collection started (no start required). ' +
          'Summaries report per-script and per-function used/total bytes plus call counts; ' +
          'includeFunctions adds the per-function breakdown and artifactPath persists the raw CDP payload.',
      )
      .enum('action', ['start', 'take', 'stop', 'best_effort'], 'Coverage action')
      .boolean('callCount', 'Collect per-function call counts (start)', { default: true })
      .boolean('detailed', 'Collect block-level coverage (start)', { default: true })
      .boolean('includeFunctions', 'Include per-function coverage rows', { default: false })
      .string('urlPattern', 'Case-insensitive URL substring filter')
      .number('topN', 'Maximum function rows per script', {
        default: 50,
        minimum: 1,
        maximum: 1000,
      })
      .string('artifactPath', 'Write the raw CDP coverage payload to this path')
      .required('action'),
  ),
  tool('browser_trace_categories', (t) =>
    t
      .desc(
        'Atomic primitive: list the Chrome trace categories available through CDP ' +
          'Tracing.getCategories, optionally filtered by a case-insensitive substring. ' +
          'Chrome reports categories only while a trace is active, so call this after ' +
          'browser_trace_start (or while another trace is running).',
      )
      .string('filter', 'Case-insensitive category substring filter')
      .query(),
  ),
  tool('browser_trace_marker', (t) =>
    t
      .desc(
        'Atomic primitive: insert a named clock-sync marker into the active trace via ' +
          'CDP Tracing.recordClockSyncMarker. Use the same syncId when recording an external ' +
          'clock so both timelines can be aligned. Requires browser_trace_start to be running.',
      )
      .string('syncId', 'Marker id shared with the external clock source')
      .required('syncId'),
  ),
  tool('browser_trace_status', (t) =>
    t
      .desc(
        'Report whether a performance trace is running, when it started, elapsed time, and ' +
          'the categories requested at start. Read-only; does not touch the trace.',
      )
      .query(),
  ),
];
