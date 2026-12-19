/**
 * Regression tests for the STALE branch of the `conflicts` freshness signal.
 *
 * `getCapabilityReport()` is synchronous and can never re-probe, so it reports
 * the cached snapshot plus its age. These tests pin the two halves that were
 * previously untested: crossing `CONFLICTS_TTL_MS` (60 s) without a re-probe
 * must flag the snapshot stale while keeping the ORIGINAL capture time and the
 * ORIGINAL probe values, and a second `detectCapabilities()` past the TTL must
 * clear the flag and advance the capture time.
 *
 * Only `Date` is faked — the async probes in `detectCapabilities()` must keep
 * running on real timers, and no test ever waits a real 60 s.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hypervisor, resetHypervisorForTest } from '@native/byovd';
import type { HypervisorCapabilityReport } from '@native/byovd/Hypervisor.types';

/** Mirrors the private `CONFLICTS_TTL_MS` in `src/native/byovd/Hypervisor.ts`. */
const CONFLICTS_TTL_MS = 60_000;

const T0 = 1_700_000_000_000;

let instance: Hypervisor | null = null;

beforeEach(() => {
  resetHypervisorForTest();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  instance = new Hypervisor();
});

afterEach(async () => {
  if (instance) {
    try {
      await instance.shutdown();
    } catch {
      /* best-effort */
    }
    instance = null;
  }
  vi.useRealTimers();
});

describe('Hypervisor capability report — stale conflicts snapshot', () => {
  it('flags conflicts stale past the TTL without refreshing the capture time', async () => {
    await instance!.detectCapabilities();

    const fresh = instance!.getCapabilityReport();
    expect(fresh.conflictsStale).toBe(false);
    expect(fresh.conflictsCapturedAt).toBe(T0);

    // Clock moves past the TTL; detectCapabilities() is deliberately NOT called.
    vi.setSystemTime(T0 + CONFLICTS_TTL_MS + 1);

    const stale = instance!.getCapabilityReport();
    expect(stale.conflictsStale).toBe(true);
    // The capture time is the ORIGINAL probe time — reading the report must not
    // refresh it, or the staleness signal would be self-defeating.
    expect(stale.conflictsCapturedAt).toBe(T0);
    expect(instance!.getConflictsAgeMs()).toBe(CONFLICTS_TTL_MS + 1);
    // The report warns the consumer in the checklist too.
    expect(
      stale.kernelComponentChecklist.some((step) => step.includes('re-run detectCapabilities()')),
    ).toBe(true);
  });

  it('does not fabricate conflict values on the stale path', async () => {
    await instance!.detectCapabilities();
    const probed = instance!.getConflicts();
    expect(probed).not.toBeNull();

    vi.setSystemTime(T0 + CONFLICTS_TTL_MS + 1);

    const stale = instance!.getCapabilityReport();
    // Still exactly what the probe returned — no re-probe, no invented values.
    expect(stale.conflicts).toEqual(probed);
    expect(stale.conflicts).toEqual(instance!.getConflicts());
  });

  it('clears the stale flag and advances the capture time after a second detectCapabilities()', async () => {
    await instance!.detectCapabilities();
    expect(instance!.getCapabilityReport().conflictsCapturedAt).toBe(T0);

    vi.setSystemTime(T0 + CONFLICTS_TTL_MS + 1);
    expect(instance!.getCapabilityReport().conflictsStale).toBe(true);

    await instance!.detectCapabilities();

    const refreshed = instance!.getCapabilityReport();
    expect(refreshed.conflictsStale).toBe(false);
    expect(refreshed.conflictsCapturedAt).toBe(T0 + CONFLICTS_TTL_MS + 1);
    expect(refreshed.conflictsCapturedAt).toBeGreaterThan(T0);
  });

  it('stays synchronous — getCapabilityReport() never returns a Promise', async () => {
    await instance!.detectCapabilities();

    const report = instance!.getCapabilityReport();
    expect(report).not.toBeInstanceOf(Promise);
    expect(typeof (report as unknown as { then?: unknown }).then).toBe('undefined');

    // Same on the stale path: staleness must not turn the sync API async.
    vi.setSystemTime(T0 + CONFLICTS_TTL_MS + 1);
    const staleReport: HypervisorCapabilityReport = instance!.getCapabilityReport();
    expect(staleReport).not.toBeInstanceOf(Promise);
    expect(typeof (staleReport as unknown as { then?: unknown }).then).toBe('undefined');
    expect(staleReport.conflictsStale).toBe(true);
  });
});
