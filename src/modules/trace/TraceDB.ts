/**
 * TraceDB — SQLite storage engine for time-travel trace recording.
 *
 * Stores CDP/EventBus events, memory deltas, heap snapshots, and
 * request-scoped network flow data in a queryable SQLite database.
 */

import type {
  HeapSnapshotRecord,
  MemoryDelta,
  NetworkTraceChunk,
  NetworkTraceResource,
  TraceConsoleLog,
  TraceDBOptions,
  TraceEvent,
  TraceException,
  TraceQueryResult,
  TraceSample,
  TraceSampleAggregate,
} from '@modules/trace/TraceDB.types';
import {
  initializeTraceSchema,
  mapConsoleLogRow,
  mapEventRow,
  mapExceptionRow,
  mapNetworkChunkRow,
  mapNetworkResourceRow,
  mapSampleAggregateRow,
  mapSampleRow,
  prepareTraceStatements,
} from '@modules/trace/TraceDB.internal';
import { formatBetterSqlite3Error } from '@utils/betterSqlite3';
import { createRequire } from 'node:module';

// better-sqlite3 is an optional dependency — lazy-load to fail gracefully.
// createRequire keeps this working under ESM dev (tsx), where bare `require`
// is not defined and native trace tools would report a false "not installed".
const requireFromHere = createRequire(import.meta.url);
let Database: typeof import('better-sqlite3');
try {
  Database = requireFromHere('better-sqlite3');
} catch {
  // Will throw at construction time if not installed
}

/** Write-modify SQL keywords rejected by the safety filter. */
const WRITE_SQL_PATTERN =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|REPLACE|PRAGMA)\b/i;

/**
 * Append-only tables that grow linearly with a recording session and are
 * therefore subject to row pruning. `network_resources` (upsert by request_id)
 * and `metadata` (key-value) are excluded — they are bounded by cardinality,
 * not by session length.
 */
const PRUNED_TABLES = [
  'events',
  'memory_deltas',
  'heap_snapshots',
  'network_chunks',
  'samples',
  'console_logs',
  'exceptions',
] as const;

type PrunedTable = (typeof PRUNED_TABLES)[number];

/** Default per-table row cap for long trace sessions. */
const DEFAULT_MAX_ROWS = 100_000;

/**
 * SQL predicate matching a bare CDP `requestId` against every key the writer
 * derives from it.
 *
 * `TraceRecorder.network.ts` keys `network_resources` on the CDP `requestId`
 * alone; because CDP reuses an id across redirects and across unrelated
 * requests (crbug 40279701 / 40778475) each HTTP request derives a fresh key:
 * hop 0 keeps the bare id, later hops become `<id>#1`, `<id>#2`, …
 *
 * A reader holding only the bare CDP id must therefore see every hop, but a
 * derived key must never match a different request. So the match is exact for
 * hop 0 plus a literal `<id>#<digits>` suffix — no `LIKE`/`GLOB` on the id
 * itself, which would let a `%` or `*` inside a request id match unrelated
 * rows.
 */
const HOP_KEY_PREDICATE = `(
  request_id = ?
  OR (
    length(request_id) > length(?) + 1
    AND substr(request_id, 1, length(?) + 1) = ? || '#'
    AND substr(request_id, length(?) + 2) NOT GLOB '*[^0-9]*'
  )
)`;

/** Hop 0 (the bare id) sorts first, then hops in numeric order. */
const HOP_KEY_ORDER = `CASE WHEN request_id = ? THEN -1
  ELSE CAST(substr(request_id, length(?) + 2) AS INTEGER) END`;

/** Positional bindings for {@link HOP_KEY_PREDICATE} (one per `?`). */
const HOP_KEY_PREDICATE_PARAMS = (requestId: string): unknown[] => [
  requestId,
  requestId,
  requestId,
  requestId,
  requestId,
];

/** Positional bindings for {@link HOP_KEY_ORDER} (one per `?`). */
const HOP_KEY_ORDER_PARAMS = (requestId: string): unknown[] => [requestId, requestId];

