import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createDevtoolsState,
  type DevtoolsContext,
  type DevtoolsPage,
} from '@server/domains/devtools/cdp';
import { performanceToolDefinitions } from '@server/domains/devtools/definitions.performance';
import {
  buildLighthouseAuditOptions,
  handleDevtoolsLighthouseAudit,
  handleDevtoolsPerformanceInsight,
  parseDebugPort,
} from '@server/domains/devtools/handlers/performance';
import type { ToolResponse } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';

interface Insight {
  id: string;
  title: string;
  severity: 'critical' | 'warning' | 'info';
  summary: string;
  details: Record<string, unknown>;
}

interface InsightPayload {
  success: boolean;
  code?: string;
  error?: string;
  stats?: {
    eventCount: number;
    durationMs: number;
    tracePath?: string;
  };
  insights?: Insight[];
}

interface ErrorPayload {
  success: boolean;
  code?: string;
  error?: string;
}

function createContext() {
  const getPage = vi.fn(async (): Promise<DevtoolsPage> => {
    throw new Error('performance tools must not touch the active page');
  });
  const ctx: DevtoolsContext = { deps: { getPage }, state: createDevtoolsState() };
  return { ctx, getPage };
}

function traceEvents(): Record<string, unknown>[] {
  return [
    {
      name: 'TracingStartedInBrowser',
      cat: 'devtools.timeline',
      ph: 'I',
      ts: 900_000,
      args: { data: { frames: [{ url: TEST_URLS.root }] } },
    },
    {
      name: 'NavigationStart',
      cat: 'blink.user_timing',
      ph: 'R',
      ts: 1_000_000,
      args: { data: { url: TEST_URLS.root } },
    },
    { name: 'RunTask', cat: 'toplevel', ph: 'X', ts: 1_100_000, dur: 80_000, tid: 1 },
    {
      name: 'ThreadControllerImpl::RunTask',
      cat: 'toplevel',
      ph: 'X',
      ts: 1_200_000,
      dur: 300_000,
      tid: 1,
    },
    {
      name: 'LayoutShift',
      cat: 'devtools.timeline',
      ph: 'I',
      ts: 1_300_000,
      args: { data: { score: 0.1, impacted_nodes: [{ node_name: 'IMG.hero' }] } },
    },
    {
      name: 'LayoutShift',
      ph: 'I',
      ts: 1_400_000,
      args: { data: { score: 0.2, impacted_nodes: [{ node_name: 'DIV.banner' }] } },
    },
    {
      name: 'ResourceSendRequest',
      ph: 'X',
      ts: 1_500_000,
      dur: 0,
      args: {
        data: {
          requestId: 'r1',
          url: `${TEST_URLS.root}/app.js`,
          initiator: { type: 'parser' },
          renderBlocking: 'blocking',
        },
      },
    },
    {
      name: 'ResourceSendRequest',
      ph: 'X',
      ts: 1_600_000,
      dur: 0,
      args: { data: { requestId: 'r2', url: 'https://cdn.thirdparty.com/lib.js' } },
    },
    {
      name: 'ResourceReceiveResponse',
      ph: 'I',
      ts: 1_550_000,
      args: { data: { requestId: 'r1', fromCache: true } },
    },
    { name: 'ResourceFinish', ph: 'I', ts: 1_550_000, args: { data: { requestId: 'r1' } } },
    {
      name: 'ResourceReceiveResponse',
      ph: 'I',
      ts: 1_650_000,
      args: { data: { requestId: 'r2', fromCache: false } },
    },
    { name: 'ResourceFinish', ph: 'I', ts: 1_700_000, args: { data: { requestId: 'r2' } } },
    {
      name: 'LargestContentfulPaint',
      ph: 'I',
      ts: 3_900_000,
      args: { data: { nodeName: 'IMG.hero' } },
    },
    { name: 'LargestContentfulPaint::ImagePaint', ph: 'X', ts: 3_900_000, dur: 40_000 },
    { name: 'ParseHTML', ph: 'X', ts: 1_100_000, dur: 20_000 },
    {
      name: 'UpdateLayoutTree',
      ph: 'X',
      ts: 1_200_000,
      dur: 10_000,
      args: { beginData: { elementCount: 4200 } },
    },
  ];
}

