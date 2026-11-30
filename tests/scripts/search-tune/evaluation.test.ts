import { describe, expect, it } from 'vitest';

import { runSearchEvaluation } from '../../../scripts/search-tune/evaluation';
import type { BaselineArtifact, SearchEngineLike } from '../../../scripts/search-tune/evaluation';
import { aggregateSearchMetrics } from '../../../scripts/search-tune/metrics';
import type { SearchEvalCase } from '../../server/search/fixtures/search-quality.fixture';

const CASES: readonly SearchEvalCase[] = [
  {
    id: 'alpha',
    title: 'alpha',
    query: 'alpha',
    topK: 10,
    expectations: [{ tool: 'tool_a', gain: 3 }],
    tags: [],
  },
  {
    id: 'beta',
    title: 'beta',
    query: 'beta',
    topK: 10,
    expectations: [{ tool: 'tool_b', gain: 2 }],
    tags: [],
  },
];

function stubEngine(rankings: Readonly<Record<string, readonly string[]>>): SearchEngineLike {
  return {
    extensionEtag: '',
    async search(query: string) {
      const names = rankings[query] ?? [];
      return names.map((name, index) => ({ name, score: 1 / (index + 1), domain: null }));
    },
  };
}

function perfectEngine(): SearchEngineLike {
  return stubEngine({ alpha: ['tool_a', 'tool_b'], beta: ['tool_b', 'tool_a'] });
}

function zeroBaseline(cases: readonly SearchEvalCase[]): BaselineArtifact {
  const perCase = cases.map((testCase) => ({
    id: testCase.id,
    reciprocalRankAt10: 0,
    ndcgAt10: 0,
    hitAt1: 0 as const,
    hitAt3: 0 as const,
    hitAt5: 0 as const,
  }));
  const aggregate = aggregateSearchMetrics(
    cases.map(() => ({
      reciprocalRankAt10: 0,
      ndcgAt10: 0,
      hitAt1: 0 as const,
      hitAt3: 0 as const,
      hitAt5: 0 as const,
      firstRelevantRank: null,
    })),
  );
  return {
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    corpus: { kind: 'fixture', toolCount: 2, caseCount: cases.length },
    config: { paramsHash: 'baseline', paramOverrides: {} },
    aggregate,
    latency: { p50: 0, p90: 0, p95: 0, p99: 0, max: 0, samples: 0 },
    perCase,
  };
}