export class TraceDB {
  private readonly options: TraceDBOptions;
  private readonly db: import('better-sqlite3').Database;
  private readonly batchSize: number;
  private readonly maxRows: number;
  private eventBuffer: TraceEvent[] = [];
  private memoryBuffer: MemoryDelta[] = [];
  private networkChunkBuffer: NetworkTraceChunk[] = [];
  private sampleBuffer: TraceSample[] = [];
  private consoleLogBuffer: TraceConsoleLog[] = [];
  private exceptionBuffer: TraceException[] = [];
  private networkResourceBuffer = new Map<string, NetworkTraceResource>();
  private closed = false;

  private insertEventStmt!: import('better-sqlite3').Statement;
  private insertDeltaStmt!: import('better-sqlite3').Statement;
  private insertSnapshotStmt!: import('better-sqlite3').Statement;
  private upsertMetadataStmt!: import('better-sqlite3').Statement;
  private upsertNetworkResourceStmt!: import('better-sqlite3').Statement;
  private insertNetworkChunkStmt!: import('better-sqlite3').Statement;
  private insertSampleStmt!: import('better-sqlite3').Statement;
  private insertConsoleLogStmt!: import('better-sqlite3').Statement;
  private insertExceptionStmt!: import('better-sqlite3').Statement;
  private getNetworkResourceStmt!: import('better-sqlite3').Statement;
  private readonly pruneStmts = new Map<PrunedTable, import('better-sqlite3').Statement>();
  private flushTransaction!: () => number;
  private pruneAllTransaction!: () => number;

  constructor(options: TraceDBOptions) {
    this.options = options;
    if (!Database) {
      throw new Error(formatBetterSqlite3Error(new Error("Cannot find package 'better-sqlite3'")));
    }

    try {
      this.db = new Database(options.dbPath);
    } catch (error) {
      throw new Error(formatBetterSqlite3Error(error), { cause: error });
    }
    this.batchSize = options.batchSize ?? 200;
    this.maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;

    // If any schema/statement setup step fails, release the native handle we
    // just opened instead of leaking the SQLite file (and its WAL/SHM files).
    try {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = NORMAL');
      this.db.pragma('busy_timeout = 5000');

      initializeTraceSchema(this.db);
      const statements = prepareTraceStatements(this.db);
      this.insertEventStmt = statements.insertEventStmt;
      this.insertDeltaStmt = statements.insertDeltaStmt;
      this.insertSnapshotStmt = statements.insertSnapshotStmt;
      this.upsertMetadataStmt = statements.upsertMetadataStmt;
      this.upsertNetworkResourceStmt = statements.upsertNetworkResourceStmt;
      this.insertNetworkChunkStmt = statements.insertNetworkChunkStmt;
      this.insertSampleStmt = statements.insertSampleStmt;
      this.insertConsoleLogStmt = statements.insertConsoleLogStmt;
      this.insertExceptionStmt = statements.insertExceptionStmt;
      this.getNetworkResourceStmt = this.db.prepare(
        'SELECT * FROM network_resources WHERE request_id = ? LIMIT 1',
      );

      for (const table of PRUNED_TABLES) {
        this.pruneStmts.set(
          table,
          this.db.prepare(`DELETE FROM ${table} WHERE id <= (SELECT MAX(id) FROM ${table}) - ?`),
        );
      }

      this.flushTransaction = this.db.transaction(() => this.writeBufferedRows());
      this.pruneAllTransaction = this.db.transaction(() => {
        let removed = 0;
        for (const table of PRUNED_TABLES) {
          removed += this.pruneTable(table);
        }
        return removed;
      });
    } catch (error) {
      try {
        this.db.close();
      } catch {
        // Preserve the original setup failure.
      }
      throw error;
    }
  }

  /** Database file path. */
  get dbPath(): string {
    return this.options.dbPath;
  }

  // ── Write operations ──

  insertEvent(event: TraceEvent): void {
    this.ensureOpen();
    this.eventBuffer.push(event);
    if (this.eventBuffer.length >= this.batchSize) {
      this.flush();
    }
  }

