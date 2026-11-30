/**
 * The probes corpus exists so that no mechanism can report «no effect» merely
 * because the quality fixture never gave it anything to do.
 *
 * These assertions are the contract for that corpus:
 *   1. every probe names a real tool and belongs to a known mechanism;
 *   2. a probe carrying session context actually needs it (a stateless case
 *      would score identically and prove nothing);
 *   3. for the mechanisms that can be switched at construction time, the probe
 *      really flips. Environment-gated mechanisms (tier penalty, recency,
 *      rerank multipliers) cannot be re-read inside one process; their flips
 *      are recorded by the ablation table and by the process-level runs.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { initRegistry } from '@server/registry';
import { buildMechanismProbeFixture } from './fixtures/mechanism-probes.fixture';
import type { ProbeCase } from './fixtures/mechanism-probes.fixture';
import { runSearchEvaluation } from '../../../scripts/search-tune/evaluation';
import { SEARCH_MECHANISMS } from '../../../scripts/search-tune/ablation';

/** Gold rank per case id; 0 means «not in top-k». */
async function goldRanks(
  cases: readonly ProbeCase[],
  overrides: Record<string, unknown>,
): Promise<Readonly<Record<string, number>>> {
  const report = await runSearchEvaluation({
    corpus: 'probes',
    cases,
    searchConfigOverrides: overrides,
    latencyRepeats: 1,
    include: { perCase: true, significance: false, ledger: false },
  });
  const ranks: Record<string, number> = {};
  for (const caseMetrics of report.perCase ?? []) {
    const probe = cases.find((candidate) => candidate.id === caseMetrics.id);
    const gold = probe?.expectations[0]?.tool ?? '';
    ranks[caseMetrics.id] = caseMetrics.ranked.findIndex((r) => r.name === gold) + 1;
  }
  return ranks;
}

const INTENT_RULES = [
  {
    pattern: '\\b(interceptor|intercept)\\b',
    boosts: [{ tool: 'console_inject_fetch_interceptor', bonus: 3 }],
  },
  { pattern: '\\bworkflow\\b', boosts: [{ tool: 'run_extension_workflow', bonus: 3 }] },
  {
    pattern: '\\bmodify\\b.*\\brequests?\\b',
    boosts: [{ tool: 'network_intercept', bonus: 3 }],
  },
];

describe('mechanism probes', () => {
  const { cases } = buildMechanismProbeFixture();
  const mechanismIds = new Set(SEARCH_MECHANISMS.map((mechanism) => mechanism.id));

  beforeAll(async () => {
    await initRegistry();
  });

  it('every probe is tagged with a mechanism the ablation knows', () => {
    expect(cases.length).toBeGreaterThan(0);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    for (const probe of cases) {
      expect(
        mechanismIds.has(probe.mechanism),
        `probe ${probe.id} names unknown mechanism ${probe.mechanism}`,
      ).toBe(true);
      expect(probe.expectations.length).toBeGreaterThan(0);
      expect(probe.tags?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it('probes that need session context carry it', () => {
    const recency = cases.filter((c) => c.id.startsWith('probe-recency'));
    expect(recency.length).toBeGreaterThanOrEqual(3);
    for (const probe of recency) {
      expect(probe.recentTools?.[0]).toBe(probe.expectations[0]?.tool);
    }
    const tiered = cases.filter((c) => c.id.startsWith('probe-tier'));
    expect(tiered.length).toBeGreaterThanOrEqual(3);
    for (const probe of tiered) {
      expect(probe.profile).toBe('search');
      expect(probe.visibleDomains?.length).toBe(1);
    }
  });

  it('explicit-mention probes lose rank without the lift', async () => {
    const subset = cases.filter((c) => c.id.startsWith('probe-mention'));
    const on = await goldRanks(subset, {});
    const off = await goldRanks(subset, { enableExplicitMention: false });
    for (const probe of subset) {
      expect(on[probe.id], probe.id).toBe(1);
      expect(off[probe.id] ?? 0, probe.id).toBeGreaterThan(on[probe.id] ?? 0);
    }
  }, 60_000);

  it('intent-band probes lose rank with the bands disabled', async () => {
    const subset = cases.filter((c) => c.id.startsWith('probe-intent'));
    expect(subset.length).toBeGreaterThanOrEqual(2);
    // Rules must be present in both arms: the shipped default has none, so
    // without them the comparison would measure the missing configuration.
    const shared = { intentToolBoostRules: INTENT_RULES };
    const on = await goldRanks(subset, shared);
    const off = await goldRanks(subset, { ...shared, enableIntentBonusBands: false });
    for (const probe of subset) {
      expect(on[probe.id], probe.id).toBe(1);
      expect(off[probe.id] ?? 0, probe.id).toBeGreaterThan(on[probe.id] ?? 0);
    }
  }, 60_000);

  it('the confidence floor suppresses a verbose-but-answerable query', async () => {
    const subset = cases.filter((c) => c.id.startsWith('probe-confidence'));
    expect(subset.length).toBeGreaterThanOrEqual(1);
    const on = await goldRanks(subset, {});
    const off = await goldRanks(subset, { enableScoreCalibration: false });
    for (const probe of subset) {
      expect(on[probe.id] ?? 0, `${probe.id} should be suppressed`).toBe(0);
      expect(off[probe.id] ?? 0, `${probe.id} should surface without the floor`).toBeGreaterThan(0);
    }
  }, 60_000);
});
