import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdtemp,
  mkdir,
  readdir,
  rm,
  symlink,
  utimes as setTimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupArtifacts } from '@utils/artifactRetention';

describe('artifactRetention', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'jshook-artifacts-'));
    await mkdir(join(root, 'artifacts', 'har'), { recursive: true });
    await mkdir(join(root, 'screenshots', 'manual'), { recursive: true });
    await mkdir(join(root, 'debugger-sessions'), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('removes files older than retention window', async () => {
    const oldFile = join(root, 'artifacts', 'har', 'old.har');
    await writeFile(oldFile, 'old');
    const oldTime = new Date('2024-01-01T00:00:00.000Z');
    await import('node:fs/promises').then(({ utimes }) => utimes(oldFile, oldTime, oldTime));

    const result = await cleanupArtifacts({
      retentionDays: 1,
      dryRun: false,
      now: new Date('2024-01-10T00:00:00.000Z').getTime(),
      directories: [
        join(root, 'artifacts'),
        join(root, 'screenshots'),
        join(root, 'debugger-sessions'),
      ],
    });

    expect(result.removedFiles).toBe(1);
    expect(result.removedByAge).toBeGreaterThan(0);
  });

  it('trims oldest files when size cap is exceeded', async () => {
    const older = join(root, 'screenshots', 'manual', 'older.png');
    const newer = join(root, 'screenshots', 'manual', 'newer.png');
    await writeFile(older, '1234567890');
    await writeFile(newer, 'abcdefghij');
    const oldTime = new Date('2024-01-01T00:00:00.000Z');
    const newTime = new Date('2024-01-02T00:00:00.000Z');
    const { utimes } = await import('node:fs/promises');
    await utimes(older, oldTime, oldTime);
    await utimes(newer, newTime, newTime);

    const result = await cleanupArtifacts({
      // Isolate the size-cap path: since the a4-06 fix the env default is
      // retentionDays=7, which would also age-remove both files here.
      retentionDays: 0,
      maxTotalBytes: 10,
      dryRun: false,
      directories: [
        join(root, 'artifacts'),
        join(root, 'screenshots'),
        join(root, 'debugger-sessions'),
      ],
    });

    expect(result.removedFiles).toBe(1);
    expect(result.removedBySize).toBeGreaterThan(0);
    expect(result.remainingBytes).toBeLessThanOrEqual(10);
  });

  it('tolerates filesystem access errors gracefully', async () => {
    // Attempting to scan non-existent or restricted paths should return gracefully
    const result = await cleanupArtifacts({
      directories: [join(root, 'non-existent-dir')],
    });
    expect(result.success).toBe(true);
    expect(result.scannedFiles).toBe(0);
  });

  it('computes default directories and runs safely in dry_run mode', async () => {
    const artifacts = await import('@utils/artifacts');
    const outputPaths = await import('@utils/outputPaths');
    const originalScreenshotDir = process.env.MCP_SCREENSHOT_DIR;
    const originalDebuggerDir = process.env.MCP_DEBUGGER_SESSIONS_DIR;

    try {
      process.env.MCP_SCREENSHOT_DIR = join(root, 'screenshots');
      process.env.MCP_DEBUGGER_SESSIONS_DIR = join(root, 'debugger-sessions');
      vi.spyOn(outputPaths, 'getProjectRoot').mockReturnValue(root);
      vi.spyOn(artifacts, 'getArtifactsRoot').mockReturnValue(join(root, 'artifacts'));
      vi.spyOn(artifacts, 'getArtifactDir').mockImplementation((category) =>
        join(root, 'artifacts', category),
      );

      const result = await cleanupArtifacts({
        directories: undefined,
        dryRun: true,
      });
      expect(result.success).toBe(true);
      expect(result.directories.length).toBeGreaterThan(0);
      expect(result.directories).toContain(join(root, 'artifacts'));
      expect(result.directories).toContain(join(root, 'screenshots'));
    } finally {
      if (originalScreenshotDir === undefined) {
        delete process.env.MCP_SCREENSHOT_DIR;
      } else {
        process.env.MCP_SCREENSHOT_DIR = originalScreenshotDir;
      }
      if (originalDebuggerDir === undefined) {
        delete process.env.MCP_DEBUGGER_SESSIONS_DIR;
      } else {
        process.env.MCP_DEBUGGER_SESSIONS_DIR = originalDebuggerDir;
      }
    }
  });

  it('limits cleanup to selected artifact categories', async () => {
    const artifacts = await import('@utils/artifacts');
    const outputPaths = await import('@utils/outputPaths');
    vi.spyOn(outputPaths, 'getProjectRoot').mockReturnValue(root);
    vi.spyOn(artifacts, 'getArtifactDir').mockImplementation((category) =>
      join(root, 'artifacts', category),
    );

    const harFile = join(root, 'artifacts', 'har', 'old.har');
    const traceDir = join(root, 'artifacts', 'traces');
    const traceFile = join(traceDir, 'old.trace');
    await mkdir(traceDir, { recursive: true });
    await writeFile(harFile, 'old har');
    await writeFile(traceFile, 'old trace');
    const oldTime = new Date('2024-01-01T00:00:00.000Z');
    const { stat, utimes } = await import('node:fs/promises');
    await utimes(harFile, oldTime, oldTime);
    await utimes(traceFile, oldTime, oldTime);

    const result = await cleanupArtifacts({
      retentionDays: 1,
      dryRun: false,
      now: new Date('2024-01-10T00:00:00.000Z').getTime(),
      categories: ['har'],
    });

    expect(result.categories).toEqual(['har']);
    expect(result.directories).toEqual([join(root, 'artifacts', 'har')]);
    expect(result.removedFiles).toBe(1);
    await expect(stat(harFile)).rejects.toThrow();
    await expect(stat(traceFile)).resolves.toBeDefined();
  });

  it('keeps pruning cwd debugger sessions when MCP_PROJECT_ROOT is overridden', async () => {
    const artifacts = await import('@utils/artifacts');
    const outputPaths = await import('@utils/outputPaths');
    const originalProjectRoot = process.env.MCP_PROJECT_ROOT;
    const originalScreenshotDir = process.env.MCP_SCREENSHOT_DIR;
    const originalDebuggerDir = process.env.MCP_DEBUGGER_SESSIONS_DIR;
    const cwdRoot = join(root, 'runtime-cwd');
    const projectRoot = join(root, 'project-root');
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwdRoot);

    try {
      process.env.MCP_PROJECT_ROOT = 'custom-root';
      process.env.MCP_SCREENSHOT_DIR = join(projectRoot, 'screenshots');
      process.env.MCP_DEBUGGER_SESSIONS_DIR = join(projectRoot, 'debugger-sessions');
      vi.spyOn(outputPaths, 'getProjectRoot').mockReturnValue(projectRoot);
      vi.spyOn(artifacts, 'getArtifactsRoot').mockReturnValue(join(projectRoot, 'artifacts'));
      vi.spyOn(artifacts, 'getArtifactDir').mockImplementation((category) =>
        join(projectRoot, 'artifacts', category),
      );

      const result = await cleanupArtifacts({
        directories: undefined,
        dryRun: true,
      });

      expect(result.directories).toContain(join(projectRoot, 'debugger-sessions'));
      expect(result.directories).toContain(join(cwdRoot, 'debugger-sessions'));
    } finally {
      cwdSpy.mockRestore();
      if (originalProjectRoot === undefined) {
        delete process.env.MCP_PROJECT_ROOT;
      } else {
        process.env.MCP_PROJECT_ROOT = originalProjectRoot;
      }
      if (originalScreenshotDir === undefined) {
        delete process.env.MCP_SCREENSHOT_DIR;
      } else {
        process.env.MCP_SCREENSHOT_DIR = originalScreenshotDir;
      }
      if (originalDebuggerDir === undefined) {
        delete process.env.MCP_DEBUGGER_SESSIONS_DIR;
      } else {
        process.env.MCP_DEBUGGER_SESSIONS_DIR = originalDebuggerDir;
      }
    }
  });

  describe('prune-decision determinism (walkAndProcess stat batching)', () => {
    async function makeFile(
      dir: string,
      name: string,
      content: string,
      mtime: Date,
    ): Promise<void> {
      const file = join(dir, name);
      await writeFile(file, content);
      await setTimes(file, mtime, mtime);
    }

    async function survivingNames(dir: string): Promise<string[]> {
      return (await readdir(dir)).toSorted();
    }

    it('prunes a deterministic, named set of files from a mixed age+size tree', async () => {
      const dir = join(root, 'mixed');
      const nested = join(dir, 'nested');
      await mkdir(nested, { recursive: true });

      const old = new Date('2024-01-01T00:00:00.000Z');
      const mid = new Date('2024-06-01T00:00:00.000Z');
      const fresh = new Date('2024-06-10T00:00:00.000Z');

      // Age pass: these three are older than the 1-day window → removed by age.
      await makeFile(dir, 'aged-a.bin', 'x'.repeat(100), old);
      await makeFile(dir, 'aged-b.bin', 'x'.repeat(100), old);
      await makeFile(nested, 'aged-c.bin', 'x'.repeat(100), old);
      // Size pass: these four survive the age pass and must be trimmed
      // oldest-first until the total drops under the cap.
      await makeFile(dir, 'size-oldest.bin', 'a'.repeat(400), mid);
      await makeFile(dir, 'size-middle.bin', 'b'.repeat(400), mid);
      await makeFile(nested, 'size-newer.bin', 'c'.repeat(400), fresh);
      await makeFile(dir, 'size-newest.bin', 'd'.repeat(400), fresh);

      const result = await cleanupArtifacts({
        retentionDays: 30,
        maxTotalBytes: 800,
        dryRun: false,
        now: new Date('2024-06-15T00:00:00.000Z').getTime(),
        directories: [dir],
      });

      expect(result.removedByAge).toBe(300);
      expect(result.removedBySize).toBe(800);
      expect(result.removedFiles).toBe(5);
      expect(result.failedRemovals).toBe(0);
      // Pin the exact survivors — not just the count. A batching change that
      // reordered emission would move the size-pass sort tie-break and prune
      // a different file.
      expect(await survivingNames(dir)).toEqual(['nested', 'size-newest.bin']);
      expect(await survivingNames(nested)).toEqual(['size-newer.bin']);
      // Every pruned filename is pinned above by its absence from disk. Do NOT
      // assert on removedSample here: it is filled from concurrent rm
      // completions, so its order AND membership are not deterministic outside
      // dryRun mode.
      expect(result.remainingBytes).toBe(800);
    });

    it('is deterministic across repeated runs when mtimes are identical', async () => {
      const same = new Date('2024-06-01T00:00:00.000Z');
      const names = ['tie-a.bin', 'tie-b.bin', 'tie-c.bin', 'tie-d.bin'];

      const runOnce = async (index: number): Promise<string[]> => {
        // Same directory name every run: removedSample carries the absolute
        // path when root-relative resolution fails, so the name must be stable.
        const dir = join(root, 'ties');
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir, { recursive: true });
        for (const name of names) {
          await makeFile(dir, name, 'z'.repeat(100), same);
        }

        const result = await cleanupArtifacts({
          retentionDays: 0,
          maxTotalBytes: 250,
          dryRun: false,
          now: new Date('2024-06-15T00:00:00.000Z').getTime(),
          directories: [dir],
        });

        expect(result.removedFiles).toBe(2);
        expect(result.failedRemovals).toBe(0);
        const survivors = await survivingNames(dir);
        await rm(dir, { recursive: true, force: true });
        void index;
        return survivors;
      };

      const first = await runOnce(0);
      // 400 bytes under a 250-byte cap: exactly two files go, and which two
      // must not drift between runs on an all-ties mtime.
      expect(first).toHaveLength(2);

      for (let i = 1; i <= 4; i++) {
        expect(await runOnce(i)).toEqual(first);
      }
    });

    it('skips an unreadable file and a removed directory without failing the rest', async () => {
      const dir = join(root, 'partial');
      const vanishedDir = join(dir, 'vanished');
      await mkdir(vanishedDir, { recursive: true });

      const old = new Date('2024-01-01T00:00:00.000Z');
      const fresh = new Date('2024-06-14T00:00:00.000Z');
      await makeFile(dir, 'survivor.bin', 'y'.repeat(50), fresh);
      await makeFile(dir, 'aged.bin', 'x'.repeat(50), old);
      await makeFile(vanishedDir, 'hidden.bin', 'z'.repeat(50), old);
      // The subtree disappears before the walk reaches it: readdir fails and
      // the walk must swallow it instead of rejecting the whole cleanup.
      await rm(vanishedDir, { recursive: true, force: true });

      const result = await cleanupArtifacts({
        retentionDays: 30,
        dryRun: false,
        now: new Date('2024-06-15T00:00:00.000Z').getTime(),
        directories: [dir],
      });

      expect(result.success).toBe(true);
      expect(result.removedFiles).toBe(1);
      expect(result.failedRemovals).toBe(0);
      // The unreadable path contributed nothing and the rest was processed.
      expect(await survivingNames(dir)).toEqual(['survivor.bin']);
    });

    it('skips a symlink in the tree (neither isFile() nor isDirectory())', async () => {
      const dir = join(root, 'links');
      await mkdir(dir, { recursive: true });
      const old = new Date('2024-01-01T00:00:00.000Z');
      await makeFile(dir, 'real.bin', 'x'.repeat(50), old);
      // Dangling target: the dirent is a symlink, so walkAndProcess must skip
      // it entirely rather than stat-through it.
      await symlink(join(dir, 'missing-target'), join(dir, 'link.bin'));

      const result = await cleanupArtifacts({
        retentionDays: 30,
        dryRun: false,
        now: new Date('2024-06-15T00:00:00.000Z').getTime(),
        directories: [dir],
      });

      expect(result.scannedFiles).toBe(1);
      expect(result.removedFiles).toBe(1);
      expect(result.failedRemovals).toBe(0);
      // The link itself must survive — it was never a scan candidate.
      await expect(readdir(dir)).resolves.toContain('link.bin');
    });

    it('dryRun deletes nothing on a tree that would be pruned', async () => {
      const dir = join(root, 'dry-run-tree');
      await mkdir(dir, { recursive: true });
      const old = new Date('2024-01-01T00:00:00.000Z');
      const fresh = new Date('2024-06-10T00:00:00.000Z');
      await makeFile(dir, 'aged.bin', 'x'.repeat(100), old);
      await makeFile(dir, 'big-a.bin', 'a'.repeat(400), fresh);
      await makeFile(dir, 'big-b.bin', 'b'.repeat(400), fresh);

      const result = await cleanupArtifacts({
        retentionDays: 30,
        maxTotalBytes: 500,
        dryRun: true,
        now: new Date('2024-06-15T00:00:00.000Z').getTime(),
        directories: [dir],
      });

      expect(result.dryRun).toBe(true);
      expect(result.removedFiles).toBe(2);
      expect(result.removedByAge).toBe(100);
      expect(result.removedBySize).toBe(400);
      // Nothing was actually deleted.
      expect(await survivingNames(dir)).toEqual(['aged.bin', 'big-a.bin', 'big-b.bin']);
    });

    it('prunes a 100-file directory (over STAT_BATCH_SIZE) identically to an equivalent small tree', async () => {
      const base = new Date('2024-06-01T00:00:00.000Z');

      const build = async (dir: string, count: number): Promise<void> => {
        await mkdir(dir, { recursive: true });
        for (let i = 0; i < count; i++) {
          // Strictly increasing mtimes: no tie, so the expected prune set is
          // fully determined by the oldest-first sort.
          await makeFile(
            dir,
            `f${String(i).padStart(3, '0')}.bin`,
            'x'.repeat(10),
            new Date(base.getTime() + i),
          );
        }
      };

      const bigDir = join(root, 'big');
      const smallDir = join(root, 'small');
      await build(bigDir, 100);
      await build(smallDir, 8);

      // Big tree: 1000 bytes total, cap 400 → the 60 oldest go. 100 files in
      // one directory spans four 32-entry stat batches.
      const big = await cleanupArtifacts({
        retentionDays: 0,
        maxTotalBytes: 400,
        dryRun: false,
        now: new Date('2024-06-15T00:00:00.000Z').getTime(),
        directories: [bigDir],
      });
      // Small tree: 80 bytes total, cap 40 → the 4 oldest go (one batch).
      const small = await cleanupArtifacts({
        retentionDays: 0,
        maxTotalBytes: 40,
        dryRun: false,
        now: new Date('2024-06-15T00:00:00.000Z').getTime(),
        directories: [smallDir],
      });

      expect(big.scannedFiles).toBe(100);
      expect(big.removedFiles).toBe(60);
      expect(big.failedRemovals).toBe(0);
      // removedSample is capped at 20 and filled from concurrent rm
      // completions, so its membership is NOT asserted — the on-disk survivor
      // set below is the deterministic signal that pins the prune choice.
      expect(big.removedSample).toHaveLength(20);
      // The prune decision must be the same oldest-first prefix a single-batch
      // walk produces — batching may not shift which files are chosen.
      expect(await survivingNames(bigDir)).toEqual(
        Array.from({ length: 40 }, (_, i) => `f${String(i + 60).padStart(3, '0')}.bin`),
      );

      expect(small.scannedFiles).toBe(8);
      expect(small.removedFiles).toBe(4);
      expect(small.failedRemovals).toBe(0);
      expect(await survivingNames(smallDir)).toEqual([
        'f004.bin',
        'f005.bin',
        'f006.bin',
        'f007.bin',
      ]);
    });
  });
});

describe('artifactRetention Scheduler', () => {
  it('skips scheduling if interval is 0', async () => {
    const { startArtifactRetentionScheduler } = await import('@utils/artifactRetention');
    process.env.MCP_ARTIFACT_CLEANUP_INTERVAL_MINUTES = '0';
    const stopFn = startArtifactRetentionScheduler();
    expect(stopFn).toBeNull();
  });

  it('spawns and stops interval scheduling bounds correctly', async () => {
    const { startArtifactRetentionScheduler } = await import('@utils/artifactRetention');
    process.env.MCP_ARTIFACT_CLEANUP_INTERVAL_MINUTES = '1';
    const stopFn = startArtifactRetentionScheduler();
    expect(stopFn).toBeDefined();
    if (stopFn) {
      expect(() => stopFn()).not.toThrow();
    }
  });
});