  insertMemoryDelta(delta: MemoryDelta): void {
    this.ensureOpen();
    this.memoryBuffer.push(delta);
    if (this.memoryBuffer.length >= this.batchSize) {
      this.flush();
    }
  }

  insertNetworkChunk(chunk: NetworkTraceChunk): void {
    this.ensureOpen();
    this.networkChunkBuffer.push(chunk);
    if (this.networkChunkBuffer.length >= this.batchSize) {
      this.flush();
    }
  }

  /**
   * Buffer a CPU profiler sample for batched transactional insertion.
   *
   * @param sample - Aggregated CPU profile sample to record.
   */
  insertSample(sample: TraceSample): void {
    this.ensureOpen();
    this.sampleBuffer.push(sample);
    if (this.sampleBuffer.length >= this.batchSize) {
      this.flush();
    }
  }

  /**
   * Buffer a batch of CPU profiler samples and flush in a single transaction
   * when the batch threshold is reached.
   *
   * @param samples - Ordered CPU profiler samples from a profile ingest.
   */
  insertSamples(samples: readonly TraceSample[]): void {
    this.ensureOpen();
    if (samples.length === 0) return;
    for (let i = 0; i < samples.length; i++) {
      this.sampleBuffer.push(samples[i]!);
    }
    if (this.sampleBuffer.length >= this.batchSize) {
      this.flush();
    }
  }

  /**
   * Buffer a runtime console log entry for batched transactional insertion.
   *
   * @param log - Structured console log record to persist.
   */
  insertConsoleLog(log: TraceConsoleLog): void {
    this.ensureOpen();
    this.consoleLogBuffer.push(log);
    if (this.consoleLogBuffer.length >= this.batchSize) {
      this.flush();
    }
  }

  /**
   * Buffer a runtime exception entry for batched transactional insertion.
   *
   * @param exception - Structured runtime exception record to persist.
   */
  insertException(exception: TraceException): void {
    this.ensureOpen();
    this.exceptionBuffer.push(exception);
    if (this.exceptionBuffer.length >= this.batchSize) {
      this.flush();
    }
  }

  /**
   * Coalesce network resource updates by requestId and flush them in batches.
   *
   * @param resource - Current snapshot of the network request lifecycle state.
   */
  upsertNetworkResource(resource: NetworkTraceResource): void {
    this.ensureOpen();
    this.networkResourceBuffer.set(resource.requestId, { ...resource });
    if (this.networkResourceBuffer.size >= this.batchSize) {
      this.flush();
    }
  }

  insertHeapSnapshot(snapshot: HeapSnapshotRecord): void {
    this.ensureOpen();
    this.insertSnapshotStmt.run(snapshot.timestamp, snapshot.snapshotData, snapshot.summary);
    // Snapshots are large BLOBs and arrive rarely, so prune heap_snapshots eagerly.
    this.pruneTable('heap_snapshots');
  }

  setMetadata(key: string, value: string): void {
    this.ensureOpen();
    this.upsertMetadataStmt.run(key, value);
  }

  flush(): void {
    if (this.closed || !this.hasPendingWrites()) {
      return;
    }
    this.flushAndCountPruned();
  }

  // ── Read operations ──

  query(sql: string): TraceQueryResult {
    return this.executeReadQuery(sql, []);
  }

  queryWithParams(sql: string, params: readonly unknown[]): TraceQueryResult {
    return this.executeReadQuery(sql, params);
  }

  getEventsByTimeRange(start: number, end: number): TraceEvent[] {
    this.ensureOpen();
    this.flush();

    const stmt = this.db.prepare(`
      SELECT
        id,
        timestamp,
        category,
        event_type,
        data,
        script_id,
        line_number,
        wall_time,
        monotonic_time,
        request_id,
        sequence
      FROM events
      WHERE timestamp >= ? AND timestamp <= ?
      ORDER BY timestamp ASC, sequence ASC, id ASC
    `);

    return (stmt.all(start, end) as Array<Record<string, unknown>>).map(mapEventRow);
  }

