/**
 * Performance insights over saved Chrome traces and Lighthouse audits.
 *
 * Trace analysis is pure: it never touches the active page. Lighthouse runs in
 * its own headless Chrome instance so auditing does not disturb the session.
 */

import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { ToolError } from '@errors/ToolError';
import {
  argArray,
  argEnum,
  argNumber,
  argString,
  argStringArray,
  argStringRequired,
} from '@server/domains/shared/parse-args';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import type { ToolResponse } from '@server/types';
import { resolveArtifactPath, writeArtifactContent } from '@utils/artifacts';
import { getProjectRoot, getSafeOutputRoots } from '@utils/outputPaths';
import { resolveSafeOutputPath } from '@utils/safeOutput';
import type { DevtoolsContext, DevtoolsPage } from '../cdp';
import { asArray, asRecord, readNumber, readString } from '../cdp';

const DEFAULT_TOP_N = 10;
const LONG_TASK_THRESHOLD_MS = 50;

const INSIGHT_IDS = [
  'long-tasks',
  'layout-shifts',
  'render-blocking',
  'third-party',
  'cache',
  'lcp-phases',
  'dom-size',
] as const;

type InsightId = (typeof INSIGHT_IDS)[number];
type Severity = 'critical' | 'warning' | 'info';

const INSIGHT_ID_SET: ReadonlySet<string> = new Set(INSIGHT_IDS);

const LIGHTHOUSE_CATEGORIES = [
  'performance',
  'accessibility',
  'best-practices',
  'seo',
  'pwa',
] as const;

const LIGHTHOUSE_CATEGORY_SET: ReadonlySet<string> = new Set(LIGHTHOUSE_CATEGORIES);

const LONG_TASK_NAME = /^(?:ThreadControllerImpl::)?RunTask$|^Task$/;

interface TraceEventView {
  readonly name: string;
  readonly category: string;
  readonly phase: string;
  readonly tsMs: number | null;
  readonly durMs: number | null;
  readonly args: Record<string, unknown>;
  readonly tid: number | undefined;
}

interface PerformanceInsight {
  readonly id: InsightId;
  readonly title: string;
  readonly severity: Severity;
  readonly summary: string;
  readonly details: Record<string, unknown>;
}

interface LoadedTrace {
  readonly events: unknown[];
  readonly tracePath?: string;
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function toView(value: unknown): TraceEventView | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = readString(record, 'name');
  if (!name) return undefined;
  const ts = readNumber(record, 'ts');
  const dur = readNumber(record, 'dur');
  return {
    name,
    category: readString(record, 'cat') ?? '',
    phase: readString(record, 'ph') ?? '',
    tsMs: ts === undefined ? null : round(ts / 1000),
    durMs: dur === undefined || dur < 0 ? null : round(dur / 1000),
    args: asRecord(record['args']),
    tid: readNumber(record, 'tid'),
  };
}

/** `args.data` in trace events; CDP-shaped events sometimes place fields at `args`. */
function eventData(view: TraceEventView): Record<string, unknown> {
  return asRecord(view.args['data']);
}

function dataField(view: TraceEventView, key: string): unknown {
  const data = eventData(view);
  if (key in data) return data[key];
  return view.args[key];
}

function dataString(view: TraceEventView, key: string): string | undefined {
  const value = dataField(view, key);
  return typeof value === 'string' ? value : undefined;
}

