/**
 * Regression tests for PR-06:
 * 1. Per-collector PerformanceSessionState isolation in performance-tools.ts
 * 2. Shared cpu-profile extraction (no browser -> network runtime import)
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCodeCollectorMock, parseJson } from '@tests/server/domains/shared/mock-factories';
import {
  buildHotFunctions as sharedBuildHotFunctions,
  toCpuProfilePayload as sharedToCpuProfilePayload,
} from '@server/domains/shared/cpu-profile';
import {
  buildHotFunctions as networkBuildHotFunctions,
  toCpuProfilePayload as networkToCpuProfilePayload,
} from '@server/domains/network/handlers/network-types';

const { createMonitorMock } = vi.hoisted(() => ({
  createMonitorMock: vi.fn(() => ({
    getPerformanceMetrics: vi.fn(async () => ({ fcp: 42 })),
    getPerformanceTimeline: vi.fn(async () => []),
    startTracing: vi.fn(async () => undefined),
    stopTracing: vi.fn(async () => ({
      artifactPath: '/tmp/trace.json',
      eventCount: 10,
      sizeBytes: 1024,
    })),
    startCPUProfiling: vi.fn(async () => undefined),
    stopCPUProfiling: vi.fn(async () => ({
      nodes: [{ id: 1, callFrame: { functionName: 'hotFn', url: 'app.js', lineNumber: 3 } }],
      samples: [1, 1],
      startTime: 0,
      endTime: 250,
    })),
  })),
}));

vi.mock('@modules/monitor/PerformanceMonitor', () => ({
  PerformanceMonitor: vi.fn(function () {
    return createMonitorMock();
  }),
}));

const autoImport = async () => await import('@server/domains/browser/handlers/performance-tools');

describe('performance-tools multi-session state isolation', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { resetPerformanceMonitorForTest } = await autoImport();
    resetPerformanceMonitorForTest();
  });

  it('does not clobber session A tracing state when session B creates a monitor or queries metrics', async () => {
    const {
      handleBrowserGetMetrics,
      handleBrowserTraceStart,
      handleBrowserTraceStatus,
      handleBrowserTraceStop,
    } = await autoImport();

    const collectorA = createCodeCollectorMock();
    const collectorB = createCodeCollectorMock();

    const startA = parseJson<{ success?: boolean }>(
      await handleBrowserTraceStart(
        { collector: collectorA },
        { categories: ['devtools.timeline'], screenshots: true },
      ),
    );
    expect(startA.success).toBe(true);

    // Session B instantiates a fresh monitor via get_metrics — must NOT reset session A's state.
    const metricsB = parseJson<{ success?: boolean }>(
      await handleBrowserGetMetrics({ collector: collectorB }, {}),
    );
    expect(metricsB.success).toBe(true);

    const statusA = parseJson<{
      active?: boolean;
      categories?: string[] | null;
      screenshots?: boolean;
    }>(await handleBrowserTraceStatus({ collector: collectorA }));
    const statusB = parseJson<{
      active?: boolean;
      categories?: string[] | null;
      screenshots?: boolean;
    }>(await handleBrowserTraceStatus({ collector: collectorB }));

    expect(statusA.active).toBe(true);
    expect(statusA.categories).toEqual(['devtools.timeline']);
    expect(statusA.screenshots).toBe(true);
    expect(statusB.active).toBe(false);
    expect(statusB.categories).toBeNull();
    expect(statusB.screenshots).toBe(false);

    // Session B cannot stop session A's trace, while session A can still stop cleanly.
    const stopB = parseJson<{ success?: boolean; code?: string }>(
      await handleBrowserTraceStop({ collector: collectorB }, {}),
    );
    expect(stopB.success).toBe(false);
    expect(stopB.code).toBe('PREREQUISITE');

    const stopA = parseJson<{ success?: boolean; artifactPath?: string }>(
      await handleBrowserTraceStop({ collector: collectorA }, {}),
    );
    expect(stopA.success).toBe(true);
    expect(stopA.artifactPath).toBe('/tmp/trace.json');
  });

  it('isolates concurrent CPU profiling sessions per collector', async () => {
    const {
      handleBrowserCpuProfileStart,
      handleBrowserCpuProfileStop,
      handleBrowserProfilerStatus,
    } = await autoImport();

    const collectorA = createCodeCollectorMock();
    const collectorB = createCodeCollectorMock();

    expect(
      parseJson<{ success?: boolean }>(
        await handleBrowserCpuProfileStart({ collector: collectorA }, { samplingInterval: 50 }),
      ).success,
    ).toBe(true);

    expect(
      parseJson<{ success?: boolean }>(
        await handleBrowserCpuProfileStart({ collector: collectorB }, { samplingInterval: 200 }),
      ).success,
    ).toBe(true);

    const statusA = parseJson<{ active?: boolean; samplingInterval?: number | null }>(
      await handleBrowserProfilerStatus({ collector: collectorA }),
    );
    const statusB = parseJson<{ active?: boolean; samplingInterval?: number | null }>(
      await handleBrowserProfilerStatus({ collector: collectorB }),
    );
    expect(statusA).toMatchObject({ active: true, samplingInterval: 50 });
    expect(statusB).toMatchObject({ active: true, samplingInterval: 200 });

    // Stopping session A leaves session B active.
    const stopA = parseJson<{ success?: boolean }>(
      await handleBrowserCpuProfileStop({ collector: collectorA }, {}),
    );
    expect(stopA.success).toBe(true);

    expect(
      parseJson<{ active?: boolean }>(await handleBrowserProfilerStatus({ collector: collectorA }))
        .active,
    ).toBe(false);
    expect(
      parseJson<{ active?: boolean; samplingInterval?: number | null }>(
        await handleBrowserProfilerStatus({ collector: collectorB }),
      ),
    ).toMatchObject({ active: true, samplingInterval: 200 });

    const stopB = parseJson<{ success?: boolean }>(
      await handleBrowserCpuProfileStop({ collector: collectorB }, {}),
    );
    expect(stopB.success).toBe(true);
  });

  it('re-exports shared cpu-profile helpers from network-types without duplicating logic', () => {
    expect(networkBuildHotFunctions).toBe(sharedBuildHotFunctions);
    expect(networkToCpuProfilePayload).toBe(sharedToCpuProfilePayload);

    const payload = sharedToCpuProfilePayload({
      nodes: [
        { id: 1, callFrame: { functionName: 'root', url: 'app.js', lineNumber: 1 }, children: [2] },
        { id: 2, callFrame: { functionName: 'leaf', url: 'app.js', lineNumber: 10 } },
      ],
      samples: [2, 2, 1],
      startTime: 100,
      endTime: 300,
    });
    expect(payload).not.toBeNull();
    const { hotFunctions } = sharedBuildHotFunctions(payload!);
    expect(hotFunctions[0]).toMatchObject({ functionName: 'root', hitCount: 3 });
    expect(hotFunctions[1]).toMatchObject({ functionName: 'leaf', hitCount: 2 });
  });
});
