/**
 * CLI: pull search telemetry out of the ingress and write a tracker-shaped
 * snapshot the existing tuning pipeline consumes.
 *
 *   pnpm search:tune:etl                     # remote D1, fleet data
 *   pnpm search:tune:etl -- --local          # local miniflare database
 *   pnpm search:tune:etl -- --from dump.json # offline, a saved `wrangler --json` dump
 *   pnpm search:tune:etl -- --out path.json
 *
 * The default output is `artifacts/telemetry/search-quality.json`, NOT the
 * tracker's own state file: that one describes this machine's live history and
 * replacing it with fleet data would silently destroy it.
 *
 * Exit codes: 0 wrote a snapshot with at least one record, 1 nothing usable in
 * the window (an empty dataset is reported, never written as if measured),
 * 2 the database could not be read.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { convertSearchQualitySnapshot, parseSearchQualitySnapshot } from './datasets/realtime';
import { TELEMETRY_EXPORT_SQL, telemetryDumpToSnapshot } from './datasets/from-telemetry';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WRANGLER_FILE = resolve(ROOT, 'telemetry/worker/wrangler.toml');
const DEFAULT_OUT = resolve(ROOT, 'artifacts/telemetry/search-quality.json');

interface CliOptions {
  readonly from: string | null;
  readonly out: string;
  readonly local: boolean;
  readonly help: boolean;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const valueOf = (flag: string): string | null => {
    const index = argv.indexOf(flag);
    return index >= 0 ? (argv[index + 1] ?? null) : null;
  };
  return {
    from: valueOf('--from'),
    out: resolve(ROOT, valueOf('--out') ?? DEFAULT_OUT),
    local: argv.includes('--local'),
    help: argv.includes('--help') || argv.includes('-h'),
  };
}

/** Wrangler prints progress lines before the JSON payload; keep only the payload. */
function extractJsonPayload(output: string): string {
  const start = output.search(/^[[{]/m);
  return start >= 0 ? output.slice(start) : output;
}

function readDatabaseName(): string {
  const toml = readFileSync(WRANGLER_FILE, 'utf8');
  const match = toml.match(/database_name\s*=\s*"([^"]+)"/);
  if (!match?.[1]) throw new Error(`cannot read database_name from ${WRANGLER_FILE}`);
  return match[1];
}

/**
 * Same Windows constraints as `scripts/audit/d1-schema-drift.mjs`: `npx` is a
 * `.cmd` shim (needs a shell) and a shell joins argv with spaces, so the SQL is
 * quoted here as one argument. The SQL uses single quotes only, so wrapping it
 * in double quotes is safe.
 */
function fetchDump({ local }: { local: boolean }): string {
  const isWindows = process.platform === 'win32';
  const args = [
    '--yes',
    'wrangler@4',
    'd1',
    'execute',
    readDatabaseName(),
    local ? '--local' : '--remote',
    '--json',
    '--command',
    isWindows ? `"${TELEMETRY_EXPORT_SQL}"` : TELEMETRY_EXPORT_SQL,
  ];
  return execFileSync(isWindows ? 'npx.cmd' : 'npx', args, {
    cwd: resolve(ROOT, 'telemetry/worker'),
    encoding: 'utf8',
    shell: isWindows,
    stdio: ['ignore', 'pipe', 'inherit'],
    // A production export is tens of MB (656k metric rows today) and the
    // default 1 MB buffer dies with ENOBUFS before the JSON is complete.
    maxBuffer: 512 * 1024 * 1024,
  });
}

function main(argv: readonly string[]): number {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(
      'usage: pnpm search:tune:etl [--from <wrangler --json dump>] [--out <file>] [--local]',
    );
    return 0;
  }

  let dumpText: string;
  if (options.from) {
    dumpText = readFileSync(resolve(ROOT, options.from), 'utf8');
  } else {
    try {
      dumpText = fetchDump({ local: options.local });
    } catch (error) {
      console.error(
        `[etl] cannot read the telemetry database: ${error instanceof Error ? error.message : String(error)}`,
      );
      console.error('[etl] rerun with --from <wrangler --json dump> for an offline conversion');
      return 2;
    }
  }

  const { snapshot, stats } = telemetryDumpToSnapshot(JSON.parse(extractJsonPayload(dumpText)));
  const cases = convertSearchQualitySnapshot(parseSearchQualitySnapshot(snapshot));

  console.log(`[etl] rows read       ${stats.rowsRead}`);
  console.log(`[etl] search spans    ${stats.spans}`);
  console.log(`[etl] feedback rows   ${stats.feedback}`);
  console.log(`[etl] records written ${stats.records} (labelled ${stats.labelledRecords})`);
  console.log(`[etl] eval cases      ${cases.length} (after the tracker's own filters)`);
  console.log(
    `[etl] dropped         no-search-id ${stats.dropped.missingSearchId} · no-topk ${stats.dropped.missingTopk} · ` +
      `query-withheld ${stats.dropped.withheldQuery} · tool-outside-topk ${stats.dropped.toolOutsideTopk} · ` +
      `duplicate ${stats.dropped.duplicateSearchId} · malformed ${stats.dropped.malformedRow}`,
  );

  if (stats.records === 0) {
    console.error(
      '[etl] nothing usable: the ingress holds no joined search.query + feedback pair. ' +
        'An empty snapshot is NOT written — that would look like a measurement.',
    );
    return 1;
  }

  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  console.log(`[etl] wrote ${options.out}`);
  console.log('[etl] next: copy it over ~/.jshookmcp/state/search-quality.json, then');
  console.log('      pnpm search:tune -- --dataset realtime');
  return 0;
}

process.exitCode = main(process.argv.slice(2));