function parseTraceDocument(text: string): unknown[] {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new ToolError('VALIDATION', 'Trace content is empty.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Some exporters prepend a label or append footer bytes around the JSON
    // payload. Retry on the widest brace-delimited slice before giving up.
    const start = trimmed.search(/[[{]/);
    const end = Math.max(trimmed.lastIndexOf(']'), trimmed.lastIndexOf('}'));
    if (start < 0 || end <= start) {
      throw new ToolError('VALIDATION', 'Trace content is not valid JSON.');
    }
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      throw new ToolError('VALIDATION', 'Trace content is not valid JSON.');
    }
  }

  if (Array.isArray(parsed)) return parsed;
  const traceEvents = asRecord(parsed)['traceEvents'];
  if (Array.isArray(traceEvents)) return traceEvents;
  throw new ToolError(
    'VALIDATION',
    'Trace JSON must be an array of events or an object with a traceEvents array.',
  );
}

async function loadTrace(args: Record<string, unknown>): Promise<LoadedTrace> {
  const requestedPath = argString(args, 'tracePath')?.trim();
  if (requestedPath) {
    const projectRoot = getProjectRoot();
    const candidate = isAbsolute(requestedPath)
      ? requestedPath
      : resolve(projectRoot, requestedPath);
    let safePath: string;
    try {
      safePath = await resolveSafeOutputPath(candidate, {
        allowedRoots: getSafeOutputRoots(),
        allowedRootsDescription: 'project root or system temp directory',
      });
    } catch (error) {
      throw new ToolError(
        'VALIDATION',
        `tracePath is not readable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let text: string;
    try {
      text = await readFile(safePath, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const message = error instanceof Error ? error.message : String(error);
      if (code === 'ENOENT') {
        throw new ToolError('NOT_FOUND', `Trace file not found: ${requestedPath}`);
      }
      if (code === 'EACCES' || code === 'EPERM') {
        throw new ToolError('PERMISSION', `Trace file is not readable: ${requestedPath}`);
      }
      throw new ToolError('RUNTIME', `Failed to read trace file: ${message}`, {
        cause: error instanceof Error ? error : undefined,
      });
    }

    return { events: parseTraceDocument(text), tracePath: requestedPath };
  }

  const inline = argArray(args, 'traceEvents');
  if (!inline) {
    if (args['traceEvents'] !== undefined) {
      throw new ToolError('VALIDATION', 'traceEvents must be an array of trace event objects.');
    }
    throw new ToolError('VALIDATION', 'Provide either tracePath or traceEvents.');
  }
  return { events: inline };
}

interface ResourceTiming {
  readonly requestId: string;
  readonly url: string;
  readonly startMs: number;
  readonly durationMs: number;
}

function collectResourceTimings(views: TraceEventView[]): ResourceTiming[] {
  const starts = new Map<string, { url: string; startMs: number }>();
  const ends = new Map<string, number>();

  for (const view of views) {
    if (view.tsMs === null) continue;
    if (view.name === 'ResourceSendRequest') {
      const url = dataString(view, 'url');
      if (!url) continue;
      const requestId = dataString(view, 'requestId') ?? `url:${url}`;
      starts.set(requestId, { url, startMs: view.tsMs });
      continue;
    }
    if (view.name !== 'ResourceFinish' && view.name !== 'ResourceReceiveResponse') continue;
    const requestId = dataString(view, 'requestId');
    if (!requestId) continue;
    // A finish time supersedes the earlier response timestamp.
    if (view.name === 'ResourceFinish' || !ends.has(requestId)) {
      ends.set(requestId, view.tsMs);
    }
  }

  const timings: ResourceTiming[] = [];
  for (const [requestId, start] of starts) {
    const end = ends.get(requestId);
    timings.push({
      requestId,
      url: start.url,
      startMs: start.startMs,
      durationMs: end === undefined ? 0 : round(Math.max(0, end - start.startMs)),
    });
  }
  return timings;
}

function findPageUrl(views: TraceEventView[]): string | undefined {
  for (const view of views) {
    if (view.name !== 'TracingStartedInBrowser') continue;
    for (const frame of asArray(eventData(view)['frames'])) {
      const url = readString(frame, 'url');
      if (url && /^https?:/i.test(url)) return url;
    }
  }
  for (const view of views) {
    if (view.name !== 'NavigationStart' && view.name !== 'FrameCommittedInBrowser') continue;
    const url = dataString(view, 'url');
    if (url && /^https?:/i.test(url)) return url;
  }
  for (const view of views) {
    if (view.name !== 'ResourceSendRequest') continue;
    if (
      dataString(view, 'resourceType') !== 'Document' &&
      dataString(view, 'fetchType') !== 'Document'
    ) {
      continue;
    }
    const url = dataString(view, 'url');
    if (url && /^https?:/i.test(url)) return url;
  }
  return undefined;
}

const MULTI_PART_SUFFIXES: ReadonlySet<string> = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.au',
  'net.au',
  'org.au',
  'co.jp',
  'ne.jp',
  'or.jp',
  'co.nz',
  'co.kr',
  'co.in',
  'co.za',
  'co.il',
  'co.th',
  'co.id',
  'com.br',
  'com.cn',
  'com.tw',
  'com.hk',
  'com.sg',
  'com.mx',
  'com.tr',
  'com.ar',
  'com.my',
  'com.sa',
  'com.ua',
  'com.vn',
]);

function registrableDomain(input: string | undefined): string | undefined {
  if (!input) return undefined;
  let hostname: string;
  try {
    hostname = new URL(input).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  const normalized = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  if (!normalized) return undefined;
  if (
    normalized === 'localhost' ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(normalized) ||
    normalized.includes(':')
  ) {
    return normalized;
  }
  const labels = normalized.split('.').filter((label) => label.length > 0);
  if (labels.length <= 2) return normalized;
  const tld = labels[labels.length - 1];
  const second = labels[labels.length - 2];
  if (!tld || !second) return normalized;
  if (MULTI_PART_SUFFIXES.has(`${second}.${tld}`) && labels.length >= 3) {
    return labels.slice(-3).join('.');
  }
  return `${second}.${tld}`;
}

function buildLongTasksInsight(views: TraceEventView[], topN: number): PerformanceInsight {
  const tasks = views
    .filter(
      (view) =>
        LONG_TASK_NAME.test(view.name) &&
        view.durMs !== null &&
        view.durMs > LONG_TASK_THRESHOLD_MS,
    )
    .map((view) => ({
      name: view.name,
      durationMs: view.durMs ?? 0,
      ...(view.tsMs !== null ? { startMs: view.tsMs } : {}),
      ...(view.tid !== undefined ? { thread: view.tid } : {}),
    }))
    .toSorted((a, b) => b.durationMs - a.durationMs);
  const totalMs = round(tasks.reduce((sum, task) => sum + task.durationMs, 0));
  const longest = tasks[0];
  const severity: Severity =
    (longest !== undefined && longest.durationMs >= 200) || totalMs >= 500
      ? 'critical'
      : tasks.length > 0
        ? 'warning'
        : 'info';

  const summary =
    longest === undefined
      ? `No main-thread tasks over ${LONG_TASK_THRESHOLD_MS}ms were recorded.`
      : `${tasks.length} long tasks occupied ${totalMs}ms of main-thread time; ` +
        `the longest ran ${longest.durationMs}ms.`;

  return {
    id: 'long-tasks',
    title: 'Long main-thread tasks',
    severity,
    summary,
    details: {
      count: tasks.length,
      totalMs,
      thresholdMs: LONG_TASK_THRESHOLD_MS,
      topTasks: tasks.slice(0, topN),
    },
  };
}

function buildLayoutShiftsInsight(views: TraceEventView[], topN: number): PerformanceInsight {
  const scores: number[] = [];
  const sourceCounts = new Map<string, number>();

  for (const view of views) {
    if (!view.name.includes('LayoutShift') || view.name.includes('Invalidate')) continue;
    const score =
      readNumber(eventData(view), 'score') ??
      readNumber(eventData(view), 'weighted_score_delta') ??
      readNumber(view.args, 'score');
    if (score === undefined) continue;
    scores.push(score);
    for (const node of asArray(eventData(view)['impacted_nodes'])) {
      const source =
        readString(node, 'node_name') ?? readString(node, 'nodeName') ?? readString(node, 'url');
      if (source) sourceCounts.set(source, (sourceCounts.get(source) ?? 0) + 1);
    }
  }

  const scoreTotal = round(scores.reduce((sum, score) => sum + score, 0));
  const topSources = [...sourceCounts.entries()]
    .map(([source, count]) => ({ source, count }))
    .toSorted((a, b) => b.count - a.count || a.source.localeCompare(b.source))
    .slice(0, topN);
  const severity: Severity =
    scoreTotal >= 0.25 ? 'critical' : scoreTotal > 0.1 ? 'warning' : 'info';
  const summary =
    scores.length === 0
      ? 'No scored layout shifts were recorded.'
      : `${scores.length} layout shifts accumulated a score of ${scoreTotal}.`;

  return {
    id: 'layout-shifts',
    title: 'Cumulative layout shift',
    severity,
    summary,
    details: {
      count: scores.length,
      scoreTotal,
      topSources,
    },
  };
}

function isRenderBlockingRequest(view: TraceEventView): boolean {
  const initiator = dataField(view, 'initiator');
  const initiatorType =
    typeof initiator === 'string' ? initiator : readString(asRecord(initiator), 'type');
  if (initiatorType?.toLowerCase() === 'parser') return true;
  return ['renderBlocking', 'blocking', 'isBlocking', 'isRenderBlocking'].some((key) => {
    const value = dataField(view, key);
    return (
      value === true ||
      (typeof value === 'string' && /^(?:blocking|render[_-]?blocking|true)$/i.test(value))
    );
  });
}

function buildRenderBlockingInsight(views: TraceEventView[], topN: number): PerformanceInsight {
  const urls = new Set<string>();
  for (const view of views) {
    if (view.name !== 'ResourceSendRequest' || !isRenderBlockingRequest(view)) continue;
    const url = dataString(view, 'url');
    if (url) urls.add(url);
  }

  const uniqueUrls = [...urls];
  const severity: Severity =
    uniqueUrls.length >= 4 ? 'critical' : uniqueUrls.length > 0 ? 'warning' : 'info';
  const summary =
    uniqueUrls.length === 0
      ? 'No parser-initiated or explicitly render-blocking requests were found.'
      : `${uniqueUrls.length} render-blocking resources delay first paint.`;

  return {
    id: 'render-blocking',
    title: 'Render-blocking resources',
    severity,
    summary,
    details: {
      count: uniqueUrls.length,
      urls: uniqueUrls.slice(0, topN),
    },
  };
}

function buildThirdPartyInsight(views: TraceEventView[], topN: number): PerformanceInsight {
  const pageUrl = findPageUrl(views);
  const pageDomain = registrableDomain(pageUrl);
  const groups = new Map<string, { requests: number; totalMs: number; urls: string[] }>();

  for (const timing of collectResourceTimings(views)) {
    const domain = registrableDomain(timing.url);
    if (!domain || !pageDomain || domain === pageDomain) continue;
    const group = groups.get(domain) ?? { requests: 0, totalMs: 0, urls: [] };
    group.requests += 1;
    group.totalMs = round(group.totalMs + timing.durationMs);
    if (group.urls.length < 3) group.urls.push(timing.url);
    groups.set(domain, group);
  }

  const offenders = [...groups.entries()]
    .map(([domain, group]) => ({ domain, ...group }))
    .toSorted(
      (a, b) =>
        b.totalMs - a.totalMs || b.requests - a.requests || a.domain.localeCompare(b.domain),
    );
  const requests = offenders.reduce((sum, group) => sum + group.requests, 0);
  const totalMs = round(offenders.reduce((sum, group) => sum + group.totalMs, 0));
  const severity: Severity = totalMs >= 1000 ? 'critical' : requests > 0 ? 'warning' : 'info';
  const summary = !pageDomain
    ? 'Page origin could not be determined; third-party resource analysis was skipped.'
    : requests === 0
      ? 'No third-party resources were requested.'
      : `${requests} third-party requests across ${offenders.length} domains totalled ${totalMs}ms.`;

  return {
    id: 'third-party',
    title: 'Third-party resource cost',
    severity,
    summary,
    details: {
      pageDomain: pageDomain ?? null,
      requests,
      totalMs,
      topOffenders: offenders.slice(0, topN),
    },
  };
}

function responseWasCached(data: Record<string, unknown>): boolean {
  for (const key of [
    'fromCache',
    'fromDiskCache',
    'fromMemoryCache',
    'fromServiceWorker',
    'fromPrefetchCache',
  ]) {
    if (data[key] === true) return true;
  }
  const cacheSource = data['cacheSource'];
  return (
    typeof cacheSource === 'string' &&
    cacheSource.length > 0 &&
    !/^(?:none|network|unknown)$/i.test(cacheSource)
  );
}

function buildCacheInsight(views: TraceEventView[]): PerformanceInsight {
  const resourceResponses: Record<string, unknown>[] = [];
  const networkResponses: Record<string, unknown>[] = [];
  let servedFromCacheEvents = 0;

  for (const view of views) {
    if (view.name === 'ResourceReceiveResponse') {
      resourceResponses.push(eventData(view));
    } else if (view.name === 'Network.responseReceived') {
      networkResponses.push(asRecord(dataField(view, 'response')));
    } else if (view.name === 'Network.requestServedFromCache') {
      servedFromCacheEvents += 1;
    }
  }

  let records = resourceResponses;
  let source = 'resource-receive-response';
  if (records.length === 0 && networkResponses.length > 0) {
    records = networkResponses;
    source = 'network-response';
  }

  let requests: number;
  let cacheHits: number;
  if (records.length > 0) {
    requests = records.length;
    cacheHits = records.filter(responseWasCached).length;
  } else if (servedFromCacheEvents > 0) {
    requests = servedFromCacheEvents;
    cacheHits = servedFromCacheEvents;
    source = 'request-served-from-cache';
  } else {
    requests = 0;
    cacheHits = 0;
    source = 'none';
  }

  const hitRatio = requests > 0 ? round(cacheHits / requests) : null;
  const severity: Severity = hitRatio !== null && hitRatio < 0.5 ? 'warning' : 'info';
  const summary =
    hitRatio === null
      ? 'No response cache records were found in the trace.'
      : `${cacheHits}/${requests} responses were served from cache ` +
        `(${Math.round(hitRatio * 100)}% hit ratio).`;

  return {
    id: 'cache',
    title: 'Response cache effectiveness',
    severity,
    summary,
    details: {
      requests,
      cacheHits,
      cacheMisses: requests - cacheHits,
      hitRatio,
      source,
    },
  };
}

function buildLcpInsight(views: TraceEventView[], topN: number): PerformanceInsight {
  const candidates = views.filter(
    (view) =>
      view.name === 'LargestContentfulPaint' || view.name === 'LargestContentfulPaint::Candidate',
  );
  const lcp = candidates.toSorted((a, b) => (a.tsMs ?? 0) - (b.tsMs ?? 0)).at(-1);

  let navigationStart: number | undefined;
  let firstTimestamp: number | undefined;
  for (const view of views) {
    if (view.tsMs === null) continue;
    if (firstTimestamp === undefined || view.tsMs < firstTimestamp) firstTimestamp = view.tsMs;
    if (
      view.name === 'NavigationStart' &&
      (navigationStart === undefined || view.tsMs < navigationStart)
    ) {
      navigationStart = view.tsMs;
    }
  }
  const base = navigationStart ?? firstTimestamp;
  const lcpMs =
    lcp !== undefined && lcp.tsMs !== null && base !== undefined
      ? round(Math.max(0, lcp.tsMs - base))
      : null;

  const phases = views
    .filter(
      (view) =>
        view.name.startsWith('LargestContentfulPaint::') &&
        view.name !== 'LargestContentfulPaint::Candidate' &&
        !view.name.includes('Invalidate') &&
        view.durMs !== null &&
        view.durMs > 0,
    )
    .map((view) => ({ name: view.name, durationMs: view.durMs ?? 0 }))
    .toSorted((a, b) => b.durationMs - a.durationMs)
    .slice(0, topN);

  const element = lcp
    ? (dataString(lcp, 'nodeName') ?? dataString(lcp, 'node') ?? dataString(lcp, 'url'))
    : undefined;
  const severity: Severity =
    lcpMs === null ? 'info' : lcpMs >= 4000 ? 'critical' : lcpMs >= 2500 ? 'warning' : 'info';
  const summary =
    lcp === undefined
      ? 'No LargestContentfulPaint events were recorded.'
      : `Largest contentful paint took ${lcpMs ?? 0}ms${element ? ` (${element})` : ''}` +
        `${phases.length > 0 ? ` with ${phases.length} phase event(s)` : ''}.`;

  return {
    id: 'lcp-phases',
    title: 'Largest Contentful Paint',
    severity,
    summary,
    details: {
      lcpMs,
      element: element ?? null,
      phases,
    },
  };
}

function buildDomSizeInsight(views: TraceEventView[]): PerformanceInsight {
  let domNodes: number | undefined;
  let layoutUpdates = 0;
  let htmlParses = 0;

  const consider = (value: number | undefined): void => {
    if (value !== undefined && (domNodes === undefined || value > domNodes)) domNodes = value;
  };

  for (const view of views) {
    if (view.name === 'UpdateLayoutTree') layoutUpdates += 1;
    if (view.name === 'ParseHTML') htmlParses += 1;

    for (const key of ['elementCount', 'nodeCount', 'documentNodeCount', 'totalElements']) {
      consider(readNumber(eventData(view), key));
      consider(readNumber(view.args, key));
      consider(readNumber(asRecord(view.args['beginData']), key));
      consider(readNumber(asRecord(view.args['endData']), key));
    }
    if (view.name === 'TracingStartedInBrowser') {
      for (const frame of asArray(eventData(view)['frames'])) {
        consider(readNumber(frame, 'nodeCount'));
      }
    }
  }

  const severity: Severity =
    (domNodes !== undefined && domNodes > 3000) || layoutUpdates > 20 ? 'warning' : 'info';
  const summary = domNodes
    ? `Observed DOM size of ${domNodes} nodes with ${layoutUpdates} layout-tree updates ` +
      `and ${htmlParses} HTML parses.`
    : `${layoutUpdates} layout-tree updates and ${htmlParses} HTML parses; ` +
      'no DOM node count was recorded.';

  return {
    id: 'dom-size',
    title: 'DOM size and style pressure',
    severity,
    summary,
    details: {
      domNodes: domNodes ?? null,
      layoutUpdates,
      htmlParses,
    },
  };
}

function buildInsights(views: TraceEventView[], topN: number): PerformanceInsight[] {
  return [
    buildLongTasksInsight(views, topN),
    buildLayoutShiftsInsight(views, topN),
    buildRenderBlockingInsight(views, topN),
    buildThirdPartyInsight(views, topN),
    buildCacheInsight(views),
    buildLcpInsight(views, topN),
    buildDomSizeInsight(views),
  ];
}

function traceDuration(views: TraceEventView[]): number {
  let min: number | undefined;
  let max: number | undefined;
  for (const view of views) {
    if (view.tsMs === null) continue;
    if (min === undefined || view.tsMs < min) min = view.tsMs;
    const end = view.tsMs + (view.durMs ?? 0);
    if (max === undefined || end > max) max = end;
  }
  return min === undefined || max === undefined ? 0 : round(Math.max(0, max - min));
}

function parseTopN(args: Record<string, unknown>): number {
  const requested = argNumber(args, 'topN', DEFAULT_TOP_N);
  if (!Number.isFinite(requested)) return DEFAULT_TOP_N;
  return Math.min(100, Math.max(1, Math.trunc(requested)));
}

function parseInsightFilter(args: Record<string, unknown>): string[] {
  const filter = [
    ...new Set(
      argStringArray(args, 'insights')
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  ];
  const unknown = filter.filter((id) => !INSIGHT_ID_SET.has(id));
  if (unknown.length > 0) {
    throw new ToolError(
      'VALIDATION',
      `Unknown insight id(s): ${unknown.join(', ')}. Expected one of: ${INSIGHT_IDS.join(', ')}.`,
    );
  }
  return filter;
}

export async function handleDevtoolsPerformanceInsight(
  _ctx: DevtoolsContext,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const trace = await loadTrace(args);
    const topN = parseTopN(args);
    const filter = parseInsightFilter(args);
    const views = trace.events
      .map(toView)
      .filter((view): view is TraceEventView => view !== undefined);
    const insights = buildInsights(views, topN);
    const selected =
      filter.length > 0 ? insights.filter((insight) => filter.includes(insight.id)) : insights;

    return {
      stats: {
        eventCount: views.length,
        durationMs: traceDuration(views),
        ...(trace.tracePath ? { tracePath: trace.tracePath } : {}),
      },
      insights: selected,
    };
  });
}

const LIGHTHOUSE_SCREEN_EMULATION = {
  mobile: {
    mobile: true,
    width: 412,
    height: 823,
    deviceScaleFactor: 1.75,
    disabled: false,
  },
  desktop: {
    mobile: false,
    width: 1350,
    height: 940,
    deviceScaleFactor: 1,
    disabled: false,
  },
} as const;

function parseHttpUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ToolError('VALIDATION', 'url must be a non-empty http or https URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ToolError('VALIDATION', `Invalid url: "${trimmed}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ToolError(
      'VALIDATION',
      `url must use http or https, received "${parsed.protocol || trimmed}".`,
    );
  }
  return trimmed;
}

function parseLighthouseCategories(args: Record<string, unknown>): string[] {
  const requested = argStringArray(args, 'categories')
    .map((category) => category.trim())
    .filter((category) => category.length > 0);
  if (requested.length === 0) return ['performance'];
  const unique = [...new Set(requested)];
  const unknown = unique.filter((category) => !LIGHTHOUSE_CATEGORY_SET.has(category));
  if (unknown.length > 0) {
    throw new ToolError(
      'VALIDATION',
      `Unknown Lighthouse categor${unknown.length > 1 ? 'ies' : 'y'}: ${unknown.join(', ')}. ` +
        `Expected one of: ${LIGHTHOUSE_CATEGORIES.join(', ')}.`,
    );
  }
  return unique;
}

function parseLighthouseTimeout(args: Record<string, unknown>): number {
  const requested = argNumber(args, 'timeoutMs', 120000);
  if (!Number.isFinite(requested)) return 120000;
  return Math.min(600000, Math.max(1000, Math.trunc(requested)));
}

function pickModuleFunction(module: unknown, name: string): unknown {
  if (typeof module === 'function') return module;
  const record = asRecord(module);
  const direct = record[name];
  if (typeof direct === 'function') return direct;
  const fallback = record['default'];
  if (typeof fallback === 'function') return fallback;
  const nested = asRecord(fallback)[name];
  return typeof nested === 'function' ? nested : undefined;
}

/** Like `pickModuleFunction`, but never falls back to the module's default export. */
function pickNamedFunction(module: unknown, name: string): unknown {
  const record = asRecord(module);
  const direct = record[name];
  if (typeof direct === 'function') return direct;
  const nested = asRecord(record['default'])[name];
  return typeof nested === 'function' ? nested : undefined;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    reject(new ToolError('TIMEOUT', `${label} timed out after ${timeoutMs}ms.`));
  }, timeoutMs);
  timer.unref?.();
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

function extractReportText(result: unknown): string | undefined {
  const report = asRecord(result)['report'];
  if (typeof report === 'string') return report;
  if (!Array.isArray(report)) return undefined;
  return report.find((entry): entry is string => typeof entry === 'string');
}

function extractScores(result: unknown, categories: string[]): Record<string, number | null> {
  const lhrCategories = asRecord(asRecord(asRecord(result)['lhr'])['categories']);
  const scores: Record<string, number | null> = {};
  for (const category of categories) {
    scores[category] = readNumber(asRecord(lhrCategories[category]), 'score') ?? null;
  }
  return scores;
}

const LIGHTHOUSE_MODES = new Set(['navigation', 'snapshot'] as const);

export function buildLighthouseAuditOptions(options: {
  mode: 'navigation' | 'snapshot';
  url: string;
  categories: string[];
  formFactor: 'mobile' | 'desktop';
  timeoutMs: number;
  port?: number;
}): { url: string; flags: Record<string, unknown> } {
  const flags: Record<string, unknown> = {
    ...(options.port === undefined ? {} : { port: options.port }),
    output: 'json',
    logLevel: 'error',
    onlyCategories: options.categories,
    formFactor: options.formFactor,
    screenEmulation: LIGHTHOUSE_SCREEN_EMULATION[options.formFactor],
    maxWaitForLoad: Math.max(5000, Math.min(60000, options.timeoutMs)),
    ...(options.mode === 'snapshot'
      ? { gatherMode: 'snapshot' as const, disableStorageReset: true }
      : {}),
  };
  return { url: options.url, flags };
}

/** Extract the debugging port from a Puppeteer browser websocket endpoint. */
export function parseDebugPort(wsEndpoint: string): number | undefined {
  try {
    const parsed = new URL(wsEndpoint);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return undefined;
    if (parsed.port === '') return undefined;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
  } catch {
    return undefined;
  }
}

async function requireAuditPage(ctx: DevtoolsContext): Promise<DevtoolsPage> {
  try {
    return await ctx.deps.getPage();
  } catch (error) {
    throw new ToolError('PREREQUISITE', 'Snapshot mode needs an active browser page.', {
      cause: error instanceof Error ? error : undefined,
    });
  }
}

function resolveSnapshotPort(args: Record<string, unknown>, page: DevtoolsPage): number {
  const explicit = argNumber(args, 'port');
  if (explicit !== undefined) {
    if (!Number.isInteger(explicit) || explicit < 1 || explicit > 65535) {
      throw new ToolError('VALIDATION', 'port must be an integer between 1 and 65535.');
    }
    return explicit;
  }
  const endpoint = page.browser?.()?.wsEndpoint?.();
  const derived = endpoint === undefined ? undefined : parseDebugPort(endpoint);
  if (derived === undefined) {
    throw new ToolError(
      'PREREQUISITE',
      'Snapshot mode needs a browser debugging port; pass "port" or use a page whose ' +
        'browser exposes a ws endpoint.',
    );
  }
  return derived;
}

type LighthouseMode = 'navigation' | 'snapshot';

interface LighthouseTarget {
  url: string;
  page: DevtoolsPage | undefined;
  port: number | undefined;
}

interface LighthouseRunner {
  module: unknown;
  run: (targetUrl: string, flags: Record<string, unknown>) => Promise<unknown>;
}

async function resolveAuditTarget(
  ctx: DevtoolsContext,
  args: Record<string, unknown>,
  mode: LighthouseMode,
): Promise<LighthouseTarget> {
  if (mode === 'snapshot') {
    const page = await requireAuditPage(ctx);
    const requestedUrl = argString(args, 'url')?.trim();
    const url = requestedUrl ? parseHttpUrl(requestedUrl) : page.url().trim();
    if (url === '') {
      throw new ToolError('PREREQUISITE', 'The active page has no URL to audit.');
    }
    return { url, page, port: resolveSnapshotPort(args, page) };
  }
  return { url: parseHttpUrl(argStringRequired(args, 'url')), page: undefined, port: undefined };
}

async function loadLighthouseRunner(): Promise<LighthouseRunner> {
  // Variable specifiers keep TypeScript from resolving these optional peers.
  const lighthouseSpec = 'lighthouse';
  let lighthouseModule: unknown;
  try {
    lighthouseModule = await import(lighthouseSpec);
  } catch {
    throw new ToolError(
      'PREREQUISITE',
      'lighthouse is not installed; run `pnpm add -D lighthouse chrome-launcher`',
    );
  }
  const lighthouseCandidate = pickModuleFunction(lighthouseModule, 'default');
  if (typeof lighthouseCandidate !== 'function') {
    throw new ToolError(
      'PREREQUISITE',
      'lighthouse could not be loaded; run `pnpm add -D lighthouse chrome-launcher`',
    );
  }
  return {
    module: lighthouseModule,
    run: lighthouseCandidate as (
      targetUrl: string,
      flags: Record<string, unknown>,
    ) => Promise<unknown>,
  };
}

async function stopChrome(chrome: unknown): Promise<void> {
  const kill = asRecord(chrome)['kill'];
  if (typeof kill !== 'function') return;
  try {
    await (kill as () => Promise<unknown>).call(chrome);
  } catch {
    // Chrome already exited.
  }
}

async function launchAuditChrome(timeoutMs: number): Promise<{ chrome: unknown; port: number }> {
  const launcherSpec = 'chrome-launcher';
  let launcherModule: unknown;
  try {
    launcherModule = await import(launcherSpec);
  } catch {
    throw new ToolError(
      'PREREQUISITE',
      'chrome-launcher is not installed; run `pnpm add -D lighthouse chrome-launcher`',
    );
  }
  const launchCandidate = pickModuleFunction(launcherModule, 'launch');
  if (typeof launchCandidate !== 'function') {
    throw new ToolError(
      'PREREQUISITE',
      'chrome-launcher could not be loaded; run `pnpm add -D lighthouse chrome-launcher`',
    );
  }
  const launchChrome = launchCandidate as (options: Record<string, unknown>) => Promise<unknown>;
  let chrome: unknown;
  try {
    chrome = await withTimeout(
      launchChrome({
        chromeFlags: [
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
        ],
      }),
      timeoutMs,
      'Chrome launch',
    );
  } catch (error) {
    if (error instanceof ToolError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const code = /not found|could not find|ENOENT|no chrome/i.test(message)
      ? 'PREREQUISITE'
      : 'CONNECTION';
    throw new ToolError(code, `Failed to launch headless Chrome: ${message}`, {
      cause: error instanceof Error ? error : undefined,
    });
  }

  const port = readNumber(chrome, 'port');
  if (port === undefined) {
    await stopChrome(chrome);
    throw new ToolError('CONNECTION', 'Headless Chrome did not expose a debugging port.');
  }
  return { chrome, port };
}

interface LighthouseAuditInput {
  mode: LighthouseMode;
  url: string;
  categories: string[];
  formFactor: 'mobile' | 'desktop';
  timeoutMs: number;
  startedAt: number;
  port: number | undefined;
  page: DevtoolsPage | undefined;
  lighthouseModule: unknown;
  runLighthouse: LighthouseRunner['run'];
}

async function runLighthouseAudit(input: LighthouseAuditInput): Promise<unknown> {
  const remaining = Math.max(1000, input.timeoutMs - (Date.now() - input.startedAt));
  const invocation = buildLighthouseAuditOptions({
    mode: input.mode,
    url: input.url,
    categories: input.categories,
    formFactor: input.formFactor,
    timeoutMs: remaining,
    ...(input.port === undefined ? {} : { port: input.port }),
  });
  try {
    const snapshotCandidate =
      input.mode === 'snapshot' ? pickNamedFunction(input.lighthouseModule, 'snapshot') : undefined;
    if (
      input.mode === 'snapshot' &&
      typeof snapshotCandidate === 'function' &&
      input.page?.raw !== undefined
    ) {
      const runSnapshot = snapshotCandidate as (
        targetPage: unknown,
        options: { flags: Record<string, unknown> },
      ) => Promise<unknown>;
      return await withTimeout(
        runSnapshot(input.page.raw, { flags: invocation.flags }),
        remaining,
        'Lighthouse audit',
      );
    }
    return await withTimeout(
      input.runLighthouse(invocation.url, invocation.flags),
      remaining,
      'Lighthouse audit',
    );
  } catch (error) {
    if (error instanceof ToolError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new ToolError('RUNTIME', `Lighthouse audit failed: ${message}`, {
      cause: error instanceof Error ? error : undefined,
    });
  }
}

async function persistLighthouseReport(
  result: unknown,
  outputDir: string | undefined,
): Promise<string> {
  const reportText = extractReportText(result);
  if (!reportText) {
    throw new ToolError('RUNTIME', 'Lighthouse did not return a JSON report.');
  }
  try {
    const artifact = await resolveArtifactPath({
      category: 'reports',
      toolName: 'devtools_lighthouse',
      ext: 'json',
      ...(outputDir ? { customDir: outputDir } : {}),
    });
    await writeArtifactContent(artifact.absolutePath, reportText, {
      encrypt: false,
      category: 'reports',
    });
    return artifact.displayPath;
  } catch (error) {
    throw new ToolError(
      'VALIDATION',
      `Failed to write the Lighthouse report: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error instanceof Error ? error : undefined },
    );
  }
}

export async function handleDevtoolsLighthouseAudit(
  ctx: DevtoolsContext,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const mode = argEnum(args, 'mode', LIGHTHOUSE_MODES, 'navigation');
    const categories = parseLighthouseCategories(args);
    const formFactor = argEnum(
      args,
      'formFactor',
      new Set(['mobile', 'desktop'] as const),
      'mobile',
    );
    const timeoutMs = parseLighthouseTimeout(args);
    const outputDir = argString(args, 'outputDir')?.trim();
    const startedAt = Date.now();

    const target = await resolveAuditTarget(ctx, args, mode);
    const runner = await loadLighthouseRunner();

    let chrome: unknown;
    try {
      let port = target.port;
      if (mode === 'navigation') {
        const launched = await launchAuditChrome(timeoutMs);
        chrome = launched.chrome;
        port = launched.port;
      }

      const result = await runLighthouseAudit({
        mode,
        url: target.url,
        categories,
        formFactor,
        timeoutMs,
        startedAt,
        port,
        page: target.page,
        lighthouseModule: runner.module,
        runLighthouse: runner.run,
      });
      const reportPath = await persistLighthouseReport(result, outputDir);
      const lhr = asRecord(asRecord(result).lhr);
      const warnings = asArray(lhr.runWarnings).filter(
        (warning): warning is string => typeof warning === 'string',
      );

      return {
        mode,
        url: target.url,
        scores: extractScores(result, categories),
        reportPath,
        warnings,
        timingMs: Date.now() - startedAt,
      };
    } finally {
      await stopChrome(chrome);
    }
  });
}
