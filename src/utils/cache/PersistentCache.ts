import { dirname, join } from 'node:path';
import { mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { logger } from '@utils/logger';

type SqliteDatabaseCtor = typeof import('better-sqlite3');
type SqliteDatabase = import('better-sqlite3').Database;
type SqliteStatement<
  BindParameters extends unknown[] | Record<string, unknown> = unknown[],
  Result = unknown,
> = import('better-sqlite3').Statement<BindParameters, Result>;

// better-sqlite3 is an optional dependency — load lazily on first init() instead
// of blocking module evaluation with synchronous require().
let cachedDatabaseCtor: SqliteDatabaseCtor | null = null;

export interface PersistentCacheOptions {
  /** Cache name for logging */
  name?: string;
  dbPath?: string;
  /** Default TTL in milliseconds */
  defaultTTL?: number;
  /** Enable/disable cache */
  enabled?: boolean;
}

interface CacheRow {
  value: string; // JSON stringified wrapped value: { __cached: true, data: actualValue }
  expiresAt: number;
}

interface PendingAccessStat {
  delta: number;
  lastAccessedAt: number;
}

interface PreparedStatements {
  has: SqliteStatement<[string, number], { found: number }>;
  getEntry: SqliteStatement<[string, number], CacheRow>;
  set: SqliteStatement<[string, string, number, number, number, number]>;
  deleteByKey: SqliteStatement<[string]>;
  cleanupExpired: SqliteStatement<[number]>;
  updateAccess: SqliteStatement<[number, number, string]>;
  stats: SqliteStatement<[], { entries: number; size: number }>;
  flushAccessTx: (entries: Iterable<[string, PendingAccessStat]>) => void;
}

const ACCESS_FLUSH_INTERVAL_MS = 10_000;
const ACCESS_FLUSH_MAX_BATCH = 500;
const SQLITE_BUSY_TIMEOUT_MS = 5_000;

export class PersistentCache {
  private db: SqliteDatabase | null = null;
  private statements: PreparedStatements | null = null;
  private options: Required<PersistentCacheOptions>;
  private initialized = false;
  /** Shared in-flight initialization so concurrent init() callers await one connection. */
  private initPromise: Promise<void> | null = null;
  private stats = { hits: 0, misses: 0, sets: 0, deletes: 0 };
  /** Pending read-hit access stats flushed periodically and on close(). */
  private readonly pendingAccess = new Map<string, PendingAccessStat>();
  private accessFlushTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: PersistentCacheOptions = {}) {
    this.options = {
      name: options.name ?? 'default',
      dbPath: options.dbPath ?? join(homedir(), '.jshookmcp', 'cache.db'),
      defaultTTL: options.defaultTTL ?? 24 * 60 * 60 * 1000, // 24 hours
      enabled: options.enabled ?? true,
    };
  }

  /**
   * Initialize the database and create tables if needed
   */
  async init(): Promise<void> {
    if (!this.options.enabled) {
      logger.debug(`PersistentCache[${this.options.name}] is disabled`);
      return;
    }

    if (this.initialized) {
      return;
    }

    // Check-then-act would let two concurrent callers both pass the guard and
    // each open a connection to the same DB (the first handle is overwritten
    // and never closed). Share one in-flight promise instead.
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = this.initializeDatabase().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private async initializeDatabase(): Promise<void> {
    try {
      const dbPath = this.resolveDbPath();

      // Ensure directory exists. dirname() is cross-platform: the old
      // lastIndexOf('/') split produced an empty dir on Windows paths
      // (C:\Users\...), so the parent directory was never created and init
      // silently degraded to a no-op cache whenever the default
      // ~/.jshookmcp/ directory did not already exist.
      const dir = dirname(dbPath);
      if (dir && !existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }

      // Dynamically import better-sqlite3 to handle optional dependency
      const DatabaseConstructor = await this.loadDatabase();
      if (!DatabaseConstructor) {
        logger.warn(
          `PersistentCache[${this.options.name}]: better-sqlite3 not available, using no-op cache`,
        );
        return;
      }

      this.db = new DatabaseConstructor(dbPath);
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = NORMAL');
      this.db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      this.db.pragma('temp_store = MEMORY');

      this.createTables();
      this.statements = this.prepareStatements(this.db);
      this.initialized = true;
      logger.info(`PersistentCache[${this.options.name}] initialized at ${dbPath}`);
    } catch (error) {
      logger.error(`Failed to initialize PersistentCache[${this.options.name}]:`, error);
      this.statements = null;
      this.db = null;
      this.initialized = false;
    }
  }

  private async loadDatabase(): Promise<SqliteDatabaseCtor | null> {
    if (cachedDatabaseCtor) {
      return cachedDatabaseCtor;
    }

    try {
      const mod = await import('better-sqlite3');
      cachedDatabaseCtor = (mod.default ?? mod) as SqliteDatabaseCtor;
      return cachedDatabaseCtor;
    } catch {
      return null;
    }
  }

  private resolveDbPath(): string {
    const { dbPath } = this.options;

    if (dbPath.startsWith('/') || /^[A-Z]:\\/i.test(dbPath)) {
      return dbPath;
    }

    return join(homedir(), dbPath);
  }

  private createTables(): void {
    if (!this.db) return;

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cache_entries (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        valueBytes INTEGER NOT NULL DEFAULT 0,
        expiresAt INTEGER NOT NULL,
        createdAt INTEGER NOT NULL,
        accessCount INTEGER DEFAULT 0,
        lastAccessedAt INTEGER DEFAULT 0
      )
    `);

    const columns = this.db.pragma('table_info(cache_entries)') as Array<{ name: string }>;
    if (!columns.some((col) => col.name === 'valueBytes')) {
      this.db.exec('ALTER TABLE cache_entries ADD COLUMN valueBytes INTEGER NOT NULL DEFAULT 0');
      this.db.exec(
        'UPDATE cache_entries SET valueBytes = length(CAST(value AS BLOB)) WHERE valueBytes = 0',
      );
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_expiresAt ON cache_entries(expiresAt)
    `);
  }

  private prepareStatements(db: SqliteDatabase): PreparedStatements {
    const updateAccess = db.prepare<[number, number, string]>(
      'UPDATE cache_entries SET accessCount = accessCount + ?, lastAccessedAt = MAX(lastAccessedAt, ?) WHERE key = ?',
    );
    const flushAccessTx = db.transaction((entries: Iterable<[string, PendingAccessStat]>) => {
      for (const [key, stat] of entries) {
        updateAccess.run(stat.delta, stat.lastAccessedAt, key);
      }
    });

    return {
      has: db.prepare<[string, number], { found: number }>(
        'SELECT 1 as found FROM cache_entries WHERE key = ? AND expiresAt > ? LIMIT 1',
      ),
      getEntry: db.prepare<[string, number], CacheRow>(
        'SELECT value, expiresAt FROM cache_entries WHERE key = ? AND expiresAt > ?',
      ),
      set: db.prepare<[string, string, number, number, number, number]>(`
        INSERT OR REPLACE INTO cache_entries (key, value, valueBytes, expiresAt, createdAt, accessCount, lastAccessedAt)
        VALUES (?, ?, ?, ?, ?, 0, ?)
      `),
      deleteByKey: db.prepare<[string]>('DELETE FROM cache_entries WHERE key = ?'),
      cleanupExpired: db.prepare<[number]>('DELETE FROM cache_entries WHERE expiresAt <= ?'),
      updateAccess,
      stats: db.prepare<[], { entries: number; size: number }>(
        'SELECT COUNT(*) as entries, COALESCE(SUM(valueBytes), 0) as size FROM cache_entries',
      ),
      flushAccessTx,
    };
  }

  private recordPendingAccess(key: string, now: number): void {
    const existing = this.pendingAccess.get(key);
    if (existing) {
      existing.delta += 1;
      existing.lastAccessedAt = now;
    } else {
      // A previous transaction may have failed. Keep the retry batch bounded
      // without attempting another blocking write on each subsequent read.
      if (this.pendingAccess.size >= ACCESS_FLUSH_MAX_BATCH) return;
      this.pendingAccess.set(key, { delta: 1, lastAccessedAt: now });
    }

    if (!existing && this.pendingAccess.size >= ACCESS_FLUSH_MAX_BATCH) {
      this.flushAccessStats();
    } else if (this.accessFlushTimer === null) {
      this.accessFlushTimer = setInterval(() => {
        this.flushAccessStats();
      }, ACCESS_FLUSH_INTERVAL_MS);
      this.accessFlushTimer.unref();
    }
  }

  /**
   * Flush batched read-hit access statistics (`accessCount` and `lastAccessedAt`)
   * into SQLite inside a single transaction. Called automatically on a periodic
   * background timer and during `close()`.
   */
  flushAccessStats(): void {
    if (this.pendingAccess.size === 0 || !this.db || !this.statements || !this.initialized) {
      return;
    }

    try {
      // better-sqlite3 commits synchronously. Retain the batch on rollback for the next tick.
      this.statements.flushAccessTx(this.pendingAccess);
      this.pendingAccess.clear();
    } catch (error) {
      logger.debug(`PersistentCache[${this.options.name}] access-stats flush error:`, error);
    }
  }

  private stopAccessFlushTimer(): void {
    if (this.accessFlushTimer !== null) {
      clearInterval(this.accessFlushTimer);
      this.accessFlushTimer = null;
    }
  }

  /**
   * Check if a key exists in cache (regardless of value, including null)
   * @param key - Cache key
   * @returns true if key exists and is not expired
   */
  async has(key: string): Promise<boolean> {
    if (!this.options.enabled || !this.db || !this.statements || !this.initialized) {
      return false;
    }

    try {
      const now = Date.now();
      const result = this.statements.has.get(key, now);
      return result !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * Get a cached value by key
   * @param key - Cache key
   * @param ttlMs - Optional minimum remaining TTL requirement (entry must have at least this much time left)
   * @returns Cached value or null if not found/expired
   */
  async get<T>(key: string, ttlMs?: number): Promise<T | null> {
    return (await this.getEntry<T>(key, ttlMs)).value;
  }

  /**
   * Atomic hit-aware lookup.
   *
   * `has()` followed by `get()` is two round-trips and a TOCTOU window: the row
   * can disappear between them, which makes callers treat a miss as a cached
   * `null`. This single lookup reports the outcome directly, including a
   * legitimately cached `null` value.
   *
   * Only deserialization failures evict the row. A DB error (closed handle,
   * SQLITE_BUSY, I/O) is reported as a miss but must not delete a valid entry.
   */
  async getEntry<T>(key: string, ttlMs?: number): Promise<{ hit: boolean; value: T | null }> {
    const miss = (): { hit: false; value: null } => {
      this.stats.misses++;
      return { hit: false, value: null };
    };

    if (!this.options.enabled || !this.db || !this.statements || !this.initialized) {
      return miss();
    }

    try {
      const now = Date.now();
      const entry = this.statements.getEntry.get(key, now);

      if (!entry) {
        return miss();
      }

      // Check if custom TTL is provided and entry meets the minimum remaining TTL requirement
      if (ttlMs !== undefined) {
        const remainingTTL = entry.expiresAt - now;
        if (remainingTTL < ttlMs) {
          return miss();
        }
      }

      // Deserialization is the only failure that justifies eviction.
      let wrapped: { __cached?: boolean; data?: T };
      try {
        wrapped = JSON.parse(entry.value) as { __cached?: boolean; data?: T };
      } catch (error) {
        // Corrupted JSON (e.g. torn write or manual DB edit). Delete the poison
        // row so it stops erroring on every read.
        logger.warn(
          `PersistentCache[${this.options.name}] discarding corrupted entry for key "${key}": ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        try {
          this.statements.deleteByKey.run(key);
          this.pendingAccess.delete(key);
        } catch {
          // Deletion failing is not worth surfacing — the next read will retry.
        }
        return miss();
      }

      // Not our wrapped format (e.g. a row written by an external tool or an
      // older cache version). Discard it instead of returning undefined and
      // treating every subsequent read as a "hit" of nothing.
      if (wrapped === null || typeof wrapped !== 'object' || wrapped['__cached'] !== true) {
        logger.warn(
          `PersistentCache[${this.options.name}] discarding entry with unexpected format for key "${key}"`,
        );
        this.statements.deleteByKey.run(key);
        this.pendingAccess.delete(key);
        return miss();
      }

      // Keep read hits strictly read-only on the hot path; batch SQLite access
      // stat writes periodically and on close().
      this.recordPendingAccess(key, now);

      this.stats.hits++;
      return { hit: true, value: wrapped.data as T };
    } catch (error) {
      // Database-level failure (closed handle, SQLITE_BUSY, disk I/O). Do NOT
      // delete the row: a transient error must not turn into permanent cache loss.
      logger.warn(
        `PersistentCache[${this.options.name}] read error for key "${key}": ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return miss();
    }
  }

  /**
   * Set a cache value
   * @param key - Cache key
   * @param value - Value to cache (must be JSON-serializable, including null/undefined)
   * @param ttlMs - TTL in milliseconds (uses default if not provided)
   */
  async set<T>(key: string, value: T, ttlMs?: number): Promise<boolean> {
    if (!this.options.enabled || !this.db || !this.statements || !this.initialized) {
      return false;
    }

    try {
      const now = Date.now();
      const ttl = ttlMs ?? this.options.defaultTTL;
      const expiresAt = now + ttl;

      // Wrap value to distinguish stored null from cache miss
      const wrappedValue = { __cached: true, data: value };
      const serialized = JSON.stringify(wrappedValue);
      const valueBytes = Buffer.byteLength(serialized, 'utf8');

      this.statements.set.run(key, serialized, valueBytes, expiresAt, now, now);
      this.pendingAccess.delete(key);
      this.stats.sets++;

      return true;
    } catch (error) {
      logger.error(`PersistentCache[${this.options.name}] set error:`, error);
      return false;
    }
  }

  /**
   * Delete a cache entry
   * @param key - Cache key
   */
  async delete(key: string): Promise<boolean> {
    if (!this.options.enabled || !this.db || !this.statements || !this.initialized) {
      return false;
    }

    try {
      const result = this.statements.deleteByKey.run(key);
      this.pendingAccess.delete(key);

      if (result.changes > 0) {
        this.stats.deletes++;
        return true;
      }

      return false;
    } catch (error) {
      logger.error(`PersistentCache[${this.options.name}] delete error:`, error);
      return false;
    }
  }

  /**
   * Clear all cache entries
   */
  async clear(): Promise<void> {
    if (!this.options.enabled || !this.db || !this.initialized) {
      return;
    }

    try {
      this.db.exec('DELETE FROM cache_entries');
      this.pendingAccess.clear();
    } catch (error) {
      logger.error(`PersistentCache[${this.options.name}] clear error:`, error);
    }
  }

  /**
   * Clean up expired entries
   * @returns Number of deleted entries
   */
  async cleanup(): Promise<number> {
    if (!this.options.enabled || !this.db || !this.statements || !this.initialized) {
      return 0;
    }

    try {
      const now = Date.now();
      const result = this.statements.cleanupExpired.run(now);
      if (result.changes > 0) {
        // PASSIVE checkpoint reclaims WAL pages without blocking on active
        // concurrent readers or stalling the event loop.
        this.db.pragma('wal_checkpoint(PASSIVE)');
      }
      return result.changes;
    } catch (error) {
      logger.error(`PersistentCache[${this.options.name}] cleanup error:`, error);
      return 0;
    }
  }

  /**
   * Get cache statistics
   */
  async getStats(): Promise<{
    entries: number;
    size: number;
    hits: number;
    misses: number;
    hitRate: number;
    ttl: number;
  }> {
    if (!this.options.enabled || !this.db || !this.statements || !this.initialized) {
      return { entries: 0, size: 0, hits: 0, misses: 0, hitRate: 0, ttl: this.options.defaultTTL };
    }

    try {
      const aggregate = this.statements.stats.get();
      const totalRequests = this.stats.hits + this.stats.misses;
      const hitRate = totalRequests > 0 ? this.stats.hits / totalRequests : 0;

      return {
        entries: aggregate?.entries ?? 0,
        size: aggregate?.size ?? 0,
        hits: this.stats.hits,
        misses: this.stats.misses,
        hitRate,
        ttl: this.options.defaultTTL,
      };
    } catch (error) {
      logger.error(`PersistentCache[${this.options.name}] getStats error:`, error);
      return { entries: 0, size: 0, hits: 0, misses: 0, hitRate: 0, ttl: this.options.defaultTTL };
    }
  }

  /**
   * Close the database connection
   */
  async close(): Promise<void> {
    this.stopAccessFlushTimer();
    if (!this.db) return;

    try {
      this.flushAccessStats();
      this.db.close();
      this.pendingAccess.clear();
      this.statements = null;
      this.db = null;
      this.initialized = false;
      this.initPromise = null;
    } catch (error) {
      logger.error(`PersistentCache[${this.options.name}] close error:`, error);
    }
  }

  /**
   * Check if cache is initialized and ready
   */
  isReady(): boolean {
    return this.options.enabled && this.initialized && this.db !== null;
  }
}
