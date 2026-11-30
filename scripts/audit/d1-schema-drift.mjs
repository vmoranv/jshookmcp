#!/usr/bin/env node
/**
 * Schema-drift guard: does the live telemetry D1 database still contain every
 * table and view that `telemetry/worker/schema.sql` declares?
 *
 * WHY: on 2026-11-28 the live database was missing `install_quotas` while the
 * deployed worker wrote to it on every request, so every ingest returned 500
 * and eight days of telemetry were silently dropped. `schema.sql` is the
 * declared truth; nothing compared it against production. This does.
 *
 * The check needs the declared objects, not the full DDL: a table that exists
 * with stale columns is a different (rarer) failure and is out of scope here.
 *
 * Usage:
 *   node scripts/audit/d1-schema-drift.mjs                 # ask wrangler for the live list (--remote)
 *   node scripts/audit/d1-schema-drift.mjs --local         # local miniflare database
 *   node scripts/audit/d1-schema-drift.mjs --from dump.json # offline: a saved `--json` response
 *   node scripts/audit/d1-schema-drift.mjs --strict        # treat extra live objects as failures too
 *
 * Columns are checked as well as objects: the 2026-11-28 span-tree migration
 * added `spans.parent_span_id`, and a worker deployed before its ALTER would
 * 500 on every trace batch while the object-level check still said "no drift".
 * A column is compared by name only — types and defaults are not asserted,
 * because SQLite's stored DDL rewrites them and a strict comparison would
 * report drift that does not exist.
 *
 * Exit codes: 0 clean, 1 drift (missing objects, or extras under --strict),
 * 2 the check could not run.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const SCHEMA_FILE = resolve(ROOT, 'telemetry/worker/schema.sql');
const WRANGLER_FILE = resolve(ROOT, 'telemetry/worker/wrangler.toml');

const OBJECT_RE = /CREATE\s+(TABLE|VIEW)\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/gi;
const LIVE_SQL =
  "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','view') " +
  "AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name";

/** Objects `schema.sql` claims exist. */
export function parseDeclaredObjects(sqlText) {
  const declared = [];
  for (const match of sqlText.matchAll(OBJECT_RE)) {
    declared.push({ type: match[1].toLowerCase(), name: match[2] });
  }
  return declared;
}

// `IF NOT EXISTS` is optional because this regex also parses LIVE DDL from
// sqlite_master, which stores `CREATE TABLE spans (...)` with the clause
// stripped. Requiring it made every live table parse to zero columns, and the
// column check then silently passed on a database missing the column.
const TABLE_RE =
  /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z_][A-Za-z0-9_]*)["`\]]?\s*\(([\s\S]*?)\)\s*;?\s*$/gim;
const CONSTRAINT_PREFIXES = new Set(['primary', 'unique', 'check', 'foreign', 'constraint']);

/**
 * Column names per declared table.
 *
 * Splits the body on top-level commas only, so `CHECK (x IN (1,2))` and
 * `PRIMARY KEY (a, b)` do not leak fragments. Table-level constraints are
 * skipped by their leading keyword; a leading `--` comment line is dropped.
 */
export function parseDeclaredColumns(sqlText) {
  const columns = new Map();
  // Strip comments FIRST: a comma inside a -- comment (e.g. "top level, not
  // missing") otherwise splits the body mid-sentence and invents columns.
  const stripped = sqlText.replace(/--[^\n]*/g, '');
  for (const match of stripped.matchAll(TABLE_RE)) {
    const [, table, body] = match;
    const parts = [];
    let depth = 0;
    let current = '';
    for (const char of body) {
      if (char === '(') depth++;
      if (char === ')') depth--;
      if (char === ',' && depth === 0) {
        parts.push(current);
        current = '';
        continue;
      }
      current += char;
    }
    parts.push(current);
    const names = [];
    for (const raw of parts) {
      const definition = raw.replace(/\s+/g, ' ').trim();
      if (definition.length === 0) continue;
      const [first] = definition.split(/\s+/);
      if (!first || CONSTRAINT_PREFIXES.has(first.toLowerCase())) continue;
      names.push(first);
    }
    columns.set(table, names);
  }
  return columns;
}

/**
 * Declared columns the live table does not have.
 *
 * Silent on views and on tables the live side reports without DDL (a
 * hand-trimmed dump), because "cannot tell" must not read as "drifted".
 */
export function diffColumns(declaredColumns, live) {
  const missing = [];
  for (const object of live) {
    const declared = declaredColumns.get(object.name);
    if (!declared || object.type !== 'table' || typeof object.sql !== 'string') continue;
    const liveColumns = parseDeclaredColumns(object.sql).get(object.name) ?? [];
    if (liveColumns.length === 0) continue;
    const present = new Set(liveColumns);
    for (const column of declared) {
      if (!present.has(column)) missing.push({ table: object.name, column });
    }
  }
  return missing;
}

/** `database_name` from wrangler.toml, so the name is not hardcoded twice. */
export function readDatabaseName(tomlText) {
  const match = tomlText.match(/database_name\s*=\s*"([^"]+)"/);
  return match ? match[1] : null;
}

/**
 * Objects present in the live database, from `wrangler d1 execute --json`.
 * Wrangler prints an array of `{results: [...], success, meta}` blocks; a
 * single object is accepted too so a hand-trimmed dump still parses.
 *
 * `sql` is carried through when the query selected it (LIVE_SQL does): the
 * column guard can only compare DDL it actually received, and dropping the
 * column here made `diffColumns` skip every object — the parent_span_id check
 * always reported "no drift".
 */
