/**
 * Judgment audit for the search-quality cases — the part of §8.2 that does not
 * need a human.
 *
 * WHY
 * ---
 * The 109 cases were written against the 162-tool fixture. Scoring the same
 * cases against the 743-tool registry mixes three unrelated things into one
 * number: (1) cases whose expected tool does not exist in the registry at all,
 * (2) cases that the engine answers with a *sibling* of the expected tool (a
 * user would accept `jadx_decompile_apk` for `jadx_decompile`), and (3) cases
 * where the ranking is genuinely wrong. Only (3) is a retrieval defect, so the
 * first two make any improvement look smaller than it is.
 *
 * What this script decides without a human:
 *   - unsatisfiable — an expectation naming a tool absent from the corpus;
 *   - sibling-at-1 — the tool ranked first shares a distinctive name token with
 *     the expected one (the catalog's own family axis), so the case is a graded
 *     near-miss, not a miss;
 *   - cross-family — the top answer shares no name token with any expectation;
 *     these are the rows a human must adjudicate.
 *
 * It also prints every zero-recall case with the engine's own lexical top-1, so
 * a miss that the pipeline introduced (boost / tier / rerank) is separable from
 * one the vocabulary never had.
 *
 * Usage:
 *   tsx scripts/search-tune/judgment-audit.ts [--corpus registry|fixture] [--out file]
 */

import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { buildSearchQualityFixture } from '../../tests/server/search/fixtures/search-quality.fixture';
import { runSearchEvaluation } from './evaluation';
import type { CorpusKind } from './evaluation';

/** Name tokens too common to establish a family. */
const GENERIC_NAME_TOKENS: Readonly<Record<string, true>> = {
  get: true,
  set: true,
  list: true,
  run: true,
  start: true,
  stop: true,
  add: true,
  remove: true,
  tool: true,
  page: true,
  data: true,
  name: true,
};

export interface JudgmentRow {
  id: string;
  query: string;
  expected: string[];
  top1: string;
  /** 1-based rank of the first expected tool; 0 when absent from the top-K. */
  rank: number;
  verdict: 'hit' | 'sibling' | 'cross-family';
  /** Attempts whose gain fell below the relevance threshold used for scoring. */
  weak: string[];
}

export interface JudgmentAudit {
  corpus: CorpusKind;
  toolCount: number;
  caseCount: number;
  expectations: number;
  /** Expectations naming a tool the corpus does not contain. */
  unsatisfiable: string[];
  misses: JudgmentRow[];
  counts: { hit: number; sibling: number; crossFamily: number; zeroRecall: number };
  /** Metrics under the shipped judgments, and under family-extended ones. */
  aggregate: {
    original: { mrr: number; pAt1: number; pAt3: number };
    familyExtended: { mrr: number; pAt1: number; pAt3: number };
    meanFamilySize: number;
  };
  zeroRecall: Array<{ id: string; query: string; top3: string[] }>;
}

/** A name token used by at most this share of the catalog still identifies a family. */
const DISTINCTIVE_TOKEN_SHARE = 0.02;

/**
 * Document frequency of each name token across the catalog.
 *
 * WHY: "shares any name token" is too coarse to be a judgment — `network_*`
 * would make 38 tools relevant to every network query. A token only establishes
 * a family when it is rare enough to be identifying, which this table measures
 * from the catalog itself instead of a hand-written stop list.
 */
function buildTokenFrequency(names: Iterable<string>): ReadonlyMap<string, number> {
  const frequency = new Map<string, number>();
  for (const name of names) {
    for (const token of new Set(nameTokens(name))) {
      frequency.set(token, (frequency.get(token) ?? 0) + 1);
    }
  }
  return frequency;
}

function nameTokens(name: string): string[] {
  return name
    .split('_')
    .filter((token) => token.length >= 2 && !Object.hasOwn(GENERIC_NAME_TOKENS, token));
}

/** One token equals the other, or abbreviates it (`ws` / `websocket`). */
function tokensMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.length >= 2 && longer.startsWith(shorter);
}

/**
 * Sibling: shares a distinctive name token with the other tool.
 *
 * Domain is deliberately not part of the test. `page_script_run` and
 * `page_inject_script` sit in different domains but name the same surface, and
 * `ws_send_frame`/`websocket_send_frame` share only an abbreviation — both are
 * near-misses a user would accept, and both would otherwise be counted as
 * retrieval defects.
 */