describe('runSearchEvaluation', () => {
  it('returns an ok report with stable rankings across latency repeats', async () => {
    const report = await runSearchEvaluation({
      corpus: 'fixture',
      engine: perfectEngine(),
      toolCountHint: 2,
      cases: CASES,
      latencyRepeats: 2,
      include: { perCase: true },
    });
    expect(report.status).toBe('ok');
    expect(report.aggregate.pAt1).toBe(1);
    expect(report.corpus.toolCount).toBe(2);
    expect(report.perCase).toHaveLength(2);
    expect(report.determinism.identical).toBe(true);
    expect(report.determinism.rankedHash).toHaveLength(16);
  });

  it('scores the realtime corpus against the shipped registry, not the sample', async () => {
    // Recorded usage must be measured on the catalog the user actually searched;
    // falling back to the 165-tool fixture sample would report a corpus nobody
    // ever ran. The fixture is ~165 tools, the registry is several hundred.
    const report = await runSearchEvaluation({
      corpus: 'realtime',
      cases: CASES,
      latencyRepeats: 1,
      include: { perCase: false },
    });
    expect(report.status).toBe('ok');
    expect(report.corpus.kind).toBe('realtime');
    expect(report.corpus.toolCount).toBeGreaterThan(200);
  });

  it('computes paired deltas against a baseline and returns a verdict', async () => {
    const report = await runSearchEvaluation({
      corpus: 'fixture',
      engine: perfectEngine(),
      toolCountHint: 2,
      cases: CASES,
      latencyRepeats: 1,
      compareTo: zeroBaseline(CASES),
      include: { significance: true },
    });
    expect(report.delta?.point).toBeCloseTo(1, 5);
    expect(report.delta?.winLossTie).toEqual({ wins: 2, losses: 0, ties: 0 });
    expect(report.delta?.verdict).toBe('adopt');
  });

  it('reports the ledger from the injected source', async () => {
    const counts = { scoreStages: 20, tunableParams: 35, runtimeDeps: 22, searchLoc: 5_000 };
    const report = await runSearchEvaluation({
      corpus: 'fixture',
      engine: perfectEngine(),
      toolCountHint: 2,
      cases: CASES,
      latencyRepeats: 1,
      include: { ledger: true },
      ledgerSource: { read: async () => counts },
    });
    expect(report.ledger).toEqual(counts);
  });

  it('blocks when every case throws', async () => {
    const failing: SearchEngineLike = {
      extensionEtag: '',
      async search() {
        throw new Error('boom');
      },
    };
    const report = await runSearchEvaluation({
      corpus: 'fixture',
      engine: failing,
      toolCountHint: 2,
      cases: CASES,
      latencyRepeats: 1,
    });
    expect(report.status).toBe('blocked');
    expect(report.blockers.filter((blocker) => blocker.startsWith('case-error:'))).toHaveLength(2);
  });

  it('passes the active tool set to every engine call', async () => {
    const seen: Array<ReadonlySet<string> | undefined> = [];
    const engine: SearchEngineLike = {
      extensionEtag: '',
      async search(query, _topK, activeToolNames) {
        seen.push(activeToolNames);
        return (query === 'alpha' ? ['tool_a'] : ['tool_b']).map((name, index) => ({
          name,
          score: 1 / (index + 1),
          domain: null,
        }));
      },
    };

    const report = await runSearchEvaluation({
      corpus: 'fixture',
      engine,
      toolCountHint: 2,
      cases: CASES,
      // Duplicates and ordering must not survive normalisation.
      activeToolNames: ['z_tool', 'a_tool', 'z_tool'],
      latencyRepeats: 2,
    });

    expect(seen.length).toBeGreaterThan(0);
    for (const active of seen) {
      expect(active).toBeInstanceOf(Set);
      expect([...active!]).toEqual(['a_tool', 'z_tool']);
    }
    expect(report.config.activeToolNames).toEqual(['a_tool', 'z_tool']);
    expect(report.status).toBe('ok');
  });

  it('passes undefined when nothing is active', async () => {
    const seen: Array<ReadonlySet<string> | undefined> = [];
    const engine: SearchEngineLike = {
      extensionEtag: '',
      async search(_query, _topK, activeToolNames) {
        seen.push(activeToolNames);
        return [];
      },
    };

    const report = await runSearchEvaluation({
      corpus: 'fixture',
      engine,
      cases: CASES,
      latencyRepeats: 1,
      activeToolNames: [],
    });

    expect(seen.every((active) => active === undefined)).toBe(true);
    expect(report.config.activeToolNames).toEqual([]);
  });

  it('runs per-case session states, ignoring stale keys', async () => {
    const seen = new Map<string, ReadonlySet<string> | undefined>();
    const engine: SearchEngineLike = {
      extensionEtag: '',
      async search(query, _topK, activeToolNames) {
        seen.set(query, activeToolNames);
        return [];
      },
    };

    const report = await runSearchEvaluation({
      corpus: 'fixture',
      engine,
      toolCountHint: 2,
      cases: CASES,
      latencyRepeats: 1,
      activeToolNames: ['uniform_tool'],
      activeToolNamesByCase: {
        alpha: ['b_tool', 'a_tool', 'a_tool'],
        beta: [], // resolves to nothing -> falls through to the uniform set
        ghost: ['ignored_tool'], // no such case
      },
    });

    expect([...(seen.get('alpha') ?? [])]).toEqual(['a_tool', 'b_tool']);
    expect([...(seen.get('beta') ?? [])]).toEqual(['uniform_tool']);
    expect(report.config.perCaseActiveSets).toBe(1);
    // A stale id must not move the hash: it is not part of the run.
    const withoutGhost = await runSearchEvaluation({
      corpus: 'fixture',
      engine,
      toolCountHint: 2,
      cases: CASES,
      latencyRepeats: 1,
      activeToolNames: ['uniform_tool'],
      activeToolNamesByCase: { alpha: ['a_tool', 'b_tool'] },
    });
    expect(report.config.paramsHash).toBe(withoutGhost.config.paramsHash);
  });

  it('keeps activation states out of the same params hash', async () => {
    const base = {
      corpus: 'fixture' as const,
      engine: perfectEngine(),
      toolCountHint: 2,
      cases: CASES,
      latencyRepeats: 1,
    };
    const idle = await runSearchEvaluation(base);
    const active = await runSearchEvaluation({ ...base, activeToolNames: ['a_tool'] });
    const reordered = await runSearchEvaluation({
      ...base,
      activeToolNames: ['b_tool', 'a_tool'],
    });
    const sameOrder = await runSearchEvaluation({
      ...base,
      activeToolNames: ['a_tool', 'b_tool'],
    });

    // A baseline measured while idle cannot be paired against an activated run.
    expect(active.config.paramsHash).not.toBe(idle.config.paramsHash);
    expect(reordered.config.paramsHash).toBe(sameOrder.config.paramsHash);
  });

  it('blocks an empty corpus', async () => {
    const report = await runSearchEvaluation({
      corpus: 'fixture',
      engine: stubEngine({}),
      cases: [],
      latencyRepeats: 1,
    });
    expect(report.status).toBe('blocked');
    expect(report.blockers).toContain('insufficient-cases');
  });
});
