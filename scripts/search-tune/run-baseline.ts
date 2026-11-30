/**
 * Produce a durable baseline artifact by running the single evaluation seam
 * under a parameter set. Env overrides are applied before the engine module is
 * imported, because constants are read at module load.
 *
 * The case slice is explicit: `--split tune` measures what the optimizer was
 * allowed to see, `--split frozen` measures the governance gate (cases the
 * optimizer never reads), `--split all` (default) keeps the historical
 * whole-fixture artifact.
 *
 * Usage:
 *   tsx scripts/search-tune/run-baseline.ts --corpus fixture \
 *     --params scripts/search-tune/baselines/params-2026-11-23-h03.json \
 *     --out scripts/search-tune/baselines/fixture.defaults.json \
 *     --winner h03 --optimizer-score 0.8554 --tuning-ms 520000
 *   tsx scripts/search-tune/run-baseline.ts --split frozen \
 *     --out scripts/search-tune/baselines/fixture.frozen.json
 *   tsx scripts/search-tune/run-baseline.ts --corpus realtime \
 *     --out artifacts/search-tuning/realtime.json   # recorded usage, deduped
 *
 *   --corpus realtime ignores --split: the tuner never wrote that slice.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

import { buildSearchQualityFixture } from '../../tests/server/search/fixtures/search-quality.fixture';
import type { SearchEvalCase } from '../../tests/server/search/fixtures/search-quality.fixture';
import type { BaselineProvenance, CorpusKind } from './evaluation';
import { describeFrozenSplit, splitTuneFrozen } from './frozen-split';

/**
 * Recorded real queries, deduplicated by text: the tracker logs one record per
 * search click, so the same phrasing appears once per use and would otherwise
 * weight the corpus by popularity.
 */
async function loadRealtimeCases(): Promise<{ cases: readonly SearchEvalCase[] }> {
  const { loadRealtimeDataset } = await import('./datasets/realtime');
  const dataset = await loadRealtimeDataset();
  const seen = new Set<string>();
  const cases = dataset.cases.filter((testCase) => {
    if (seen.has(testCase.query)) return false;
    seen.add(testCase.query);
    return true;
  });
  return { cases };
}
import { splitEvolveHoldout } from './holdout';

/** Which slice of the fixture a baseline measures. */
export type BaselineSplit = 'all' | 'tune' | 'frozen';

export interface BaselineRunOptions {
  readonly corpus: CorpusKind;
  readonly outPath: string;
  readonly paramsPath?: string;
  readonly latencyRepeats?: number;
  readonly seed?: number;
  readonly evolveRatio?: number;
  /** Case slice to measure; defaults to the whole fixture. */
  readonly split?: BaselineSplit;
  readonly budgetTruncated?: boolean;
  readonly tuningBudgetMs?: number;
  readonly winnerTrialId?: string;
  readonly optimizerScore?: number;
  readonly note?: string;
}

/**
 * A typo in `--split` must not silently fall back to the whole fixture: the
 * resulting artifact would claim a governance slice it never measured.
 */
function assertSplit(value: string): BaselineSplit {
  if (value === 'all' || value === 'tune' || value === 'frozen') return value;
  throw new Error(`--split must be all|tune|frozen, got "${value}"`);
}

