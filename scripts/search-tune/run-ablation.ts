/**
 * D2 mechanism ablation runner.
 *
 * One clean child process per mechanism x corpus. Env-based neutralisation is
 * applied at process start so the constants module loads the ablated values;
 * SearchConfig-based neutralisation goes through the single evaluation seam.
 *
 * A mechanism is only "measured" when its neutraliser actually took effect, and a
 * zero contribution is only "inert" when every case tied. Status is derived from
 * the paired verdict, not from the sign of the point estimate.
 *
 * Usage:
 *   run-ablation.ts [--mechanism <id>] [--corpus fixture|registry|all]
 *   run-ablation.ts --summary          # rewrite summary.{md,json} from records.json
 *   run-ablation.ts --help
 */

import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { SEARCH_MECHANISMS, activeStateForCases, getMechanism } from './ablation';
import type { MechanismDescriptor } from './ablation';
import { buildSearchQualityFixture } from '../../tests/server/search/fixtures/search-quality.fixture';
import { buildMechanismProbeFixture } from '../../tests/server/search/fixtures/mechanism-probes.fixture';
import type { SearchEvalCase } from '../../tests/server/search/fixtures/search-quality.fixture';

/**
 * Cases for one corpus. The probes corpus is a separate case list by design:
 * its cases are authored around a mechanism, so folding them into the quality
 * fixture would corrupt every other row.
 */
function casesForCorpus(corpus: CorpusKind): readonly SearchEvalCase[] {
  return corpus === 'probes'
    ? buildMechanismProbeFixture().cases
    : buildSearchQualityFixture().cases;
}
import type { BaselineArtifact, CorpusKind, EvaluationReport } from './evaluation';

const SELF = fileURLToPath(import.meta.url);
const ROOT = process.cwd();
const OUT_ROOT = join(ROOT, 'docs/research/tool-search-2025-26/ablation');
const CORPORA: readonly CorpusKind[] = ['fixture', 'registry', 'probes'];

interface AblationRecord {
  readonly mechanism: string;
  readonly group: string;
  readonly corpus: CorpusKind;
  readonly status: 'measured' | 'failed';
  readonly reason?: string;
  readonly baselineObjective?: number;
  readonly ablatedObjective?: number;
  readonly contribution?: number;
  readonly contributionLower?: number;
  readonly contributionUpper?: number;
  readonly verdict?: string;
  readonly wins?: number;
  readonly losses?: number;
  readonly ties?: number;
  readonly pValue?: number;
  readonly blockers?: readonly string[];
}

/**
 * Reference mode (`--reference`): measure the un-neutralised run and write it as
 * a baseline artifact.
 *
 * This has to be a separate process. Half the mechanisms neutralise through the
 * constants module, which is read once at import; a reference measured in the
 * same process as the ablation would silently inherit the neutralised values and
 * report a contribution of exactly zero.
 *
 * Only `requiresActiveSession` state is applied — the state is part of the
 * experiment, the neutraliser is not.
 */