function isSibling(
  a: string,
  b: string,
  tokenFrequency: ReadonlyMap<string, number>,
  domainOf: ReadonlyMap<string, string>,
): boolean {
  if (a === b) return true;
  const limit = Math.max(2, Math.floor(tokenFrequency.size * DISTINCTIVE_TOKEN_SHARE));
  const left = nameTokens(a);
  const right = nameTokens(b);
  const shared = left.some((token) => right.some((other) => tokensMatch(token, other)));
  if (!shared) return false;
  // A rare token identifies the family on its own (`jadx`, `syscall`). A common
  // one (`network`, `page`, `wasm`) only counts inside the same domain, where the
  // catalog itself has grouped the surfaces: `network_monitor` is a sibling of
  // `network_enable`, `network_tls_fingerprint` is not a sibling of
  // `tls_probe_endpoint`.
  const distinctive = left.some(
    (token) =>
      (tokenFrequency.get(token) ?? 0) <= limit && right.some((other) => tokensMatch(token, other)),
  );
  return distinctive || domainOf.get(a) === domainOf.get(b);
}

/**
 * Every tool name the corpus can rank. Read from the corpus itself, not from the
 * returned results: a tool that never reaches a top-K list is still available,
 * and treating it as absent would report false unsatisfiable judgments.
 */
async function loadCorpusToolNames(corpus: CorpusKind): Promise<ReadonlySet<string>> {
  if (corpus === 'fixture') {
    return new Set(buildSearchQualityFixture().tools.map((tool) => tool.name));
  }
  const { getAllManifests, initRegistry } = await import('../../src/server/registry/index');
  await initRegistry();
  const names = new Set<string>();
  for (const manifest of getAllManifests()) {
    for (const registration of manifest.registrations) names.add(registration.tool.name);
  }
  return names;
}

async function loadCorpusToolDomains(corpus: CorpusKind): Promise<ReadonlyMap<string, string>> {
  const domains = new Map<string, string>();
  if (corpus === 'fixture') {
    for (const [name, domain] of buildSearchQualityFixture().domainByToolName)
      domains.set(name, domain);
    return domains;
  }
  const { getAllManifests, initRegistry } = await import('../../src/server/registry/index');
  await initRegistry();
  for (const manifest of getAllManifests()) {
    for (const registration of manifest.registrations)
      domains.set(registration.tool.name, manifest.domain);
  }
  return domains;
}

function fraction(hits: number, total: number): number {
  return total === 0 ? 0 : hits / total;
}