async function callInsight(args: Record<string, unknown>): Promise<InsightPayload> {
  const { ctx, getPage } = createContext();
  const response: ToolResponse = await handleDevtoolsPerformanceInsight(ctx, args);
  const payload = parseJson<InsightPayload>(getResponseText(response));
  if (payload.success) expect(getPage).not.toHaveBeenCalled();
  return payload;
}

function insightById(payload: InsightPayload, id: string): Insight {
  const insight = payload.insights?.find((candidate) => candidate.id === id);
  if (!insight) throw new Error(`missing insight ${id}`);
  return insight;
}

describe('devtools_performance_insight', () => {
  it('derives every insight from inline trace events', async () => {
    const events = traceEvents();
    const payload = await callInsight({ traceEvents: events });

    expect(payload.success).toBe(true);
    expect(payload.stats?.eventCount).toBe(events.length);
    expect(payload.stats?.durationMs).toBe(3040);
    expect(payload.stats?.tracePath).toBeUndefined();
    expect(payload.insights?.map((insight) => insight.id)).toEqual([
      'long-tasks',
      'layout-shifts',
      'render-blocking',
      'third-party',
      'cache',
      'lcp-phases',
      'dom-size',
    ]);

    const longTasks = insightById(payload, 'long-tasks');
    expect(longTasks.severity).toBe('critical');
    expect(longTasks.details['count']).toBe(2);
    expect(longTasks.details['totalMs']).toBe(380);

    const layoutShifts = insightById(payload, 'layout-shifts');
    expect(layoutShifts.severity).toBe('critical');
    expect(layoutShifts.details['scoreTotal']).toBe(0.3);
    expect(layoutShifts.details['topSources']).toEqual([
      { source: 'DIV.banner', count: 1 },
      { source: 'IMG.hero', count: 1 },
    ]);

    const renderBlocking = insightById(payload, 'render-blocking');
    expect(renderBlocking.severity).toBe('warning');
    expect(renderBlocking.details['urls']).toEqual([`${TEST_URLS.root}/app.js`]);

    const thirdParty = insightById(payload, 'third-party');
    expect(thirdParty.severity).toBe('warning');
    expect(thirdParty.details['pageDomain']).toBe('example.com');
    expect(thirdParty.details['requests']).toBe(1);
    expect(thirdParty.details['totalMs']).toBe(100);
    expect(thirdParty.details['topOffenders']).toEqual([
      {
        domain: 'thirdparty.com',
        requests: 1,
        totalMs: 100,
        urls: ['https://cdn.thirdparty.com/lib.js'],
      },
    ]);

    const cache = insightById(payload, 'cache');
    expect(cache.severity).toBe('info');
    expect(cache.details['requests']).toBe(2);
    expect(cache.details['cacheHits']).toBe(1);
    expect(cache.details['hitRatio']).toBe(0.5);

    const lcp = insightById(payload, 'lcp-phases');
    expect(lcp.severity).toBe('warning');
    expect(lcp.details['lcpMs']).toBe(2900);
    expect(lcp.details['element']).toBe('IMG.hero');
    expect(lcp.details['phases']).toEqual([
      { name: 'LargestContentfulPaint::ImagePaint', durationMs: 40 },
    ]);

    const domSize = insightById(payload, 'dom-size');
    expect(domSize.severity).toBe('warning');
    expect(domSize.details['domNodes']).toBe(4200);
    expect(domSize.details['layoutUpdates']).toBe(1);
  });

  it('filters insights by id and honours topN', async () => {
    const payload = await callInsight({
      traceEvents: traceEvents(),
      insights: ['cache', 'long-tasks'],
      topN: 1,
    });

    expect(payload.success).toBe(true);
    expect(payload.insights?.map((insight) => insight.id)).toEqual(['long-tasks', 'cache']);
    const longTasks = insightById(payload, 'long-tasks');
    expect((longTasks.details['topTasks'] as unknown[]).length).toBe(1);
  });

  it('requires a trace source', async () => {
    const payload = await callInsight({});
    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
  });

  it('rejects a non-array traceEvents value and unknown insight ids', async () => {
    const nonArray = await callInsight({ traceEvents: 'not-an-array' });
    expect(nonArray.success).toBe(false);
    expect(nonArray.code).toBe('VALIDATION');

    const unknown = await callInsight({ traceEvents: [], insights: ['nope'] });
    expect(unknown.success).toBe(false);
    expect(unknown.code).toBe('VALIDATION');
    expect(unknown.error).toContain('nope');
  });

  it('reads a raw-array trace file and echoes its path', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'devtools-perf-'));
    try {
      const path = join(directory, 'raw.json');
      await writeFile(path, JSON.stringify(traceEvents()), 'utf8');

      const payload = await callInsight({ tracePath: path });

      expect(payload.success).toBe(true);
      expect(payload.stats?.tracePath).toBe(path);
      expect(payload.stats?.eventCount).toBe(traceEvents().length);
      expect(insightById(payload, 'long-tasks').severity).toBe('critical');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reads a BOM-prefixed {traceEvents} object file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'devtools-perf-'));
    try {
      const path = join(directory, 'wrapped.json');
      await writeFile(path, `\uFEFF${JSON.stringify({ traceEvents: traceEvents() })}`, 'utf8');

      const payload = await callInsight({ tracePath: path });

      expect(payload.success).toBe(true);
      expect(payload.stats?.eventCount).toBe(traceEvents().length);
      expect(insightById(payload, 'cache').details['hitRatio']).toBe(0.5);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects trace paths that escape the allowed roots', async () => {
    const payload = await callInsight({ tracePath: '../escape.json' });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(payload.error).toContain('tracePath');
  });

  it('rejects a trace file with invalid JSON', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'devtools-perf-'));
    try {
      const path = join(directory, 'broken.json');
      await writeFile(path, 'not json', 'utf8');

      const payload = await callInsight({ tracePath: path });

      expect(payload.success).toBe(false);
      expect(payload.code).toBe('VALIDATION');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

async function callLighthouse(args: Record<string, unknown>): Promise<ErrorPayload> {
  const { ctx } = createContext();
  return parseJson<ErrorPayload>(getResponseText(await handleDevtoolsLighthouseAudit(ctx, args)));
}

function snapshotContext(options: { wsEndpoint?: string; url?: string }) {
  const page: DevtoolsPage = {
    url: () => options.url ?? TEST_URLS.root,
    createCDPSession: async () => {
      throw new Error('snapshot audit must not create a devtools CDP session');
    },
    evaluate: async () => undefined,
    ...(options.wsEndpoint === undefined
      ? {}
      : { browser: () => ({ wsEndpoint: () => options.wsEndpoint as string }) }),
  };
  const ctx: DevtoolsContext = {
    deps: { getPage: async () => page },
    state: createDevtoolsState(),
  };
  return ctx;
}

async function callSnapshot(
  args: Record<string, unknown>,
  options: { wsEndpoint?: string; url?: string } = {},
): Promise<ErrorPayload> {
  const ctx = snapshotContext(options);
  return parseJson<ErrorPayload>(getResponseText(await handleDevtoolsLighthouseAudit(ctx, args)));
}

describe('devtools_lighthouse_audit', () => {
  it('rejects non-http URLs before loading any dependency', async () => {
    const payload = await callLighthouse({ url: 'file:///tmp/index.html' });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(payload.error).toContain('http');
  });

  it('requires a url and validates categories and form factor', async () => {
    const missing = await callLighthouse({});
    expect(missing.success).toBe(false);
    expect(missing.code).toBe('VALIDATION');

    const category = await callLighthouse({
      url: TEST_URLS.root,
      categories: ['performance', 'not-a-category'],
    });
    expect(category.success).toBe(false);
    expect(category.code).toBe('VALIDATION');
    expect(category.error).toContain('not-a-category');

    const formFactor = await callLighthouse({
      url: TEST_URLS.root,
      formFactor: 'tablet',
    });
    expect(formFactor.success).toBe(false);
    expect(formFactor.code).toBe('VALIDATION');
  });

  it('reports the missing optional dependency as a prerequisite', async () => {
    const payload = await callLighthouse({ url: TEST_URLS.root });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('PREREQUISITE');
    expect(payload.error).toContain('pnpm add -D lighthouse chrome-launcher');
  });
});

describe('devtools_lighthouse_audit snapshot mode', () => {
  it('builds navigation and snapshot Lighthouse flags', () => {
    const snapshot = buildLighthouseAuditOptions({
      mode: 'snapshot',
      url: TEST_URLS.root,
      categories: ['performance'],
      formFactor: 'desktop',
      timeoutMs: 30_000,
      port: 9222,
    });
    expect(snapshot.url).toBe(TEST_URLS.root);
    expect(snapshot.flags).toMatchObject({
      port: 9222,
      output: 'json',
      onlyCategories: ['performance'],
      formFactor: 'desktop',
      gatherMode: 'snapshot',
      disableStorageReset: true,
      maxWaitForLoad: 30_000,
    });

    const navigation = buildLighthouseAuditOptions({
      mode: 'navigation',
      url: TEST_URLS.root,
      categories: ['accessibility'],
      formFactor: 'mobile',
      timeoutMs: 10_000,
    });
    expect(navigation.flags).not.toHaveProperty('port');
    expect(navigation.flags).not.toHaveProperty('gatherMode');
    expect(navigation.flags).not.toHaveProperty('disableStorageReset');
    expect(navigation.flags.onlyCategories).toEqual(['accessibility']);
  });

  it('derives and parses the browser debugging port', () => {
    expect(parseDebugPort('ws://127.0.0.1:9222/devtools/browser/abc')).toBe(9222);
    expect(parseDebugPort('ws://[::1]:9333/devtools/browser/abc')).toBe(9333);
    expect(parseDebugPort('http://127.0.0.1:9222/devtools/browser/abc')).toBeUndefined();
    expect(parseDebugPort('ws://example.com/devtools/browser/abc')).toBeUndefined();
    expect(parseDebugPort('not a url')).toBeUndefined();
  });

  it('requires an active page for snapshot audits', async () => {
    const payload = await callLighthouse({ mode: 'snapshot' });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('PREREQUISITE');
    expect(payload.error).toContain('active browser page');
  });

  it('requires a debugging port when the page exposes no ws endpoint', async () => {
    const payload = await callSnapshot({ mode: 'snapshot' });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('PREREQUISITE');
    expect(payload.error).toContain('debugging port');
  });

  it('validates an explicit port and reports the missing dependency', async () => {
    const invalid = await callSnapshot(
      { mode: 'snapshot', port: 0 },
      { wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/abc' },
    );
    expect(invalid.success).toBe(false);
    expect(invalid.code).toBe('VALIDATION');

    const missing = await callSnapshot(
      { mode: 'snapshot', port: 9222 },
      { wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/abc' },
    );
    expect(missing.success).toBe(false);
    expect(missing.code).toBe('PREREQUISITE');
    expect(missing.error).toContain('lighthouse is not installed');
  });
});

describe('performance tool definitions', () => {
  it('registers the insight and lighthouse tools with the expected annotations', () => {
    expect(performanceToolDefinitions.map((definition) => definition.name)).toEqual([
      'devtools_performance_insight',
      'devtools_lighthouse_audit',
    ]);
    const insight = performanceToolDefinitions[0];
    const lighthouse = performanceToolDefinitions[1];
    expect(insight?.annotations?.readOnlyHint).toBe(true);
    expect(lighthouse?.inputSchema.required).toBeUndefined();
    const properties = lighthouse?.inputSchema.properties as
      | Record<string, { default?: unknown; enum?: unknown[] }>
      | undefined;
    expect(properties?.mode?.default).toBe('navigation');
    expect(properties?.mode?.enum).toEqual(['navigation', 'snapshot']);
    expect(properties?.port).toBeDefined();
    expect(lighthouse?.annotations?.destructiveHint).toBe(true);
    expect(lighthouse?.annotations?.openWorldHint).toBe(true);
  });
});