async function runReference(
  mechanismId: string,
  corpus: CorpusKind,
  outPath: string,
): Promise<void> {
  const mechanism = getMechanism(mechanismId);
  if (!mechanism) throw new Error(`unknown mechanism: ${mechanismId}`);
  const { runSearchEvaluation, toBaselineArtifact } = await import('./evaluation');
  const cases = casesForCorpus(corpus);
  const reference = await runSearchEvaluation({
    corpus,
    cases,
    activeToolNamesByCase: mechanism.requiresActiveSession ? activeStateForCases(cases) : undefined,
    searchConfigOverrides: mechanism.referenceSearchConfig,
    latencyRepeats: 1,
    include: { perCase: true, significance: false, ledger: false },
  });
  const artifact = toBaselineArtifact(reference, cases, {
    gitSha: null,
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    cpu: 'ablation reference process',
    seed: 0,
    evolveRatio: 0,
    split: { evolve: cases.length, holdout: 0, singleTagCases: 0 },
    datasetHash: `${mechanism.id}:${corpus}:reference`,
    budgetTruncated: false,
    tuningBudgetMs: 0,
    note: mechanism.requiresActiveSession
      ? 'un-neutralised reference with the same active session state'
      : 'un-neutralised reference (pristine env)',
  });
  await writeFile(outPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
}

async function runChild(
  mechanismId: string,
  corpus: CorpusKind,
  outPath: string,
  referencePath: string,
): Promise<void> {
  const mechanism = getMechanism(mechanismId);
  if (!mechanism) throw new Error(`unknown mechanism: ${mechanismId}`);
  const { runSearchEvaluation } = await import('./evaluation');
  const cases = casesForCorpus(corpus);
  const activeToolNamesByCase = mechanism.requiresActiveSession
    ? activeStateForCases(cases)
    : undefined;
  const baseline = JSON.parse(await readFile(referencePath, 'utf8')) as BaselineArtifact;

  const report = await runSearchEvaluation({
    corpus,
    cases,
    activeToolNamesByCase,
    compareTo: baseline,
    searchConfigOverrides: { ...mechanism.referenceSearchConfig, ...mechanism.searchConfig },
    mechanismOverrides: [mechanism.id],
    latencyRepeats: 1,
    include: { perCase: false, significance: true, ledger: false },
  });
  await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const delta = report.delta;
  console.log(
    JSON.stringify({
      mechanism: mechanism.id,
      corpus,
      status: report.status,
      baselineObjective: baseline.aggregate.objectiveScore,
      ablatedObjective: report.aggregate.objectiveScore,
      deltaPoint: delta?.point,
      deltaLower: delta?.interval.lower,
      deltaUpper: delta?.interval.upper,
      wins: delta?.winLossTie.wins,
      losses: delta?.winLossTie.losses,
      ties: delta?.winLossTie.ties,
      pValue: delta?.signTest.pValue,
      verdict: delta?.verdict,
      blockers: report.blockers,
    }),
  );
}

function spawnChild(args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', SELF, ...args], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('close', (exitCode) => {
      if (exitCode !== 0) {
        console.error(`ablation child failed (${args.join(' ')}): ${stderr.slice(-500)}`);
      }
      resolve(exitCode ?? 1);
    });
  });
}

async function runOne(mechanism: MechanismDescriptor, corpus: CorpusKind): Promise<AblationRecord> {
  const dir = join(OUT_ROOT, corpus);
  await mkdir(dir, { recursive: true });
  const outPath = join(dir, `${mechanism.id}.json`);
  const referencePath = join(dir, `${mechanism.id}.reference.json`);

  // Reference first, in a pristine environment: env-based neutralisers are read
  // when the constants module loads, so the un-neutralised run cannot share this
  // process (or its env) with the ablated one.
  const referenceCode = await spawnChild(
    ['--child', '--mechanism', mechanism.id, '--corpus', corpus, '--reference-out', referencePath],
    { ...process.env },
  );
  if (referenceCode !== 0) {
    return {
      mechanism: mechanism.id,
      group: mechanism.group,
      corpus,
      status: 'failed',
      reason: 'reference process failed',
    };
  }

  const code = await spawnChild(
    [
      '--child',
      '--mechanism',
      mechanism.id,
      '--corpus',
      corpus,
      '--out',
      outPath,
      '--reference',
      referencePath,
    ],
    { ...process.env, ...mechanism.env },
  );
  if (code !== 0) {
    return {
      mechanism: mechanism.id,
      group: mechanism.group,
      corpus,
      status: 'failed',
      reason: 'child process failed',
    };
  }
  const report = JSON.parse(await readFile(outPath, 'utf8')) as EvaluationReport;
  const delta = report.delta;
  if (!delta) {
    return {
      mechanism: mechanism.id,
      group: mechanism.group,
      corpus,
      status: 'failed',
      reason: 'no delta in report',
      blockers: report.blockers,
    };
  }
  return {
    mechanism: mechanism.id,
    group: mechanism.group,
    corpus,
    status: 'measured',
    baselineObjective: report.aggregate.objectiveScore - delta.point,
    ablatedObjective: report.aggregate.objectiveScore,
    contribution: -delta.point,
    contributionLower: -delta.interval.upper,
    contributionUpper: -delta.interval.lower,
    verdict: delta.verdict,
    wins: delta.winLossTie.wins,
    losses: delta.winLossTie.losses,
    ties: delta.winLossTie.ties,
    pValue: delta.signTest.pValue,
    blockers: report.blockers,
  };
}