export async function runJudgmentAudit(corpus: CorpusKind = 'registry'): Promise<JudgmentAudit> {
  const report = await runSearchEvaluation({
    corpus,
    latencyRepeats: 1,
    include: { ledger: false, perCase: true, significance: false },
  });
  const fixture = buildSearchQualityFixture();
  const cases = new Map(fixture.cases.map((testCase) => [testCase.id, testCase]));
  const corpusNames = await loadCorpusToolNames(corpus);
  const tokenFrequency = buildTokenFrequency(corpusNames);
  const domainOf = await loadCorpusToolDomains(corpus);

  const unsatisfiable: string[] = [];
  let expectations = 0;
  for (const testCase of fixture.cases) {
    for (const expectation of testCase.expectations) {
      expectations++;
      if (!corpusNames.has(expectation.tool)) {
        unsatisfiable.push(`${testCase.id}: ${expectation.tool} (gain ${expectation.gain})`);
      }
    }
  }

  const misses: JudgmentRow[] = [];
  const zeroRecall: JudgmentAudit['zeroRecall'] = [];
  const familySizes: number[] = [];
  const scores = { original: { mrr: 0, p1: 0, p3: 0 }, extended: { mrr: 0, p1: 0, p3: 0 } };
  let scored = 0;

  for (const record of report.perCase ?? []) {
    const testCase = cases.get(record.id);
    if (!testCase) continue;
    const ranked = record.ranked.map((r) => r.name);
    const strong = testCase.expectations.filter((e) => e.gain >= 2).map((e) => e.tool);
    const weak = testCase.expectations.filter((e) => e.gain < 2).map((e) => e.tool);
    const family = new Set(strong);
    for (const name of corpusNames) {
      if (strong.some((expected) => isSibling(expected, name, tokenFrequency, domainOf)))
        family.add(name);
    }
    familySizes.push(family.size);

    const rank = ranked.findIndex((name) => strong.includes(name)) + 1;
    const top1 = ranked[0] ?? '';

    const measure = (relevant: ReadonlySet<string>): { mrr: number; p1: number; p3: number } => {
      const position = ranked.findIndex((name) => relevant.has(name)) + 1;
      return {
        mrr: position > 0 ? 1 / position : 0,
        p1: position === 1 ? 1 : 0,
        p3: position > 0 && position <= 3 ? 1 : 0,
      };
    };
    const original = measure(new Set(strong));
    const extended = measure(family);
    scores.original.mrr += original.mrr;
    scores.original.p1 += original.p1;
    scores.original.p3 += original.p3;
    scores.extended.mrr += extended.mrr;
    scores.extended.p1 += extended.p1;
    scores.extended.p3 += extended.p3;
    scored++;

    if (rank === 0)
      zeroRecall.push({ id: record.id, query: testCase.query, top3: ranked.slice(0, 3) });
    if (rank === 1) continue;
    const verdict: JudgmentRow['verdict'] = strong.some((expected) =>
      isSibling(expected, top1, tokenFrequency, domainOf),
    )
      ? 'sibling'
      : 'cross-family';
    misses.push({
      id: record.id,
      query: testCase.query,
      expected: strong,
      top1,
      rank,
      verdict,
      weak,
    });
  }

  const counts = {
    hit: scored - misses.length,
    sibling: misses.filter((row) => row.verdict === 'sibling').length,
    crossFamily: misses.filter((row) => row.verdict === 'cross-family').length,
    zeroRecall: zeroRecall.length,
  };

  return {
    corpus,
    toolCount: report.corpus.toolCount,
    caseCount: report.corpus.caseCount,
    expectations,
    unsatisfiable,
    misses,
    counts,
    aggregate: {
      original: {
        mrr: fraction(scores.original.mrr, scored),
        pAt1: fraction(scores.original.p1, scored),
        pAt3: fraction(scores.original.p3, scored),
      },
      familyExtended: {
        mrr: fraction(scores.extended.mrr, scored),
        pAt1: fraction(scores.extended.p1, scored),
        pAt3: fraction(scores.extended.p3, scored),
      },
      meanFamilySize:
        familySizes.length === 0 ? 0 : familySizes.reduce((a, b) => a + b, 0) / familySizes.length,
    },
    zeroRecall,
  };
}

export function formatJudgmentAudit(audit: JudgmentAudit): string {
  const lines: string[] = [];
  const { counts, aggregate } = audit;
  lines.push(
    `corpus=${audit.corpus} tools=${audit.toolCount} cases=${audit.caseCount} expectations=${audit.expectations}`,
  );
  lines.push(`  unsatisfiable expectations: ${audit.unsatisfiable.length}`);
  for (const row of audit.unsatisfiable) lines.push(`    ${row}`);
  lines.push(
    `  hit=${counts.hit} siblingAt1=${counts.sibling} crossFamilyAt1=${counts.crossFamily} zeroRecall=${counts.zeroRecall}`,
  );
  lines.push(
    `  shipped judgments : MRR ${aggregate.original.mrr.toFixed(4)}  P@1 ${aggregate.original.pAt1.toFixed(4)}  P@3 ${aggregate.original.pAt3.toFixed(4)}`,
  );
  lines.push(
    `  family-extended   : MRR ${aggregate.familyExtended.mrr.toFixed(4)}  P@1 ${aggregate.familyExtended.pAt1.toFixed(4)}  P@3 ${aggregate.familyExtended.pAt3.toFixed(4)}  (mean family ${aggregate.meanFamilySize.toFixed(1)} tools)`,
  );
  lines.push('  misses:');
  for (const row of audit.misses) {
    lines.push(
      `    ${row.verdict.padEnd(12)} rank=${String(row.rank).padStart(2)} ${row.id.padEnd(26)} q="${row.query}" want=${row.expected.join('|')} got=${row.top1}`,
    );
  }
  lines.push('  zero recall (absent from the returned top-K):');
  for (const row of audit.zeroRecall) {
    lines.push(`    ${row.id.padEnd(24)} q="${row.query}" top3=${row.top3.join(', ')}`);
  }
  return lines.join('\n');
}

const invokedDirectly =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const args = process.argv.slice(2);
  const readArg = (flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const corpus = (readArg('--corpus') ?? 'registry') as CorpusKind;
  const out = readArg('--out');
  const audit = await runJudgmentAudit(corpus);
  const text = formatJudgmentAudit(audit);
  console.log(text);
  if (out) {
    await writeFile(out, `${JSON.stringify(audit, null, 2)}\n`, 'utf8');
    console.log(`\nwrote ${out}`);
  }
}