  getEventsByRequestId(requestId: string): TraceEvent[] {
    this.ensureOpen();
    this.flush();

    const stmt = this.db.prepare(`
      SELECT
        id,
        timestamp,
        category,
        event_type,
        data,
        script_id,
        line_number,
        wall_time,
        monotonic_time,
        request_id,
        sequence
      FROM events
      WHERE request_id = ?
      ORDER BY COALESCE(monotonic_time, timestamp) ASC, sequence ASC, id ASC
    `);

    return (stmt.all(requestId) as Array<Record<string, unknown>>).map(mapEventRow);
  }

  getNetworkResource(requestId: string): NetworkTraceResource | null {
    this.ensureOpen();
    const buffered = this.networkResourceBuffer.get(requestId);
    if (buffered) {
      return { ...buffered };
    }

    const row = this.getNetworkResourceStmt.get(requestId) as Record<string, unknown> | undefined;
    return row ? mapNetworkResourceRow(row, this.fromSqliteBoolean) : null;
  }

  /**
   * Every persisted hop of a bare CDP `requestId`, hop 0 first.
   *
   * The writer derives `<id>#<hop>` keys so redirects and id-reused unrelated
   * requests never clobber each other's row; a caller holding only the bare id
   * would otherwise see hop 0 only. An already-derived key resolves to itself
   * (a derived key never matches a different request), so this stays a strict
   * superset of {@link getNetworkResource}.
   */
  getNetworkResourcesByRequestId(requestId: string): NetworkTraceResource[] {
    this.ensureOpen();
    this.flush();

    const stmt = this.db.prepare(`
      SELECT *
      FROM network_resources
      WHERE ${HOP_KEY_PREDICATE}
      ORDER BY ${HOP_KEY_ORDER}
    `);

    const rows = stmt.all(
      ...HOP_KEY_PREDICATE_PARAMS(requestId),
      ...HOP_KEY_ORDER_PARAMS(requestId),
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => mapNetworkResourceRow(row, this.fromSqliteBoolean));
  }

  getNetworkChunks(requestId: string, limit?: number): NetworkTraceChunk[] {
    this.ensureOpen();
    this.flush();

    const sql = `
      SELECT
        id,
        request_id,
        sequence,
        timestamp,
        monotonic_time,
        data_length,
        encoded_data_length,
        chunk_data,
        chunk_is_base64
      FROM network_chunks
      WHERE request_id = ?
      ORDER BY sequence ASC
      ${typeof limit === 'number' ? 'LIMIT ?' : ''}
    `;

    const stmt = this.db.prepare(sql);
    const rows =
      typeof limit === 'number'
        ? (stmt.all(requestId, limit) as Array<Record<string, unknown>>)
        : (stmt.all(requestId) as Array<Record<string, unknown>>);

    return rows.map((row) => mapNetworkChunkRow(row, this.fromSqliteBoolean));
  }

  querySamplesByFunction(functionName: string, limit = 50): TraceSample[] {
    this.ensureOpen();
    this.flush();

    const stmt = this.db.prepare(`
      SELECT *
      FROM samples
      WHERE function_name = ?
      ORDER BY self_time DESC, aggregate_time DESC, timestamp DESC
      LIMIT ?
    `);

    return (stmt.all(functionName, limit) as Array<Record<string, unknown>>).map(mapSampleRow);
  }

  getSamplesInWindow(timestamp: number, windowMs: number, limit = 50): TraceSample[] {
    this.ensureOpen();
    this.flush();

    const stmt = this.db.prepare(`
      SELECT *
      FROM samples
      WHERE timestamp >= ? AND timestamp <= ?
      ORDER BY self_time DESC, aggregate_time DESC, timestamp ASC
      LIMIT ?
    `);

    return (
      stmt.all(timestamp - windowMs, timestamp + windowMs, limit) as Array<Record<string, unknown>>
    ).map(mapSampleRow);
  }