async function runAll(corpora: readonly CorpusKind[], onlyMechanism?: string): Promise<void> {
  const selected = onlyMechanism
    ? SEARCH_MECHANISMS.filter((mechanism) => mechanism.id === onlyMechanism)
    : SEARCH_MECHANISMS;
  if (selected.length === 0) throw new Error(`unknown --mechanism "${onlyMechanism}"`);
  const records: AblationRecord[] =
    onlyMechanism === undefined ? [] : ((await readRecords()) ?? []);
  if (onlyMechanism !== undefined) {
    // Drop the rows being re-measured, keep every other measurement.
    const kept = records.filter(
      (record) => record.mechanism !== onlyMechanism || !corpora.includes(record.corpus),
    );
    records.length = 0;
    records.push(...kept);
  }
  for (const mechanism of selected) {
    for (const corpus of corpora) {
      process.stdout.write(`ablate ${mechanism.id} / ${corpus} ... `);
      const record = await runOne(mechanism, corpus);
      console.log(record.status);
      records.push(record);
      await writeFile(
        join(OUT_ROOT, 'records.json'),
        `${JSON.stringify(records, null, 2)}\n`,
        'utf8',
      );
    }
  }
  await writeSummary(records);
}

async function readRecords(): Promise<AblationRecord[] | undefined> {
  try {
    return JSON.parse(await readFile(join(OUT_ROOT, 'records.json'), 'utf8')) as AblationRecord[];
  } catch {
    return undefined;
  }
}

/**
 * Per-corpus status for one mechanism.
 *
 * The verdict already carries significance, so the sign of the point estimate
 * must not decide on its own: a mechanism scoring 0.0000 with every case tied is a
 * coverage gap, not a deletion case, and a +0.0024 with a tight interval is a
 * real (if tiny) benefit rather than noise.
 */
function summaryStatus(records: readonly (AblationRecord | undefined)[]): string {
  if (records.some((record) => record?.status !== 'measured')) {
    return records.map((record) => record?.status ?? 'missing').join('/');
  }
  const rows = records as readonly AblationRecord[];
  if (rows.every((row) => (row.wins ?? 0) + (row.losses ?? 0) === 0)) return 'inert';
  const verdicts = new Set(rows.map((row) => row.verdict));
  if (verdicts.has('adopt') && verdicts.has('reject')) return 'mixed';
  if (verdicts.has('adopt')) return 'delete-candidate';
  if (verdicts.has('reject')) return 'keep';
  return 'unproven';
}