export async function buildBaseline(options: BaselineRunOptions): Promise<void> {
  let paramOverrides: Record<string, number> = {};
  if (options.paramsPath) {
    const raw = await readFile(options.paramsPath, 'utf8');
    paramOverrides = JSON.parse(raw) as Record<string, number>;
    for (const [key, value] of Object.entries(paramOverrides)) process.env[key] = String(value);
  }
  const { runSearchEvaluation, toBaselineArtifact } = await import('./evaluation');
  const fixture = buildSearchQualityFixture();
  const seed = options.seed ?? 42;
  const evolveRatio = options.evolveRatio ?? 0.7;
  const frozenSplit = splitTuneFrozen(fixture.cases);
  // `realtime` is recorded usage, not the curated fixture: it has no tune/frozen
  // boundary (the tuner never wrote it), so `--split` does not apply.
  const cases =
    options.corpus === 'realtime'
      ? (await loadRealtimeCases()).cases
      : options.split === 'tune'
        ? frozenSplit.tune
        : options.split === 'frozen'
          ? frozenSplit.frozen
          : fixture.cases;
  if (cases.length === 0) throw new Error(`baseline split ${options.split} is empty`);
  const split = splitEvolveHoldout(options.corpus === 'realtime' ? cases : fixture.cases, {
    evolveRatio,
    seed,
  });
  const provenance: BaselineProvenance = {
    gitSha: readGitSha(),
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    cpu: cpus()[0]?.model ?? 'unknown',
    seed,
    evolveRatio,
    split: {
      evolve: split.evolve.length,
      holdout: split.holdout.length,
      singleTagCases: split.singleTagCases.length,
    },
    datasetHash: hashCases(cases),
    frozenSplit: { ...describeFrozenSplit(frozenSplit), measured: options.split ?? 'all' },
    budgetTruncated: options.budgetTruncated ?? false,
    tuningBudgetMs: options.tuningBudgetMs ?? 0,
    winnerTrialId: options.winnerTrialId,
    optimizerScore: options.optimizerScore,
    note: options.note,
  };
  const report = await runSearchEvaluation({
    corpus: options.corpus,
    cases,
    paramOverrides,
    latencyRepeats: options.latencyRepeats ?? 3,
    include: { perCase: true, ledger: true, significance: false },
  });
  if (report.status === 'blocked') {
    throw new Error(`baseline blocked: ${report.blockers.join(', ')}`);
  }
  const artifact = toBaselineArtifact(report, cases, provenance);
  await mkdir(dirname(options.outPath), { recursive: true });
  await writeFile(options.outPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  console.log(
    JSON.stringify(
      {
        status: report.status,
        corpus: report.corpus,
        aggregate: report.aggregate,
        latency: report.latency,
        paramsHash: report.config.paramsHash,
        rankedHash: report.determinism.rankedHash,
        provenance,
        out: options.outPath,
      },
      null,
      2,
    ),
  );
}

function readGitSha(): string | null {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    }).trim();
    // A baseline from a dirty tree is not reproducible from the named commit;
    // surface that in the artifact instead of claiming an exact revision.
    const dirty =
      execFileSync('git', ['status', '--porcelain'], {
        cwd: process.cwd(),
        encoding: 'utf8',
      }).trim().length > 0;
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return null;
  }
}

function hashCases(cases: readonly SearchEvalCase[]): string {
  const text = cases
    .map(
      (testCase) =>
        `${testCase.id}\u001f${testCase.query}\u001f${testCase.topK}\u001f${testCase.expectations
          .map((expectation) => `${expectation.tool}:${expectation.gain}`)
          .join(',')}`,
    )
    .join('\u001e');
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

const invokedDirectly =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const args = process.argv.slice(2);
  const get = (name: string, fallback: string): string => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? (args[index + 1] ?? fallback) : fallback;
  };
  await buildBaseline({
    corpus: get('corpus', 'fixture') as CorpusKind,
    outPath: get('out', 'artifacts/search-tuning/baseline.json'),
    paramsPath: get('params', '') || undefined,
    latencyRepeats: Number(get('repeats', '3')),
    seed: Number(get('seed', '42')),
    evolveRatio: Number(get('evolve-ratio', '0.7')),
    split: assertSplit(get('split', 'all')),
    budgetTruncated: get('truncated', 'false') === 'true',
    tuningBudgetMs: Number(get('tuning-ms', '0')),
    winnerTrialId: get('winner', '') || undefined,
    optimizerScore: get('optimizer-score', '') ? Number(get('optimizer-score', '0')) : undefined,
    note: get('note', '') || undefined,
  });
}
