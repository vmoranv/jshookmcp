/**
 * The schema-drift guard exists because production drifted silently: the live
 * D1 database lacked `install_quotas` while the deployed worker wrote to it on
 * every request, and every ingest answered 500 for eight days.
 *
 * These cases cover the parsing and the diff, which are the parts that can be
 * wrong without anyone noticing — the wrangler call itself is exercised by
 * `node scripts/audit/d1-schema-drift.mjs` against the real database.
 */
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface SchemaObject {
  type: 'table' | 'view';
  name: string;
  /** DDL text, present when the live query selects `sql`. */
  sql?: string;
}

interface DriftLib {
  parseDeclaredObjects(sqlText: string): SchemaObject[];
  readDatabaseName(tomlText: string): string | null;
  parseLiveObjects(jsonText: string): SchemaObject[];
  diffSchema(
    declared: SchemaObject[],
    live: SchemaObject[],
  ): { missing: SchemaObject[]; extra: SchemaObject[] };
  parseDeclaredColumns(sqlText: string): Map<string, string[]>;
  diffColumns(
    declared: Map<string, string[]>,
    live: SchemaObject[],
  ): Array<{ table: string; column: string }>;
}

const require = createRequire(import.meta.url);
const lib = require(
  join(
    resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
    'scripts/audit/d1-schema-drift.mjs',
  ),
) as DriftLib;