  /**
   * Aggregate CPU profile samples into per-function rollups, ordered by
   * self-time descending — the "top hot functions" view. Pure data projection
   * (no heuristic library): the caller decides what counts as hot.
   *
   * The scriptId/url/line/column of each group is a representative sample
   * (SQLite picks an arbitrary row from the group); it exists only to help
   * locate the function, not to imply all samples share that location.
   */
  getTopFunctions(limit = 20, startTs?: number, endTs?: number): TraceSampleAggregate[] {
    this.ensureOpen();
    this.flush();

    const hasWindow = typeof startTs === 'number' && typeof endTs === 'number';
    const stmt = this.db.prepare(`
      SELECT
        function_name,
        SUM(self_time) AS self_time,
        SUM(aggregate_time) AS aggregate_time,
        COUNT(*) AS sample_count,
        script_id,
        url,
        line_number,
        column_number
      FROM samples
      WHERE function_name IS NOT NULL
      ${hasWindow ? 'AND timestamp >= ? AND timestamp <= ?' : ''}
      GROUP BY function_name
      ORDER BY self_time DESC, aggregate_time DESC, function_name ASC
      LIMIT ?
    `);

    const rows = hasWindow
      ? (stmt.all(startTs, endTs, limit) as Array<Record<string, unknown>>)
      : (stmt.all(limit) as Array<Record<string, unknown>>);
    return rows.map(mapSampleAggregateRow);
  }

  getConsoleLogsByTimeRange(
    start: number,
    end: number,
    timeDomain: 'wall' | 'monotonic' = 'wall',
    limit = 100,
  ): TraceConsoleLog[] {
    this.ensureOpen();
    this.flush();

    const timeExpr =
      timeDomain === 'monotonic' ? 'COALESCE(monotonic_time, timestamp)' : 'timestamp';
    const stmt = this.db.prepare(`
      SELECT *
      FROM console_logs
      WHERE ${timeExpr} >= ? AND ${timeExpr} <= ?
      ORDER BY ${timeExpr} ASC, id ASC
      LIMIT ?
    `);

    return (stmt.all(start, end, limit) as Array<Record<string, unknown>>).map(mapConsoleLogRow);
  }

  getExceptionsByTimeRange(
    start: number,
    end: number,
    timeDomain: 'wall' | 'monotonic' = 'wall',
    limit = 100,
  ): TraceException[] {
    this.ensureOpen();
    this.flush();

    const timeExpr =
      timeDomain === 'monotonic' ? 'COALESCE(monotonic_time, timestamp)' : 'timestamp';
    const stmt = this.db.prepare(`
      SELECT *
      FROM exceptions
      WHERE ${timeExpr} >= ? AND ${timeExpr} <= ?
      ORDER BY ${timeExpr} ASC, id ASC
      LIMIT ?
    `);

    return (stmt.all(start, end, limit) as Array<Record<string, unknown>>).map(mapExceptionRow);
  }

  getMemoryDeltasByAddress(address: string): MemoryDelta[] {
    this.ensureOpen();
    this.flush();

    const stmt = this.db.prepare(`
      SELECT id, timestamp, address, old_value, new_value, size, value_type
      FROM memory_deltas
      WHERE address = ?
      ORDER BY timestamp ASC
    `);

    return (stmt.all(address) as Array<Record<string, unknown>>).map((row) => ({
      id: row['id'] as number,
      timestamp: row['timestamp'] as number,
      address: row['address'] as string,
      oldValue: row['old_value'] as string,
      newValue: row['new_value'] as string,
      size: row['size'] as number,
      valueType: row['value_type'] as string,
    }));
  }

  getHeapSnapshots(): HeapSnapshotRecord[] {
    this.ensureOpen();

    const stmt = this.db.prepare(`
      SELECT id, timestamp, snapshot_data, summary
      FROM heap_snapshots
      ORDER BY timestamp ASC
    `);

    return (stmt.all() as Array<Record<string, unknown>>).map((row) => ({
      id: row['id'] as number,
      timestamp: row['timestamp'] as number,
      snapshotData: row['snapshot_data'] as Buffer,
      summary: row['summary'] as string,
    }));
  }

  getMetadata(): Record<string, string> {
    this.ensureOpen();

    const stmt = this.db.prepare('SELECT key, value FROM metadata');
    const rows = stmt.all() as Array<{ key: string; value: string }>;

    const result: Record<string, string> = {};
    for (const row of rows) {
      result[row.key] = row.value;
    }
    return result;
  }

