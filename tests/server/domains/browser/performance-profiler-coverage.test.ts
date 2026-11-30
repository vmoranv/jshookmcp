/**
 * browser_profiler_coverage / browser_trace_categories / browser_trace_marker /
 * browser_trace_status — Profiler precise coverage and Tracing primitives.
 */

import { describe, expect, it, vi } from 'vitest';
import { parseJson } from '@tests/server/domains/shared/mock-factories';
import { TEST_URLS } from '@tests/shared/test-urls';
import { beforeEach } from 'vitest';

const { mockMethods } = vi.hoisted(() => ({
  mockMethods: {
    startTracing: vi.fn(),
    stopTracing: vi.fn(),
    startCPUProfiling: vi.fn(),
    stopCPUProfiling: vi.fn(),
  },
}));

vi.mock('@modules/monitor/PerformanceMonitor', () => ({
  PerformanceMonitor: vi.fn(() => mockMethods),
}));

const autoImport = async () => await import('@server/domains/browser/handlers/performance-tools');

interface CoverageRange {
  startOffset: number;
  endOffset: number;
  count: number;
}

interface CoverageScript {
  scriptId: string;
  url: string;
  functions: Array<{
    functionName: string;
    isBlockCoverage: boolean;
    ranges: CoverageRange[];
  }>;
}

function createCoveragePayload(): { result: CoverageScript[] } {
  return {
    result: [
      {
        scriptId: '1',
        url: `${TEST_URLS.a}/app.js`,
        functions: [
          {
            functionName: 'hot',
            isBlockCoverage: true,
            ranges: [
              { startOffset: 0, endOffset: 10, count: 1 },
              { startOffset: 5, endOffset: 15, count: 2 },
            ],
          },
        ],
      },
      {
        scriptId: '2',
        url: `${TEST_URLS.b}/vendor.js`,
        functions: [
          {
            functionName: 'cold',
            isBlockCoverage: true,
            ranges: [
              { startOffset: 0, endOffset: 20, count: 0 },
              { startOffset: 20, endOffset: 30, count: 2 },
            ],
          },
        ],
      },
    ],
  };
}

function createSession(): {
  send: ReturnType<typeof vi.fn>;
  detach: ReturnType<typeof vi.fn>;
} {
  let coverageTakes = 0;
  return {
    send: vi.fn(async (method: string) => {
      if (method === 'Profiler.takePreciseCoverage') {
        coverageTakes += 1;
        // Chrome may return only fresh data on a subsequent take; stop must
        // still report the cumulative snapshot.
        return coverageTakes === 1 ? createCoveragePayload() : { result: [] };
      }
      if (method === 'Profiler.getBestEffortCoverage') return createCoveragePayload();
      if (method === 'Tracing.getCategories') {
        return { categories: ['v8', 'devtools.timeline', 'blink.user_timing'] };
      }
      return {};
    }),
    detach: vi.fn(async () => {}),
  };
}

function createDeps(session: ReturnType<typeof createSession>) {
  const page = { createCDPSession: vi.fn(async () => session) };
  return { collector: { getActivePage: vi.fn(async () => page) } };
}

interface CoverageResponse {
  success?: boolean;
  running?: boolean;
  scriptCount?: number;
  usedBytes?: number;
  totalBytes?: number;
  overallCoveragePct?: number;
  scripts?: Array<{
    url: string;
    callCount: number;
    usedBytes: number;
    totalBytes: number;
    coveragePct: number;
    functions?: Array<{ functionName: string; callCount: number; usedBytes: number }>;
  }>;
}