async function writeSummary(records: readonly AblationRecord[]): Promise<void> {
  const byMechanism = new Map<string, AblationRecord[]>();
  for (const record of records) {
    const list = byMechanism.get(record.mechanism) ?? [];
    list.push(record);
    byMechanism.set(record.mechanism, list);
  }
  const lines: string[] = [];
  lines.push('# D2 mechanism ablation');
  lines.push('');
  lines.push(`Corpora: ${[...new Set(records.map((record) => record.corpus))].join(', ')}`);
  lines.push('');
  lines.push(
    'Contribution = reference objective - ablated objective, paired per case. Status comes from the ' +
      'paired verdict (10k-resample bootstrap CI over case deltas), never from the sign of the point ' +
      'estimate alone: a positive number whose interval straddles zero is unproven, not evidence.',
  );
  lines.push('');
  lines.push(
    'Status meanings: **keep** = ablating it significantly hurts at least one corpus, no corpus ' +
      'significantly improves; **delete-candidate** = ablating it significantly improves; **mixed** = ' +
      'one corpus each way, needs a tie-breaker; **unproven** = interval straddles zero; **inert** = ' +
      'every case tied, i.e. the corpus or configuration never exercises the mechanism, which is not ' +
      'evidence against it.',
  );
  lines.push('');
  const corpora = CORPORA.filter((corpus) => records.some((record) => record.corpus === corpus));
  lines.push(
    `| Mechanism | Group | ${corpora.map((corpus) => `${corpus} contribution`).join(' | ')} | Status |`,
  );
  lines.push(`|---|---|${corpora.map(() => '---:').join('|')}|---|`);
  const rows: {
    id: string;
    group: string;
    byCorpus: readonly (number | undefined)[];
    status: string;
  }[] = [];
  for (const [id, list] of byMechanism) {
    const byCorpus = corpora.map(
      (corpus) => list.find((record) => record.corpus === corpus)?.contribution,
    );
    rows.push({
      id,
      group: list[0]?.group ?? '',
      byCorpus,
      status: summaryStatus(
        corpora.map((corpus) => list.find((record) => record.corpus === corpus)),
      ),
    });
  }
  const sortedRows = rows.toSorted((a, b) => (a.byCorpus[0] ?? 99) - (b.byCorpus[0] ?? 99));
  for (const row of sortedRows) {
    const cells = row.byCorpus.map((value) => (value === undefined ? '—' : value.toFixed(4)));
    lines.push(`| ${row.id} | ${row.group} | ${cells.join(' | ')} | ${row.status} |`);
  }
  lines.push('');
  const deleteCandidates = rows
    .filter((row) => row.status === 'delete-candidate')
    .map((row) => row.id);
  lines.push(
    `Delete candidates: ${deleteCandidates.length > 0 ? deleteCandidates.join(', ') : 'none'}.`,
  );
  const inert = rows.filter((row) => row.status === 'inert').map((row) => row.id);
  lines.push(
    `Inert (measured 0, every case tied): ${inert.length > 0 ? inert.join(', ') : 'none'}. Every case tied means the run never exercised the mechanism, so this is a coverage fact, not a verdict.`,
  );
  if (inert.length > 0) {
    lines.push('');
    lines.push('| Inert mechanism | Why it could not fire here |');
    lines.push('|---|---|');
    for (const id of inert) {
      const hint = getMechanism(id)?.inertHint ?? 'no hint recorded';
      lines.push(`| ${id} | ${hint.replaceAll('|', '/')} |`);
    }
  }
  const unmeasured = rows
    .filter(
      (row) =>
        row.status !== 'keep' &&
        row.status !== 'delete-candidate' &&
        row.status !== 'inert' &&
        row.status !== 'mixed' &&
        row.status !== 'unproven',
    )
    .map((row) => row.id);
  lines.push('');
  lines.push(
    unmeasured.length > 0
      ? `Not measured: ${unmeasured.join(', ')} — reported as unknown, never as zero.`
      : `All ${byMechanism.size} mechanisms measured; none reported as unknown.`,
  );
  await writeFile(join(OUT_ROOT, 'summary.md'), `${lines.join('\n')}\n`, 'utf8');
  await writeFile(join(OUT_ROOT, 'summary.json'), `${JSON.stringify(rows, null, 2)}\n`, 'utf8');
}

const invokedDirectly =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const args = process.argv.slice(2);
  const get = (name: string, fallback = ''): string => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? (args[index + 1] ?? fallback) : fallback;
  };
  if (args.includes('--child')) {
    const mechanismId = get('mechanism');
    const corpus = get('corpus') as CorpusKind;
    if (!mechanismId || !corpus) throw new Error('child requires --mechanism --corpus');
    const referenceOut = get('reference-out');
    if (referenceOut) {
      await runReference(mechanismId, corpus, referenceOut);
    } else {
      const outPath = get('out');
      const referencePath = get('reference');
      if (!outPath || !referencePath)
        throw new Error('ablation child requires --out and --reference');
      await runChild(mechanismId, corpus, outPath, referencePath);
    }
  } else if (args.includes('--help')) {
    console.log(
      [
        'run-ablation.ts [--mechanism <id>] [--corpus fixture|registry|all]',
        'run-ablation.ts --summary   rewrite summary.{md,json} from records.json',
        '',
        'Each (mechanism, corpus) spawns a pristine reference process, then an ablated child.',
      ].join('\n'),
    );
  } else if (args.includes('--summary')) {
    // The table is derived data: rewriting it must not require 36 evaluations.
    const records = await readRecords();
    if (!records) throw new Error('no records.json; run the ablation first');
    await writeSummary(records);
  } else {
    const corpusArg = get('corpus', 'all');
    if (corpusArg !== 'all' && !CORPORA.includes(corpusArg as CorpusKind)) {
      throw new Error(
        `unknown --corpus "${corpusArg}"; expected fixture, registry, probes, or all`,
      );
    }
    await runAll(
      corpusArg === 'all' ? CORPORA : [corpusArg as CorpusKind],
      get('mechanism') || undefined,
    );
  }
}