  // ── Lifecycle ──

  /**
   * Delete oldest rows from every append-only table so each holds at most
   * `maxRows` rows (RAM audit #5: recording a long session plus multiple
   * snapshots previously grew the DB linearly with no DELETE/prune at all).
   *
   * The delete uses a MAX(id) window rather than an OFFSET subquery: `id` is the
   * INTEGER PRIMARY KEY (rowid), so `MAX(id)` is an O(1) probe and the range
   * delete only walks the pruned prefix. Because ids are never reused
   * (AUTOINCREMENT), gaps from earlier prunes mean at MOST `maxRows` rows are
   * retained — never more — which is exactly the invariant we want.
   *
   * @returns the total number of rows removed across all tables.
   */
  prune(): number {
    this.ensureOpen();
    if (this.maxRows <= 0) return 0;

    let removed = 0;
    if (this.hasPendingWrites()) {
      removed += this.flushAndCountPruned();
    }
    return removed + this.pruneAllTransaction();
  }

  private hasPendingWrites(): boolean {
    return (
      this.eventBuffer.length > 0 ||
      this.memoryBuffer.length > 0 ||
      this.networkChunkBuffer.length > 0 ||
      this.sampleBuffer.length > 0 ||
      this.consoleLogBuffer.length > 0 ||
      this.exceptionBuffer.length > 0 ||
      this.networkResourceBuffer.size > 0
    );
  }

  private flushAndCountPruned(): number {
    const pruned = this.flushTransaction();
    this.eventBuffer = [];
    this.memoryBuffer = [];
    this.networkChunkBuffer = [];
    this.sampleBuffer = [];
    this.consoleLogBuffer = [];
    this.exceptionBuffer = [];
    this.networkResourceBuffer.clear();
    return pruned;
  }

  private writeBufferedRows(): number {
    let removed = 0;
    if (this.eventBuffer.length > 0) {
      this.writeEventBuffer();
      removed += this.pruneTable('events');
    }
    if (this.memoryBuffer.length > 0) {
      this.writeMemoryBuffer();
      removed += this.pruneTable('memory_deltas');
    }
    if (this.networkChunkBuffer.length > 0) {
      this.writeNetworkChunkBuffer();
      removed += this.pruneTable('network_chunks');
    }
    if (this.sampleBuffer.length > 0) {
      this.writeSampleBuffer();
      removed += this.pruneTable('samples');
    }
    if (this.consoleLogBuffer.length > 0) {
      this.writeConsoleLogBuffer();
      removed += this.pruneTable('console_logs');
    }
    if (this.exceptionBuffer.length > 0) {
      this.writeExceptionBuffer();
      removed += this.pruneTable('exceptions');
    }
    if (this.networkResourceBuffer.size > 0) {
      this.writeNetworkResourceBuffer();
    }
    return removed;
  }

  private writeEventBuffer(): void {
    for (const event of this.eventBuffer) {
      this.insertEventStmt.run(
        event.timestamp,
        event.category,
        event.eventType,
        event.data,
        event.scriptId,
        event.lineNumber,
        event.wallTime ?? null,
        event.monotonicTime ?? null,
        event.requestId ?? null,
        event.sequence ?? null,
      );
    }
  }

  private writeMemoryBuffer(): void {
    for (const delta of this.memoryBuffer) {
      this.insertDeltaStmt.run(
        delta.timestamp,
        delta.address,
        delta.oldValue,
        delta.newValue,
        delta.size,
        delta.valueType,
      );
    }
  }

  private writeNetworkChunkBuffer(): void {
    for (const chunk of this.networkChunkBuffer) {
      this.insertNetworkChunkStmt.run(
        chunk.requestId,
        chunk.sequence,
        chunk.timestamp,
        chunk.monotonicTime,
        chunk.dataLength,
        chunk.encodedDataLength,
        chunk.chunkData,
        chunk.chunkIsBase64 ? 1 : 0,
      );
    }
  }

