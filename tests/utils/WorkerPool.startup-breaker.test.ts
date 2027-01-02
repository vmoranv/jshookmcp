import { afterEach, describe, expect, it, vi } from 'vitest';

const workerMocks = vi.hoisted(() => ({
  createdCount: 0,
}));

vi.mock('node:worker_threads', () => {
  class CrashingWorker {
    private readonly listeners = new Map<string, Array<(payload?: unknown) => void>>();
    postMessage = vi.fn();
    terminate = vi.fn(async () => 0);
    removeAllListeners = vi.fn(() => {
      this.listeners.clear();
      return this;
    });

    constructor() {
      workerMocks.createdCount += 1;
      queueMicrotask(() => {
        for (const fn of this.listeners.get('error') ?? []) fn(new Error('boot failure'));
        for (const fn of this.listeners.get('exit') ?? []) fn(1);
      });
    }

    on(event: string, listener: (payload?: unknown) => void): this {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }
  }
  return { Worker: CrashingWorker };
});

import { WorkerPool } from '@utils/WorkerPool';

describe('utils/WorkerPool startup crash-loop circuit breaker', () => {
  afterEach(() => {
    workerMocks.createdCount = 0;
  });

  it('trips circuit breaker and rejects queued jobs instead of respawning forever', async () => {
    const pool = new WorkerPool<{ x: number }, number>({
      workerScript: 'virtual-worker.js',
      minWorkers: 1,
      maxWorkers: 2,
      maxStartupFailures: 3,
      idleTimeoutMs: 5_000,
    });

    await expect(pool.submit({ x: 1 })).rejects.toThrow(/startup circuit breaker|boot failure/i);
    expect(workerMocks.createdCount).toBeLessThanOrEqual(4);
    await pool.close();
  });
});
