/**
 * CLI: score recorded usage (the realtime corpus) under the relaxed policy in
 * `realtime-metrics.ts`.
 *
 *   tsx scripts/search-tune/run-realtime-baseline.ts
 *   tsx scripts/search-tune/run-realtime-baseline.ts --out artifacts/search-tuning/realtime.json
 *
 * Exit codes: 0 scored at least one case, 1 no recorded queries (reported, not
 * written as if measured), 2 the snapshot could not be read.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { initRegistry, getAllManifests } from '../../src/server/registry/index';
import { loadRealtimeDataset } from './datasets/realtime';
import { runSearchEvaluation } from './evaluation';
import { isMultiIntentQuery, summarizeRealtime } from './realtime-metrics';
import type { RealtimeCaseInput } from './realtime-metrics';

interface CliOptions {
  readonly out: string | null;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const index = argv.indexOf('--out');
  return { out: index >= 0 ? resolve(argv[index + 1] ?? '') : null };
}

/** 1-based rank of the recorded tool, or null when it is outside the top-k. */
function rankOf(ranked: readonly { readonly name: string }[], gold: string): number | null {
  const index = ranked.findIndex((tool) => tool.name === gold);
  return index < 0 ? null : index + 1;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  let dataset;
  try {
    dataset = await loadRealtimeDataset();
  } catch (error) {
    process.stderr.write(`[realtime] cannot read the snapshot: ${String(error)}\n`);
    return 2;
  }
  // The tracker writes one record per click: the same phrasing would otherwise
  // be weighted by how often it was typed.
  const seen = new Set<string>();
  const cases = dataset.cases.filter((testCase) => {
    if (seen.has(testCase.query)) return false;
    seen.add(testCase.query);
    return true;
  });
  if (cases.length === 0) {
    process.stderr.write('[realtime] no recorded queries in the window\n');
    return 1;
  }

  await initRegistry();
  const domainOf = new Map<string, string>();
  for (const manifest of getAllManifests()) {
    for (const registration of manifest.registrations) {
      domainOf.set(registration.tool.name, manifest.domain);
    }
  }

  const report = await runSearchEvaluation({
    corpus: 'realtime',
    cases,
    latencyRepeats: 1,
    include: { perCase: true, significance: false, ledger: false },
  });
  const rankedByCaseId = new Map(
    (report.perCase ?? []).map((row) => [row.id, row.ranked.map((tool) => ({ name: tool.name }))]),
  );
  const inputs: RealtimeCaseInput[] = cases.map((testCase) => ({
    id: testCase.id,
    query: testCase.query,
    gold: testCase.expectations[0]!.tool,
  }));
  const summary = summarizeRealtime(inputs, rankedByCaseId, (name) => domainOf.get(name));

  const lines = [
    `cases ${summary.cases} · multi-intent ${summary.multiIntent}`,
    `family (same domain, top-3)  hit@1 ${pct(summary.family.hitAt1)}  hit@3 ${pct(summary.family.hitAt3)}  MRR@3 ${summary.family.mrrAt3.toFixed(4)}`,
    `strict (exact tool, top-3)   hit@1 ${pct(summary.strict.hitAt1)}  hit@3 ${pct(summary.strict.hitAt3)}  MRR@3 ${summary.strict.mrrAt3.toFixed(4)}`,
    `strict, single-intent only   hit@1 ${pct(summary.strictSingleIntent.hitAt1)}  hit@3 ${pct(summary.strictSingleIntent.hitAt3)}  MRR@3 ${summary.strictSingleIntent.mrrAt3.toFixed(4)}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);

  const misses = inputs
    .map((input) => {
      const ranked = rankedByCaseId.get(input.id) ?? [];
      const rank = rankOf(ranked, input.gold) ?? 0;
      return { input, rank, top1: ranked[0]?.name ?? '', domain: domainOf.get(input.gold) ?? '?' };
    })
    .filter((row) => row.rank !== 1)
    .toSorted((a, b) => (a.rank || 99) - (b.rank || 99));
  const sameDomain = misses.filter(
    (row) => domainOf.get(row.top1) === row.domain && row.domain !== '?',
  ).length;
  process.stdout.write(`misses ${misses.length} (same-domain ${sameDomain})\n`);

  if (options.out) {
    const artifact = {
      generatedAt: new Date().toISOString(),
      policy: {
        family: 'same domain as the recorded tool, rank <= 3',
        strict: 'the exact recorded tool',
        multiIntent: '>= 6 words and >= 2 action verbs',
      },
      summary,
      cases: inputs.map((input) => ({
        query: input.query,
        gold: input.gold,
        domain: domainOf.get(input.gold) ?? null,
        multiIntent: isMultiIntentQuery(input.query),
        rank: rankOf(rankedByCaseId.get(input.id) ?? [], input.gold),
        top3: (rankedByCaseId.get(input.id) ?? []).slice(0, 3).map((tool) => tool.name),
      })),
    };
    await mkdir(dirname(options.out), { recursive: true });
    await writeFile(options.out, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
    process.stdout.write(`[realtime] wrote ${options.out}\n`);
  }
  return 0;
}

process.exitCode = await main();