  private writeSampleBuffer(): void {
    for (const sample of this.sampleBuffer) {
      this.insertSampleStmt.run(
        sample.timestamp,
        sample.selfTime,
        sample.aggregateTime,
        sample.functionName,
        sample.scriptId,
        sample.url,
        sample.lineNumber,
        sample.columnNumber,
      );
    }
  }

  private writeConsoleLogBuffer(): void {
    for (const log of this.consoleLogBuffer) {
      this.insertConsoleLogStmt.run(
        log.timestamp,
        log.wallTime,
        log.monotonicTime,
        log.level,
        log.text,
        log.args,
        log.stackTrace,
        log.scriptId,
        log.lineNumber,
        log.columnNumber,
        log.executionContextId,
      );
    }
  }

  private writeExceptionBuffer(): void {
    for (const exception of this.exceptionBuffer) {
      this.insertExceptionStmt.run(
        exception.timestamp,
        exception.wallTime,
        exception.monotonicTime,
        exception.text,
        exception.exceptionId,
        exception.url,
        exception.scriptId,
        exception.lineNumber,
        exception.columnNumber,
        exception.description,
        exception.stackTrace,
        exception.executionContextId,
      );
    }
  }

  private writeNetworkResourceBuffer(): void {
    for (const resource of this.networkResourceBuffer.values()) {
      this.upsertNetworkResourceStmt.run(
        resource.requestId,
        resource.url,
        resource.method,
        resource.resourceType,
        resource.requestHeaders,
        resource.requestPostData,
        resource.status,
        resource.statusText,
        resource.responseHeaders,
        resource.mimeType,
        resource.protocol,
        resource.remoteAddress,
        resource.fromDiskCache ? 1 : 0,
        resource.fromServiceWorker ? 1 : 0,
        resource.startedWallTime,
        resource.responseWallTime,
        resource.finishedWallTime,
        resource.startedMonotonicTime,
        resource.responseMonotonicTime,
        resource.finishedMonotonicTime,
        resource.encodedDataLength,
        resource.receivedDataLength,
        resource.receivedEncodedDataLength,
        resource.chunkCount,
        resource.streamingEnabled ? 1 : 0,
        resource.streamingSupported === null ? null : resource.streamingSupported ? 1 : 0,
        resource.streamingError,
        resource.bodyCaptureState,
        resource.bodyInline,
        resource.bodyArtifactPath,
        resource.bodyBase64Encoded ? 1 : 0,
        resource.bodySize,
        resource.bodyTruncated ? 1 : 0,
        resource.bodyError,
        resource.failed ? 1 : 0,
        resource.errorText,
      );
    }
  }

  private pruneTable(table: PrunedTable): number {
    if (this.maxRows <= 0) return 0;
    const stmt = this.pruneStmts.get(table);
    if (!stmt) return 0;
    return stmt.run(this.maxRows).changes;
  }

  close(): void {
    if (this.closed) return;
    // Release the native handle even if the final flush/prune fails (disk full,
    // SQLITE_BUSY): otherwise the SQLite file stays open and `closed` stays
    // false.
    try {
      this.flush();
    } finally {
      this.db.close();
      this.closed = true;
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private fromSqliteBoolean(value: unknown): boolean {
    return value === 1 || value === true;
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error('TraceDB is closed');
    }
  }

  private executeReadQuery(sql: string, params: readonly unknown[]): TraceQueryResult {
    this.ensureOpen();
    // Typed reads all flush buffered rows first; raw query()/queryWithParams()
    // must do the same or they can silently miss not-yet-persisted events.
    this.flush();

    if (WRITE_SQL_PATTERN.test(sql)) {
      throw new Error(
        `Write operations are not allowed in trace queries. Rejected SQL: ${sql.slice(0, 100)}`,
      );
    }

    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params) as Record<string, unknown>[];

    if (rows.length === 0) {
      const columns = stmt.columns().map((column: { name: string }) => column.name);
      return { columns, rows: [], rowCount: 0 };
    }

    const columns = Object.keys(rows[0]!);
    return {
      columns,
      rows: rows.map((row) => columns.map((column) => row[column])),
      rowCount: rows.length,
    };
  }
}