describe('browser_profiler_coverage', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { resetCoverageSessionsForTest, resetPerformanceMonitorForTest } = await autoImport();
    resetPerformanceMonitorForTest();
    resetCoverageSessionsForTest();
  });

  it('start → take → stop keeps one persistent CDP session and unions ranges', async () => {
    const session = createSession();
    const deps = createDeps(session);
    const { handleBrowserProfilerCoverage } = await autoImport();

    const started = parseJson<CoverageResponse>(
      await handleBrowserProfilerCoverage(deps, { action: 'start' }),
    );
    expect(started.success).toBe(true);
    expect(started.running).toBe(true);
    expect(session.send).toHaveBeenCalledWith('Profiler.enable');
    expect(session.send).toHaveBeenCalledWith('Profiler.startPreciseCoverage', {
      callCount: true,
      detailed: true,
    });

    const taken = parseJson<CoverageResponse>(
      await handleBrowserProfilerCoverage(deps, { action: 'take', includeFunctions: true }),
    );
    expect(taken.scriptCount).toBe(2);
    expect(taken.usedBytes).toBe(25);
    expect(taken.totalBytes).toBe(45);
    expect(taken.overallCoveragePct).toBe(55.56);
    expect(taken.scripts?.[0]).toMatchObject({
      url: `${TEST_URLS.a}/app.js`,
      callCount: 3,
      usedBytes: 15,
      totalBytes: 15,
      coveragePct: 100,
    });
    expect(taken.scripts?.[0]?.functions?.[0]).toMatchObject({
      functionName: 'hot',
      callCount: 3,
      usedBytes: 15,
    });
    expect(taken.scripts?.[1]).toMatchObject({
      url: `${TEST_URLS.b}/vendor.js`,
      callCount: 2,
      usedBytes: 10,
      totalBytes: 30,
      coveragePct: 33.33,
    });
    expect(session.send).not.toHaveBeenCalledWith('Profiler.stopPreciseCoverage');
    expect(session.detach).not.toHaveBeenCalled();

    const stopped = parseJson<CoverageResponse>(
      await handleBrowserProfilerCoverage(deps, { action: 'stop' }),
    );
    expect(stopped.success).toBe(true);
    expect(stopped.scriptCount).toBe(2);
    expect(stopped.usedBytes).toBe(25);
    expect(session.send).toHaveBeenCalledWith('Profiler.stopPreciseCoverage');
    expect(session.send).toHaveBeenCalledWith('Profiler.disable');
    expect(session.detach).toHaveBeenCalledTimes(1);
  });

  it('filters scripts by URL substring', async () => {
    const session = createSession();
    const deps = createDeps(session);
    const { handleBrowserProfilerCoverage } = await autoImport();

    await handleBrowserProfilerCoverage(deps, { action: 'start' });
    const result = parseJson<CoverageResponse>(
      await handleBrowserProfilerCoverage(deps, {
        action: 'take',
        urlPattern: 'vendor',
      }),
    );

    expect(result.scriptCount).toBe(1);
    expect(result.scripts?.[0]?.url).toContain('vendor.js');
  });

  it('best_effort works without start and detaches its session', async () => {
    const session = createSession();
    const deps = createDeps(session);
    const { handleBrowserProfilerCoverage } = await autoImport();

    const result = parseJson<CoverageResponse>(
      await handleBrowserProfilerCoverage(deps, { action: 'best_effort' }),
    );

    expect(result.success).toBe(true);
    expect(result.scriptCount).toBe(2);
    expect(session.send).toHaveBeenCalledWith('Profiler.getBestEffortCoverage');
    expect(session.send).toHaveBeenCalledWith('Profiler.disable');
    expect(session.detach).toHaveBeenCalledTimes(1);
  });

  it('take/stop without start fail as PREREQUISITE', async () => {
    const session = createSession();
    const deps = createDeps(session);
    const { handleBrowserProfilerCoverage } = await autoImport();

    const result = parseJson<{ success?: boolean; error?: string; code?: string }>(
      await handleBrowserProfilerCoverage(deps, { action: 'take' }),
    );
    expect(result.success).toBe(false);
    expect(result.code).toBe('PREREQUISITE');
    expect(session.send).not.toHaveBeenCalled();
  });
});