export function parseLiveObjects(jsonText) {
  const parsed = JSON.parse(jsonText);
  const blocks = Array.isArray(parsed) ? parsed : [parsed];
  const live = [];
  for (const block of blocks) {
    const rows = Array.isArray(block?.results) ? block.results : [];
    for (const row of rows) {
      const type = String(row?.type ?? '').toLowerCase();
      const name = String(row?.name ?? '');
      if (!name) continue;
      if (name.startsWith('sqlite_') || name.startsWith('_cf_')) continue;
      if (type !== 'table' && type !== 'view') continue;
      live.push({ type, name, ...(typeof row?.sql === 'string' ? { sql: row.sql } : {}) });
    }
  }
  return live;
}

/**
 * Objects declared by the local `schema.sql`. That tree is gitignored
 * (`.gitignore` → `/telemetry/`, because `wrangler.toml` carries the
 * account-specific database id), so a fresh clone cannot run this check:
 * report that plainly instead of throwing ENOENT.
 */
function readDeclaredObjects() {
  let sqlText;
  try {
    sqlText = readFileSync(SCHEMA_FILE, 'utf8');
  } catch {
    console.error(`[d1-schema] no ingress tree at ${SCHEMA_FILE}`);
    console.error(
      '[d1-schema] telemetry/ is gitignored (operator-only); run this from a checkout that has it',
    );
    return null;
  }
  return parseDeclaredObjects(sqlText);
}

/** Declared-but-absent objects are drift; present-but-undeclared are reported separately. */
export function diffSchema(declared, live) {
  const liveKeys = new Set(live.map((object) => `${object.type}:${object.name}`));
  const declaredKeys = new Set(declared.map((object) => `${object.type}:${object.name}`));
  return {
    missing: declared.filter((object) => !liveKeys.has(`${object.type}:${object.name}`)),
    extra: live.filter((object) => !declaredKeys.has(`${object.type}:${object.name}`)),
  };
}

/** Wrangler prints progress lines before the JSON payload; keep only the payload. */
export function extractJsonPayload(output) {
  const start = output.search(/^[[{]/m);
  return start >= 0 ? output.slice(start) : output;
}

/**
 * Ask wrangler for the live list. Throws when wrangler is unavailable.
 *
 * Two Windows-specific details, both load-bearing: `npx` is a `.cmd` shim, so
 * the process needs a shell; and with a shell, argv is joined with spaces, so
 * the SQL — which contains spaces — must be quoted as ONE argument here rather
 * than relying on the spawn to do it.
 */
export function fetchLiveObjects({ remote = true, cwd = ROOT } = {}) {
  const database = readDatabaseName(readFileSync(WRANGLER_FILE, 'utf8'));
  if (!database) throw new Error(`cannot read database_name from ${WRANGLER_FILE}`);
  const isWindows = process.platform === 'win32';
  const args = [
    '--yes',
    'wrangler@4',
    'd1',
    'execute',
    database,
    remote ? '--remote' : '--local',
    '--json',
    '--command',
    isWindows ? `"${LIVE_SQL}"` : LIVE_SQL,
  ];
  const stdout = execFileSync(isWindows ? 'npx.cmd' : 'npx', args, {
    cwd,
    encoding: 'utf8',
    shell: isWindows,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return parseLiveObjects(extractJsonPayload(stdout));
}

function main(argv) {
  const fromIndex = argv.indexOf('--from');
  const fromFile = fromIndex >= 0 ? argv[fromIndex + 1] : null;
  const local = argv.includes('--local');
  const strict = argv.includes('--strict');

  const declared = readDeclaredObjects();
  if (declared === null) return 2;
  if (declared.length === 0) {
    console.error('[d1-schema] parsed zero objects from schema.sql — parser or file drifted');
    return 2;
  }

  let live;
  if (fromFile) {
    live = parseLiveObjects(readFileSync(resolve(process.cwd(), fromFile), 'utf8'));
  } else {
    try {
      live = fetchLiveObjects({ remote: !local });
    } catch (error) {
      console.error(
        `[d1-schema] cannot read the live database: ${error instanceof Error ? error.message : String(error)}`,
      );
      console.error('[d1-schema] rerun with --from <wrangler --json dump> for an offline check');
      return 2;
    }
  }

  const { missing, extra } = diffSchema(declared, live);
  const missingColumns = diffColumns(parseDeclaredColumns(readFileSync(SCHEMA_FILE, 'utf8')), live);
  console.log(
    `[d1-schema] declared ${declared.length} objects, live ${live.length} (${local ? 'local' : fromFile ? `from ${fromFile}` : 'remote'})`,
  );
  if (missing.length > 0) {
    console.error('[d1-schema] MISSING in the live database:');
    for (const object of missing) console.error(`  - ${object.type} ${object.name}`);
    console.error('[d1-schema] apply the matching migrate-*.sql, then rerun this check');
    return 1;
  }
  if (missingColumns.length > 0) {
    console.error('[d1-schema] MISSING columns in the live database:');
    for (const entry of missingColumns) console.error(`  - ${entry.table}.${entry.column}`);
    console.error('[d1-schema] a worker that writes these columns 500s on every batch');
    console.error('[d1-schema] apply the matching migrate-*.sql, then rerun this check');
    return 1;
  }
  if (extra.length > 0) {
    const label = strict ? 'UNDECLARED (--strict)' : 'undeclared (informational)';
    console.log(`[d1-schema] ${label}:`);
    for (const object of extra) console.log(`  - ${object.type} ${object.name}`);
    if (strict) return 1;
  }
  console.log('[d1-schema] no drift');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
