import { afterEach, describe, expect, it, vi } from 'vitest';

const fsState = vi.hoisted(() => ({
  writes: [] as string[],
  firstWriteStarted: () => undefined as void,
  releaseFirstWrite: () => undefined as void,
  writeCount: 0,
}));

vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn(async () => undefined),
  readFile: vi.fn(async () => {
    const err = new Error('ENOENT') as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  }),
  writeFile: vi.fn(async (_path: string, data: string) => {
    fsState.writeCount += 1;
    fsState.writes.push(data);
    if (fsState.writeCount === 1) {
      fsState.firstWriteStarted();
      await new Promise<void>((resolve) => {
        fsState.releaseFirstWrite = resolve;
      });
    }
  }),
  rename: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
}));

import {
  RuntimeSnapshotScheduler,
  type SnapshotSource,
} from '@server/persistence/RuntimeSnapshotScheduler';

describe('RuntimeSnapshotScheduler dirty-generation race protection', () => {
  afterEach(() => {
    fsState.writes.length = 0;
    fsState.writeCount = 0;
  });

  it('catches up when only the source sequence changes during a write', async () => {
    let version = 1;
    let dirty = true;
    const started = new Promise<void>((resolve) => {
      fsState.firstWriteStarted = resolve;
    });
    const scheduler = new RuntimeSnapshotScheduler();
    scheduler.register('/virtual/seq.json', {
      isPersistDirty: () => dirty,
      exportSnapshot: () => ({ version }),
      restoreSnapshot: () => undefined,
      markPersisted: () => {
        dirty = false;
      },
      getSnapshotSeq: () => version,
    });
    const flush = scheduler.flushAll();
    await started;
    version++;
    fsState.releaseFirstWrite();
    await flush;
    scheduler.dispose();
    expect(dirty).toBe(false);
    expect(fsState.writes.at(-1)).toBe('{"version":2}');
  });
  it('does not clear dirty state when a mutation lands mid-write and catches up on flushAll()', async () => {
    let version = 1;
    let dirty = true;
    let markPersistedCalls = 0;

    const source: SnapshotSource = {
      isPersistDirty: () => dirty,
      exportSnapshot: () => ({ version }),
      restoreSnapshot: () => undefined,
      markPersisted: () => {
        markPersistedCalls += 1;
        dirty = false;
      },
      getSnapshotSeq: () => version,
    };

    const firstWriteEntered = new Promise<void>((resolve) => {
      fsState.firstWriteStarted = resolve;
    });

    const scheduler = new RuntimeSnapshotScheduler({ debounceMs: 5_000, periodicMs: 60_000 });
    scheduler.register('/virtual/state.json', source);

    const inFlightFlush = scheduler.flushAll();
    await firstWriteEntered;

    // Mutate source while write #1 (version 1) is still in flight
    version = 2;
    dirty = true;
    scheduler.notifyDirty();

    const shutdownFlush = scheduler.flushAll();
    fsState.releaseFirstWrite();
    await Promise.all([inFlightFlush, shutdownFlush]);

    expect(fsState.writes.map((w) => JSON.parse(w) as { version: number })).toEqual([
      { version: 1 },
      { version: 2 },
    ]);
    expect(dirty).toBe(false);
    expect(markPersistedCalls).toBe(1);
    scheduler.dispose();
  });
});