describe('tracing primitives', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { resetCoverageSessionsForTest, resetPerformanceMonitorForTest } = await autoImport();
    resetPerformanceMonitorForTest();
    resetCoverageSessionsForTest();
  });

  it('lists and filters Tracing categories', async () => {
    const session = createSession();
    const deps = createDeps(session);
    const { handleBrowserTraceCategories } = await autoImport();

    const result = parseJson<{
      success?: boolean;
      totalAvailable?: number;
      categoryCount?: number;
      categories?: string[];
    }>(await handleBrowserTraceCategories(deps, { filter: 'v8' }));

    expect(result.success).toBe(true);
    expect(result.totalAvailable).toBe(3);
    expect(result.categoryCount).toBe(1);
    expect(result.categories).toEqual(['v8']);
    expect(session.detach).toHaveBeenCalledTimes(1);
  });

  it('records a clock-sync marker only while tracing is active', async () => {
    const session = createSession();
    const deps = createDeps(session);
    const { handleBrowserTraceStart, handleBrowserTraceMarker, handleBrowserTraceStatus } =
      await autoImport();

    const missing = parseJson<{ success?: boolean; code?: string }>(
      await handleBrowserTraceMarker(deps, { syncId: 'clock-1' }),
    );
    expect(missing.success).toBe(false);
    expect(missing.code).toBe('PREREQUISITE');

    mockMethods.startTracing.mockResolvedValue(undefined);
    await handleBrowserTraceStart(deps, {
      categories: ['devtools.timeline'],
      screenshots: true,
    });
    const marker = parseJson<{ success?: boolean; syncId?: string }>(
      await handleBrowserTraceMarker(deps, { syncId: 'clock-1' }),
    );
    expect(marker.success).toBe(true);
    expect(marker.syncId).toBe('clock-1');
    expect(session.send).toHaveBeenCalledWith('Tracing.recordClockSyncMarker', {
      syncId: 'clock-1',
    });

    const status = parseJson<{
      active?: boolean;
      startedAt?: string | null;
      elapsedMs?: number;
      categories?: string[] | null;
      screenshots?: boolean;
    }>(await handleBrowserTraceStatus());
    expect(status.active).toBe(true);
    expect(status.startedAt).toBeTruthy();
    expect(status.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(status.categories).toEqual(['devtools.timeline']);
    expect(status.screenshots).toBe(true);

    mockMethods.stopTracing.mockResolvedValue({
      artifactPath: 'trace.json',
      eventCount: 1,
      sizeBytes: 10,
    });
    await autoImport().then(({ handleBrowserTraceStop }) => handleBrowserTraceStop(deps, {}));
    const after = parseJson<{ active?: boolean }>(await handleBrowserTraceStatus());
    expect(after.active).toBe(false);
  });

  it('reports CPU profiler state and sampling interval', async () => {
    const session = createSession();
    const deps = createDeps(session);
    const {
      handleBrowserCpuProfileStart,
      handleBrowserCpuProfileStop,
      handleBrowserProfilerStatus,
    } = await autoImport();

    const idle = parseJson<{ active?: boolean; samplingInterval?: number | null }>(
      await handleBrowserProfilerStatus(),
    );
    expect(idle.active).toBe(false);
    expect(idle.samplingInterval).toBeNull();

    mockMethods.startCPUProfiling.mockResolvedValue(undefined);
    await handleBrowserCpuProfileStart(deps, { samplingInterval: 100 });
    const active = parseJson<{
      active?: boolean;
      startedAt?: string | null;
      elapsedMs?: number;
      samplingInterval?: number | null;
    }>(await handleBrowserProfilerStatus());
    expect(active.active).toBe(true);
    expect(active.startedAt).toBeTruthy();
    expect(active.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(active.samplingInterval).toBe(100);

    mockMethods.stopCPUProfiling.mockResolvedValue({
      nodes: [{ id: 1, callFrame: { functionName: 'main' }, hitCount: 0 }],
      samples: [1],
      startTime: 0,
      endTime: 1000,
    });
    await handleBrowserCpuProfileStop(deps, {});
    const stopped = parseJson<{ active?: boolean; samplingInterval?: number | null }>(
      await handleBrowserProfilerStatus(),
    );
    expect(stopped.active).toBe(false);
    expect(stopped.samplingInterval).toBeNull();
  });

  it('rejects an empty syncId', async () => {
    const session = createSession();
    const deps = createDeps(session);
    const { handleBrowserTraceMarker } = await autoImport();

    const result = parseJson<{ success?: boolean; code?: string }>(
      await handleBrowserTraceMarker(deps, { syncId: '   ' }),
    );
    expect(result.success).toBe(false);
    expect(result.code).toBe('VALIDATION');
  });
});
