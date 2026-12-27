import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { getProjectRoot } from '@utils/outputPaths';

const fsSpies = vi.hoisted(() => ({
  statCalls: 0,
  readdirCalls: 0,
  delayReaddirMs: 0,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: vi.fn((...args: Parameters<typeof actual.stat>) => {
      fsSpies.statCalls += 1;
      return actual.stat(...args);
    }),
    readdir: vi.fn(async (...args: Parameters<typeof actual.readdir>) => {
      fsSpies.readdirCalls += 1;
      if (fsSpies.delayReaddirMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, fsSpies.delayReaddirMs));
      }
      return actual.readdir(...args);
    }),
  };
});

import { enforceOffloadDirectoryQuota, sanitizeForCache } from '@utils/sanitizeForCache';
import { LargeDataOffloader } from '@server/ToolResponseOffloader';
import type { DetailedDataManager } from '@utils/DetailedDataManager';

function createDetailManager(): DetailedDataManager {
  return {
    store: vi.fn(() => 'detail_opt08'),
    cache: new Map([['detail_opt08', { size: 1024 }]]),
  } as unknown as DetailedDataManager;
}

describe('OPT-08 single-flight offload quota and stat-storm elimination', () => {
  const createdDirs: string[] = [];

  async function makeOffloadDir(suffix: string): Promise<string> {
    const dir = join(
      getProjectRoot(),
      'artifacts',
      `offloaded-opt08-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await mkdir(dir, { recursive: true });
    createdDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    fsSpies.statCalls = 0;
    fsSpies.readdirCalls = 0;
    fsSpies.delayReaddirMs = 0;
    vi.clearAllMocks();
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('prunes timestamp-prefixed offload files in oldest-first order with zero fs.stat() calls', async () => {
    const dir = await makeOffloadDir('prefix-only');
    const names = [
      'offload-2026-01-01_00-00-01-aaaaaaaa.txt',
      'offload-2026-01-01_00-00-02-bbbbbbbb.txt',
      'offload-2026-01-01_00-00-03-cccccccc.txt',
      'offload-2026-01-01_00-00-04-dddddddd.txt',
      'offload-2026-01-01_00-00-05-eeeeeeee.txt',
    ];
    await Promise.all(names.map((name) => writeFile(join(dir, name), name, 'utf8')));

    fsSpies.statCalls = 0;
    const removed = await enforceOffloadDirectoryQuota(dir, 2);

    expect(removed).toBe(3);
    expect(fsSpies.statCalls).toBe(0);
    expect((await readdir(dir)).toSorted()).toEqual([
      'offload-2026-01-01_00-00-04-dddddddd.txt',
      'offload-2026-01-01_00-00-05-eeeeeeee.txt',
    ]);
  });

  it('only falls back to fs.stat() for non-timestamped files in mixed directories', async () => {
    const dir = await makeOffloadDir('mixed');
    await writeFile(join(dir, 'offload-2026-06-01_00-00-01-aaaaaaaa.txt'), 'a', 'utf8');
    await writeFile(join(dir, 'offload-2026-06-01_00-00-02-bbbbbbbb.txt'), 'b', 'utf8');
    const legacyPath = join(dir, 'legacy-oldest.txt');
    await writeFile(legacyPath, 'legacy', 'utf8');
    const oldDate = new Date('2025-01-01T00:00:00Z');
    await utimes(legacyPath, oldDate, oldDate);

    fsSpies.statCalls = 0;
    const removed = await enforceOffloadDirectoryQuota(dir, 2);

    expect(removed).toBe(1);
    // Exactly 1 stat() for legacy-oldest.txt; 0 for the two timestamp-prefixed files.
    expect(fsSpies.statCalls).toBe(1);
    expect((await readdir(dir)).toSorted()).toEqual([
      'offload-2026-06-01_00-00-01-aaaaaaaa.txt',
      'offload-2026-06-01_00-00-02-bbbbbbbb.txt',
    ]);
  });

  it('enforces quota once per sanitizeForCache multi-field batch instead of once per file', async () => {
    const dir = await makeOffloadDir('batch-sanitize');
    const payload = {
      f1: 'A'.repeat(200),
      f2: 'B'.repeat(200),
      f3: 'C'.repeat(200),
      f4: 'D'.repeat(200),
      f5: 'E'.repeat(200),
      f6: 'F'.repeat(200),
    };

    fsSpies.readdirCalls = 0;
    await sanitizeForCache(payload, { outputDir: dir, threshold: 50, maxFiles: 10 });

    // Exactly 1 readdir for the entire 6-file batch (previously 6).
    expect(fsSpies.readdirCalls).toBe(1);
  });

  it('protects all new files until concurrent quota sweeps finish', async () => {
    const dir = await makeOffloadDir('overlap');
    const a = join(dir, 'offload-2026-01-01_00-00-01-11111111.txt');
    const b = join(dir, 'offload-2026-01-01_00-00-02-22222222.txt');
    await Promise.all([writeFile(a, 'a'), writeFile(b, 'b')]);
    fsSpies.delayReaddirMs = 10;
    await Promise.all([
      enforceOffloadDirectoryQuota(relative(process.cwd(), dir), 1, a),
      enforceOffloadDirectoryQuota(dir, 1, new Set([relative(process.cwd(), b)])),
    ]);
    expect(await readdir(dir)).toHaveLength(2);
    await enforceOffloadDirectoryQuota(dir, 1);
    expect(await readdir(dir)).toHaveLength(1);
  });

  it('coalesces concurrent enforceOffloadDirectoryQuota calls per directory (single-flight)', async () => {
    const dir = await makeOffloadDir('single-flight');
    const names = [
      'offload-2026-01-01_00-00-01-11111111.txt',
      'offload-2026-01-01_00-00-02-22222222.txt',
      'offload-2026-01-01_00-00-03-33333333.txt',
      'offload-2026-01-01_00-00-04-44444444.txt',
      'offload-2026-01-01_00-00-05-55555555.txt',
    ];
    await Promise.all(names.map((name) => writeFile(join(dir, name), name, 'utf8')));

    fsSpies.readdirCalls = 0;
    fsSpies.delayReaddirMs = 30;
    // 10 concurrent calls coalesce to at most 2 sweeps (initial + 1 coalesced follow-up),
    // never 10 parallel sweeps.
    await Promise.all(Array.from({ length: 10 }, () => enforceOffloadDirectoryQuota(dir, 2)));

    expect(fsSpies.readdirCalls).toBeLessThanOrEqual(2);
    expect(await readdir(dir)).toHaveLength(2);
  });

  it('enforces quota once per LargeDataOffloader.offload multi-entry batch', async () => {
    const dir = await makeOffloadDir('batch-offloader');
    const offloader = new LargeDataOffloader(createDetailManager(), {
      detailThreshold: 0,
      fileThreshold: 10,
      outputDir: dir,
      maxOffloadFiles: 10,
    });

    const response = {
      content: [
        { type: 'text' as const, text: 'RAW-1-' + 'x'.repeat(50) },
        { type: 'text' as const, text: 'RAW-2-' + 'y'.repeat(50) },
        { type: 'text' as const, text: 'RAW-3-' + 'z'.repeat(50) },
        { type: 'text' as const, text: 'RAW-4-' + 'w'.repeat(50) },
      ],
    };

    fsSpies.readdirCalls = 0;
    await offloader.offload('test_tool', response);

    // Exactly 1 quota readdir for all 4 offloaded entries (previously 4).
    expect(fsSpies.readdirCalls).toBe(1);
    expect(await stat(dir)).toBeDefined();
  });
});