describe('audit/d1-schema-drift', () => {
  it('reads every declared table and view from schema.sql', () => {
    const sql = [
      '-- CREATE TABLE ignored_even_in_a_comment (x INTEGER);',
      'CREATE TABLE IF NOT EXISTS installs (id INTEGER PRIMARY KEY);',
      'CREATE TABLE IF NOT EXISTS install_quotas (day TEXT);',
      'CREATE VIEW IF NOT EXISTS v_metrics AS SELECT 1;',
    ].join('\n');

    expect(lib.parseDeclaredObjects(sql)).toEqual([
      { type: 'table', name: 'installs' },
      { type: 'table', name: 'install_quotas' },
      { type: 'view', name: 'v_metrics' },
    ]);
  });

  it('parses wrangler --json output and drops sqlite internals', () => {
    const dump = JSON.stringify([
      {
        results: [
          { type: 'table', name: '_cf_KV' },
          { type: 'table', name: 'installs' },
          { type: 'table', name: 'sqlite_sequence' },
          { type: 'view', name: 'v_spans' },
          { type: 'index', name: 'idx_spans_ts' },
        ],
        success: true,
      },
    ]);

    expect(lib.parseLiveObjects(dump)).toEqual([
      { type: 'table', name: 'installs' },
      { type: 'view', name: 'v_spans' },
    ]);
  });

  it('accepts a single response object and an empty result set', () => {
    expect(
      lib.parseLiveObjects(JSON.stringify({ results: [{ type: 'table', name: 'spans' }] })),
    ).toEqual([{ type: 'table', name: 'spans' }]);
    expect(lib.parseLiveObjects('[]')).toEqual([]);
  });

  it('reports a declared table missing from the live database', () => {
    const declared: SchemaObject[] = [
      { type: 'table', name: 'installs' },
      { type: 'table', name: 'install_quotas' },
    ];
    const live: SchemaObject[] = [{ type: 'table', name: 'installs' }];

    expect(lib.diffSchema(declared, live)).toEqual({
      missing: [{ type: 'table', name: 'install_quotas' }],
      extra: [],
    });
  });

  it('keeps table/view identity distinct and reports undeclared live objects', () => {
    const declared: SchemaObject[] = [{ type: 'table', name: 'spans' }];
    const live: SchemaObject[] = [
      { type: 'view', name: 'spans' },
      { type: 'table', name: 'legacy_rows' },
    ];

    const { missing, extra } = lib.diffSchema(declared, live);

    expect(missing).toEqual([{ type: 'table', name: 'spans' }]);
    expect(extra).toEqual([
      { type: 'view', name: 'spans' },
      { type: 'table', name: 'legacy_rows' },
    ]);
  });

  it('parses declared columns without inventing them from comments or constraints', () => {
    const sql = [
      'CREATE TABLE IF NOT EXISTS spans (',
      '  ts_ms INTEGER NOT NULL,',
      '  -- The tree edge: null for roots, "top level", not as missing data.',
      '  parent_span_id TEXT,',
      '  CHECK (ts_ms > 0),',
      '  PRIMARY KEY (ts_ms, parent_span_id)',
      ');',
    ].join('\n');

    expect(lib.parseDeclaredColumns(sql).get('spans')).toEqual(['ts_ms', 'parent_span_id']);
  });

  it('reports a column the live table lacks — the span-tree migration case', () => {
    const declared = lib.parseDeclaredColumns(
      'CREATE TABLE IF NOT EXISTS spans (ts_ms INTEGER, parent_span_id TEXT);',
    );
    const live: SchemaObject[] = [
      // Exactly what production looks like before migrate-4.
      { type: 'table', name: 'spans', sql: 'CREATE TABLE spans (ts_ms INTEGER)' },
    ];

    expect(lib.diffColumns(declared, live)).toEqual([{ table: 'spans', column: 'parent_span_id' }]);
  });

  it('carries live DDL through the parser so the column guard compares it', () => {
    // Exactly the shape `LIVE_SQL` returns. The parser used to drop `sql`, so
    // the parent_span_id guard below could never fire on real wrangler output
    // even though its unit test passed (that test fed `sql` in directly).
    const dump = JSON.stringify([
      {
        results: [
          {
            type: 'table',
            name: 'spans',
            sql: 'CREATE TABLE spans (ts_ms INTEGER)',
          },
          { type: 'view', name: 'v_spans', sql: 'CREATE VIEW v_spans AS SELECT 1' },
        ],
        success: true,
      },
    ]);
    const declared = lib.parseDeclaredColumns(
      'CREATE TABLE IF NOT EXISTS spans (ts_ms INTEGER, parent_span_id TEXT);',
    );

    const live = lib.parseLiveObjects(dump);

    expect(live).toEqual([
      { type: 'table', name: 'spans', sql: 'CREATE TABLE spans (ts_ms INTEGER)' },
      { type: 'view', name: 'v_spans', sql: 'CREATE VIEW v_spans AS SELECT 1' },
    ]);
    expect(lib.diffColumns(declared, live)).toEqual([{ table: 'spans', column: 'parent_span_id' }]);
  });

  it('stays silent when the live DDL is unavailable or the table is undeclared', () => {
    const declared = lib.parseDeclaredColumns(
      'CREATE TABLE IF NOT EXISTS spans (ts_ms INTEGER, parent_span_id TEXT);',
    );

    // A hand-trimmed dump has no `sql`; "cannot tell" must not read as drifted.
    expect(lib.diffColumns(declared, [{ type: 'table', name: 'spans' }])).toEqual([]);
    // Views are not column-checked; their SELECT list is derived from tables.
    expect(
      lib.diffColumns(declared, [
        { type: 'view', name: 'spans', sql: 'CREATE VIEW spans AS SELECT 1' },
      ]),
    ).toEqual([]);
    // A live-only table is the object-level check's business, not this one's.
    expect(
      lib.diffColumns(declared, [
        { type: 'table', name: 'legacy', sql: 'CREATE TABLE legacy (x INT)' },
      ]),
    ).toEqual([]);
  });

  it('reads the database name from wrangler.toml', () => {
    const toml = '[[d1_databases]]\nbinding = "DB"\ndatabase_name = "jshookmcp-telemetry-v2"\n';
    expect(lib.readDatabaseName(toml)).toBe('jshookmcp-telemetry-v2');
    expect(lib.readDatabaseName('name = "worker"')).toBeNull();
  });
});
