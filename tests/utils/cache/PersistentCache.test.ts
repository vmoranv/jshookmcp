import { describe, it, expect, afterEach, vi } from 'vitest';
import { PersistentCache } from '@utils/cache/PersistentCache';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, rmSync } from 'node:fs';

describe('PersistentCache', () => {
  const testDbPath = join(tmpdir(), `jshook-test-cache-${Date.now()}.db`);

  const cleanup = () => {
    try {
      if (existsSync(testDbPath)) {
        rmSync(testDbPath, { force: true });
      }
      // Clean up WAL files
      if (existsSync(testDbPath + '-wal')) {
        rmSync(testDbPath + '-wal', { force: true });
      }
      if (existsSync(testDbPath + '-shm')) {
        rmSync(testDbPath + '-shm', { force: true });
      }
    } catch {
      // Ignore cleanup errors
    }
  };

  afterEach(async () => {
    cleanup();
  });

  describe('constructor', () => {
    it('should create cache with default options', () => {
      const cache = new PersistentCache();
      expect(cache).toBeInstanceOf(PersistentCache);
    });

    it('should accept custom options', () => {
      const cache = new PersistentCache({
        name: 'test-cache',
        dbPath: testDbPath,
        defaultTTL: 60000,
        enabled: true,
      });
      expect(cache).toBeInstanceOf(PersistentCache);
    });

    it('should default to disabled when enabled is false', () => {
      const cache = new PersistentCache({ enabled: false });
      expect(cache.isReady()).toBe(false);
    });
  });

  describe('init', () => {
    it('should initialize the database', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'init-test' });
      await cache.init();
      expect(cache.isReady()).toBe(true);
      await cache.close();
    });

    it('creates a missing parent directory for the db file (cross-platform)', async () => {
      // Nested path whose parent directory does not exist. On Windows the old
      // lastIndexOf('/') dir split returned '' for backslash paths, so the
      // directory was never created and init degraded to a silent no-op cache.
      const nestedDir = join(tmpdir(), `jshook-test-cache-nested-${Date.now()}`);
      const nestedDb = join(nestedDir, 'sub', 'cache.db');
      try {
        const cache = new PersistentCache({ dbPath: nestedDb, name: 'nested-dir-test' });
        await cache.init();
        expect(cache.isReady()).toBe(true);

        await cache.set('nested-key', { ok: true });
        expect(await cache.get<{ ok: boolean }>('nested-key')).toEqual({ ok: true });

        await cache.close();
      } finally {
        rmSync(nestedDir, { recursive: true, force: true });
      }
    });

    it('should be idempotent', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'idempotent-test' });
      await cache.init();
      const firstReady = cache.isReady();
      await cache.init();
      const secondReady = cache.isReady();
      expect(firstReady).toBe(secondReady);
      await cache.close();
    });

    it('should not initialize when disabled', async () => {
      const cache = new PersistentCache({ enabled: false, dbPath: testDbPath });
      await cache.init();
      expect(cache.isReady()).toBe(false);
    });
  });

  describe('set and get', () => {
    it('should set and retrieve a value', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'set-get-test' });
      await cache.init();

      const testValue = { foo: 'bar', count: 42 };
      await cache.set('test-key', testValue);

      const retrieved = await cache.get<typeof testValue>('test-key');
      expect(retrieved).toEqual(testValue);

      await cache.close();
    });

    it('should return null for non-existent key', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'nonexistent-test' });
      await cache.init();

      const result = await cache.get('non-existent-key');
      expect(result).toBeNull();

      await cache.close();
    });

    it('should handle different value types', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'types-test' });
      await cache.init();

      await cache.set('string', 'hello');
      await cache.set('number', 123);
      await cache.set('boolean', true);
      await cache.set('array', [1, 2, 3]);
      await cache.set('object', { nested: { value: 'deep' } });
      await cache.set('null', null);

      expect(await cache.get<string>('string')).toBe('hello');
      expect(await cache.get<number>('number')).toBe(123);
      expect(await cache.get<boolean>('boolean')).toBe(true);
      expect(await cache.get<number[]>('array')).toEqual([1, 2, 3]);
      expect(await cache.get<{ nested: { value: string } }>('object')).toEqual({
        nested: { value: 'deep' },
      });
      expect(await cache.get('null')).toBeNull();

      await cache.close();
    });

    it('should respect custom TTL on get', async () => {
      const cache = new PersistentCache({
        dbPath: testDbPath,
        name: 'ttl-test',
        defaultTTL: 100000,
      });
      await cache.init();

      await cache.set('short-ttl-key', 'value', 100); // 100ms TTL

      // Should be available immediately
      const immediate = await cache.get('short-ttl-key', 50);
      expect(immediate).toBe('value');

      // Wait for TTL to expire
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Should expire when checking with original TTL requirement
      const expired = await cache.get('short-ttl-key', 100);
      expect(expired).toBeNull();

      await cache.close();
    });
  });

  describe('delete', () => {
    it('should delete an existing key', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'delete-test' });
      await cache.init();

      await cache.set('to-delete', 'value');
      expect(await cache.get('to-delete')).toBe('value');

      const deleted = await cache.delete('to-delete');
      expect(deleted).toBe(true);
      expect(await cache.get('to-delete')).toBeNull();

      await cache.close();
    });

    it('should return false for non-existent key', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'delete-missing-test' });
      await cache.init();

      const result = await cache.delete('non-existent');
      expect(result).toBe(false);

      await cache.close();
    });
  });

  describe('clear', () => {
    it('should remove all entries', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'clear-test' });
      await cache.init();

      await cache.set('key1', 'value1');
      await cache.set('key2', 'value2');
      await cache.set('key3', 'value3');

      expect(await cache.get('key1')).toBe('value1');
      expect(await cache.get('key2')).toBe('value2');
      expect(await cache.get('key3')).toBe('value3');

      await cache.clear();

      expect(await cache.get('key1')).toBeNull();
      expect(await cache.get('key2')).toBeNull();
      expect(await cache.get('key3')).toBeNull();

      await cache.close();
    });
  });

  describe('cleanup', () => {
    it('should remove expired entries', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'cleanup-test' });
      await cache.init();

      // Add entry with very short TTL
      await cache.set('expires-soon', 'value', 50);
      await cache.set('permanent', 'forever', 1000000);

      // Wait for first entry to expire
      await new Promise((resolve) => setTimeout(resolve, 100));

      const cleaned = await cache.cleanup();
      expect(cleaned).toBeGreaterThanOrEqual(1);

      expect(await cache.get('expires-soon')).toBeNull();
      expect(await cache.get('permanent')).toBe('forever');

      await cache.close();
    });

    it('should return 0 when no entries are expired', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'cleanup-none-test' });
      await cache.init();

      await cache.set('long-ttl', 'value', 1000000);

      const cleaned = await cache.cleanup();
      expect(cleaned).toBe(0);

      await cache.close();
    });
  });

  describe('getStats', () => {
    it('counts UTF-8 bytes when upgrading a cache created before valueBytes', async () => {
      const { default: Database } = await import('better-sqlite3');
      const legacy = new Database(testDbPath);
      const value = JSON.stringify({ value: '文档' });
      try {
        legacy.exec(`CREATE TABLE cache_entries (
          key TEXT PRIMARY KEY, value TEXT NOT NULL, expiresAt INTEGER NOT NULL,
          createdAt INTEGER NOT NULL, accessCount INTEGER DEFAULT 0, lastAccessedAt INTEGER DEFAULT 0
        )`);
        legacy
          .prepare(
            'INSERT INTO cache_entries (key, value, expiresAt, createdAt) VALUES (?, ?, ?, ?)',
          )
          .run('legacy', value, Date.now() + 60000, Date.now());
      } finally {
        legacy.close();
      }
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'legacy-bytes' });
      await cache.init();
      try {
        expect((await cache.getStats()).size).toBe(Buffer.byteLength(value));
      } finally {
        await cache.close();
      }
    });

    it('should return statistics', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'stats-test' });
      await cache.init();

      await cache.set('stat1', 'value1');
      await cache.set('stat2', 'value2');
      await cache.get('stat1'); // Generate a hit
      await cache.get('nonexistent'); // Generate a miss

      const stats = await cache.getStats();
      expect(stats.entries).toBeGreaterThanOrEqual(2);
      expect(stats.size).toBeGreaterThan(0);
      expect(stats.hits).toBeGreaterThanOrEqual(1);
      expect(stats.misses).toBeGreaterThanOrEqual(1);
      expect(stats.hitRate).toBeGreaterThan(0);
      expect(stats.ttl).toBe(24 * 60 * 60 * 1000); // Default TTL

      await cache.close();
    });

    it('should return zero stats when disabled', async () => {
      const cache = new PersistentCache({ enabled: false });
      const stats = await cache.getStats();
      expect(stats.entries).toBe(0);
      expect(stats.size).toBe(0);
      expect(stats.hits).toBe(0);
      expect(stats.misses).toBe(0);
      expect(stats.hitRate).toBe(0);
    });
  });

  describe('close', () => {
    it('should close the database connection', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'close-test' });
      await cache.init();
      expect(cache.isReady()).toBe(true);

      await cache.close();
      expect(cache.isReady()).toBe(false);
    });

    it('should handle multiple close calls gracefully', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'multi-close-test' });
      await cache.init();
      await cache.close();
      await cache.close(); // Should not throw
    });
  });

  describe('corrupted entries', () => {
    it('discards a corrupted JSON entry and removes the poison row', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'corrupt-test' });
      await cache.init();

      // Simulate a torn write / manual DB edit: row exists, value is not JSON.
      (
        cache as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }
      ).db
        .prepare(
          'INSERT OR REPLACE INTO cache_entries (key, value, expiresAt, createdAt) VALUES (?, ?, ?, ?)',
        )
        .run('corrupt-key', '{not valid json', Date.now() + 60_000, Date.now());

      expect(await cache.get('corrupt-key')).toBeNull();
      // Poison row is deleted — a second get is a clean miss, not another error.
      expect(await cache.has('corrupt-key')).toBe(false);
      expect(await cache.get('corrupt-key')).toBeNull();
      await cache.close();
    });

    it('discards an entry that is not in the wrapped __cached format', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'unwrap-test' });
      await cache.init();

      // Raw JSON without the { __cached: true, data } wrapper (external write).
      (
        cache as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }
      ).db
        .prepare(
          'INSERT OR REPLACE INTO cache_entries (key, value, expiresAt, createdAt) VALUES (?, ?, ?, ?)',
        )
        .run('raw-key', JSON.stringify({ hello: 'world' }), Date.now() + 60_000, Date.now());

      expect(await cache.get('raw-key')).toBeNull();
      expect(await cache.has('raw-key')).toBe(false);
      await cache.close();
    });
  });

  describe('disabled cache behavior', () => {
    it('should return null from get when disabled', async () => {
      const cache = new PersistentCache({ enabled: false });
      const result = await cache.get('any-key');
      expect(result).toBeNull();
    });

    it('should return false from set when disabled', async () => {
      const cache = new PersistentCache({ enabled: false });
      const result = await cache.set('key', 'value');
      expect(result).toBe(false);
    });

    it('should return false from delete when disabled', async () => {
      const cache = new PersistentCache({ enabled: false });
      const result = await cache.delete('key');
      expect(result).toBe(false);
    });

    it('should be no-op for clear when disabled', async () => {
      const cache = new PersistentCache({ enabled: false });
      await cache.clear(); // Should not throw
    });

    it('should return 0 from cleanup when disabled', async () => {
      const cache = new PersistentCache({ enabled: false });
      const result = await cache.cleanup();
      expect(result).toBe(0);
    });
  });

  describe('prepared statement caching and batched access stats', () => {
    it.each(['flush', 'set', 'delete', 'clear'])(
      'keeps pending hits when %s fails temporarily',
      async (operation) => {
        const cache = new PersistentCache({ dbPath: testDbPath, name: 'retry' });
        await cache.init();
        const db = (cache as unknown as { db: import('better-sqlite3').Database }).db;
        try {
          await cache.set('key', 'before');
          expect(await cache.get('key')).toBe('before');
          db.pragma('query_only = ON');
          if (operation === 'flush') cache.flushAccessStats();
          if (operation === 'set') expect(await cache.set('key', 'after')).toBe(false);
          if (operation === 'delete') expect(await cache.delete('key')).toBe(false);
          if (operation === 'clear') await cache.clear();
          db.pragma('query_only = OFF');
          cache.flushAccessStats();
          cache.flushAccessStats();
          expect(
            db.prepare('SELECT accessCount FROM cache_entries WHERE key = ?').get('key'),
          ).toEqual({ accessCount: 1 });
        } finally {
          await cache.close();
        }
      },
    );

    it('sets busy_timeout, reuses cached prepared statements, and batches read-hit access stats', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'perf-test' });
      await cache.init();

      const rawDb = (
        cache as unknown as {
          db: {
            prepare: (sql: string) => { get: (...args: unknown[]) => unknown };
            pragma: (sql: string, opts?: { simple?: boolean }) => unknown;
          };
        }
      ).db;

      expect(rawDb.pragma('busy_timeout', { simple: true })).toBe(5000);

      const prepareSpy = vi.spyOn(rawDb, 'prepare');
      await cache.set('hot-key', { payload: 'abc' });
      expect(await cache.has('hot-key')).toBe(true);
      expect(await cache.get('hot-key')).toEqual({ payload: 'abc' });
      expect(await cache.get('hot-key')).toEqual({ payload: 'abc' });
      expect(await cache.get('hot-key')).toEqual({ payload: 'abc' });
      const stats = await cache.getStats();
      expect(stats.entries).toBe(1);
      expect(stats.size).toBeGreaterThan(0);

      // No fresh db.prepare() calls should occur on hot-path operations.
      expect(prepareSpy).not.toHaveBeenCalled();

      // Before flush, accessCount in SQLite is still 0 (no write-on-read amplification).
      prepareSpy.mockRestore();
      const beforeFlush = rawDb
        .prepare('SELECT accessCount FROM cache_entries WHERE key = ?')
        .get('hot-key') as { accessCount: number };
      expect(beforeFlush.accessCount).toBe(0);

      // Explicit flush persists all 3 batched read hits in one transaction.
      cache.flushAccessStats();
      const afterFlush = rawDb
        .prepare('SELECT accessCount FROM cache_entries WHERE key = ?')
        .get('hot-key') as { accessCount: number };
      expect(afterFlush.accessCount).toBe(3);

      // Another read hit flushed automatically on close().
      expect(await cache.get('hot-key')).toEqual({ payload: 'abc' });
      await cache.close();

      // Re-open to verify close() persisted the buffered accessCount delta.
      const reopened = new PersistentCache({ dbPath: testDbPath, name: 'perf-reopen' });
      await reopened.init();
      const reopenedDb = (
        reopened as unknown as {
          db: { prepare: (sql: string) => { get: (...args: unknown[]) => unknown } };
        }
      ).db;
      const afterClose = reopenedDb
        .prepare('SELECT accessCount FROM cache_entries WHERE key = ?')
        .get('hot-key') as { accessCount: number };
      expect(afterClose.accessCount).toBe(4);
      await reopened.close();
    });

    it('uses passive WAL checkpoint during cleanup', async () => {
      const cache = new PersistentCache({ dbPath: testDbPath, name: 'wal-passive-test' });
      await cache.init();

      const rawDb = (cache as unknown as { db: { pragma: (sql: string) => unknown } }).db;
      const pragmaSpy = vi.spyOn(rawDb, 'pragma');

      await cache.set('short', 'v', 20);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const removed = await cache.cleanup();
      expect(removed).toBe(1);
      expect(pragmaSpy).toHaveBeenCalledWith('wal_checkpoint(PASSIVE)');

      await cache.close();
    });
  });
});
