import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { TaskMessage } from '@modules/worker/types';
import { TaskType } from '@modules/worker/types';

type Listener = (payload: unknown) => void;

const workerState = vi.hoisted(() => {
  class WorkerMock {
    public readonly script: string;
    public readonly options: Record<string, unknown>;
    public listeners = new Map<string, Listener[]>();
    public postMessage = vi.fn();
    public terminate = vi.fn(async () => 0);
    public removeAllListeners = vi.fn((event?: string) => {
      if (event) {
        this.listeners.delete(event);
      } else {
        this.listeners.clear();
      }
      return this;
    });

    constructor(script: string, options: Record<string, unknown>) {
      this.script = script;
      this.options = options;
    }

    on(event: string, callback: Listener) {
      const callbacks = this.listeners.get(event) ?? [];
      callbacks.push(callback);
      this.listeners.set(event, callbacks);
      return this;
    }

    emit(event: string, payload?: unknown) {
      const callbacks = this.listeners.get(event) ?? [];
      callbacks.forEach((callback) => callback(payload));
    }
  }

  return {
    instances: [] as WorkerMock[],
    WorkerMock,
  };
});

vi.mock('node:worker_threads', () => {
  class WorkerCtor {
    private readonly inner: InstanceType<typeof workerState.WorkerMock>;

    public postMessage: ReturnType<typeof vi.fn>;
    public terminate: ReturnType<typeof vi.fn>;
    public removeAllListeners: ReturnType<typeof vi.fn>;

    constructor(script: string, options: Record<string, unknown>) {
      this.inner = new workerState.WorkerMock(script, options);
      workerState.instances.push(this.inner);
      this.postMessage = this.inner.postMessage;
      this.terminate = this.inner.terminate;
      this.removeAllListeners = this.inner.removeAllListeners;
    }

    on(event: string, callback: Listener) {
      this.inner.on(event, callback);
      return this;
    }
  }

  return {
    Worker: WorkerCtor,
  };
});

import { WorkerPool } from '@modules/worker/WorkerPool';

function makeTask(id: string, type: TaskType = TaskType.FfiCall): TaskMessage {
  return { type, id, payload: {} };
}

describe('WorkerPool', () => {
  beforeEach(() => {
    workerState.instances.length = 0;
    vi.useFakeTimers();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('should spawn the configured number of workers', () => {
    const pool = new WorkerPool(
      { poolSize: 3, maxQueueSize: 10, defaultTimeout: 5000, healthCheckInterval: 0 },
      () => 'test-worker.js',
    );

    expect(workerState.instances).toHaveLength(3);
    expect(pool.getStats().workerCount).toBe(3);
    expect(pool.getStats().activeTasks).toBe(0);
  });

  it('should default pool size to Math.max(2, cpus - 1) when not specified', () => {
    const pool = new WorkerPool(
      { maxQueueSize: 10, defaultTimeout: 5000, healthCheckInterval: 0 },
      () => 'test-worker.js',
    );

    const expected = Math.max(2, require('node:os').cpus().length - 1);
    expect(pool.getStats().workerCount).toBe(expected);
  });

  it('should throw if poolSize is invalid', () => {
    expect(
      () =>
        new WorkerPool(
          { poolSize: 0, maxQueueSize: 10, defaultTimeout: 5000, healthCheckInterval: 0 },
          () => 'test-worker.js',
        ),
    ).toThrow('poolSize must be a positive integer');
  });

  it('should throw if maxQueueSize is negative', () => {
    expect(
      () =>
        new WorkerPool(
          { poolSize: 2, maxQueueSize: -1, defaultTimeout: 5000, healthCheckInterval: 0 },
          () => 'test-worker.js',
        ),
    ).toThrow('maxQueueSize must be a non-negative integer');
  });

  it('should submit tasks to idle workers', async () => {
    const pool = new WorkerPool(
      { poolSize: 2, maxQueueSize: 10, defaultTimeout: 5000, healthCheckInterval: 0 },
      () => 'test-worker.js',
    );

    const promise = pool.submit(makeTask('task-1'));

    expect(pool.getStats().activeTasks).toBe(1);

    // Simulate worker response
    const worker = workerState.instances[0];
    expect(worker).toBeDefined();
    worker!.emit('message', { id: 'task-1', success: true, data: { result: 'ok' } });

    await expect(promise).resolves.toEqual({ result: 'ok' });
    expect(pool.getStats().totalCompleted).toBe(1);
  });

  it('should reject tasks when worker returns error', async () => {
    const pool = new WorkerPool(
      { poolSize: 1, maxQueueSize: 10, defaultTimeout: 5000, healthCheckInterval: 0 },
      () => 'test-worker.js',
    );

    const promise = pool.submit(makeTask('task-1'));

    const worker = workerState.instances[0];
    expect(worker).toBeDefined();
    worker!.emit('message', { id: 'task-1', success: false, error: 'worker failed' });

    await expect(promise).rejects.toThrow('worker failed');
    expect(pool.getStats().totalFailed).toBe(1);
  });

  it('should queue tasks when all workers are busy', async () => {
    const pool = new WorkerPool(
      { poolSize: 1, maxQueueSize: 10, defaultTimeout: 5000, healthCheckInterval: 0 },
      () => 'test-worker.js',
    );

    const promise1 = pool.submit(makeTask('task-1'));
    void pool.submit(makeTask('task-2'));

    expect(pool.getStats().activeTasks).toBe(1);
    expect(pool.getStats().queuedTasks).toBe(1);

    // Complete first task
    const worker = workerState.instances[0];
    expect(worker).toBeDefined();
    worker!.emit('message', { id: 'task-1', success: true, data: 'done' });

    await expect(promise1).resolves.toBe('done');
    // Second task should now be dispatched
    expect(pool.getStats().activeTasks).toBe(1);
  });

  it('should reject tasks when pool is full', async () => {
    const pool = new WorkerPool(
      { poolSize: 1, maxQueueSize: 2, defaultTimeout: 5000, healthCheckInterval: 0 },
      () => 'test-worker.js',
    );

    // 1 active + 1 queued = 2 (at limit)
    pool.submit(makeTask('task-1'));
    pool.submit(makeTask('task-2'));

    // Next task should be rejected
    await expect(pool.submit(makeTask('task-3'))).rejects.toThrow('Queue full');
  });

  it('should reject tasks when pool is shutting down', async () => {
    const pool = new WorkerPool(
      { poolSize: 1, maxQueueSize: 10, defaultTimeout: 5000, healthCheckInterval: 0 },
      () => 'test-worker.js',
    );

    // Start shutdown
    const shutdownPromise = pool.shutdown(100);

    await expect(pool.submit(makeTask('task-1'))).rejects.toThrow('shutting down');

    await shutdownPromise;
  });

  it('should drain queue on shutdown', async () => {
    const pool = new WorkerPool(
      { poolSize: 1, maxQueueSize: 10, defaultTimeout: 100, healthCheckInterval: 0 },
      () => 'test-worker.js',
    );

    const promise1 = pool.submit(makeTask('task-1'));
    const promise2 = pool.submit(makeTask('task-2'));

    // Attach error handlers to prevent unhandled rejection warnings
    void promise1.catch(() => {});
    void promise2.catch(() => {});

    // Advance timers to trigger timeout on active task
    await vi.advanceTimersByTimeAsync(200);

    await expect(promise1).rejects.toThrow('timed out');
    await expect(promise2).rejects.toThrow('timed out');

    // Now shutdown should be fast (no active tasks)
    await pool.shutdown(100);

    // Small delay to let any lingering timers settle
    await vi.advanceTimersByTimeAsync(50);
  });

  it('should report accurate stats', () => {
    const pool = new WorkerPool(
      { poolSize: 2, maxQueueSize: 10, defaultTimeout: 5000, healthCheckInterval: 0 },
      () => 'test-worker.js',
    );

    pool.submit(makeTask('task-1'));
    pool.submit(makeTask('task-2'));
    pool.submit(makeTask('task-3'));

    const stats = pool.getStats();
    expect(stats.workerCount).toBe(2);
    expect(stats.activeTasks).toBe(2);
    expect(stats.queuedTasks).toBe(1);
    expect(stats.totalCompleted).toBe(0);
  });

  it('retires and terminates a timed-out worker and dispatches queued work to a fresh worker', async () => {
    const pool = new WorkerPool(
      { poolSize: 1, maxQueueSize: 10, defaultTimeout: 100, healthCheckInterval: 0 },
      () => 'test-worker.js',
    );

    const firstWorker = workerState.instances.at(0);
    expect(firstWorker).toBeDefined();

    const p1 = pool.submit(makeTask('task-timeout'));
    const p2 = pool.submit(makeTask('task-followup'));
    void p1.catch(() => undefined);

    await vi.advanceTimersByTimeAsync(100);
    await expect(p1).rejects.toThrow('Worker task task-timeout timed out');

    expect(firstWorker?.terminate).toHaveBeenCalledTimes(1);
    expect(pool.idleWorkers).not.toContain(firstWorker);
    expect(workerState.instances).toHaveLength(2);

    const replacementWorker = workerState.instances.at(1);
    expect(replacementWorker).toBeDefined();
    expect(replacementWorker?.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'task-followup' }),
    );
    expect(pool.idleWorkers).toHaveLength(0);

    replacementWorker?.emit('message', {
      id: 'task-followup',
      success: true,
      data: 'healthy-result',
    });
    await expect(p2).resolves.toBe('healthy-result');
    expect(pool.healthCheck()).toBe('healthy');
    await pool.shutdown(50);
  });

  it('retires and terminates an errored worker instead of returning it to idleWorkers', async () => {
    const pool = new WorkerPool(
      { poolSize: 1, maxQueueSize: 10, defaultTimeout: 5000, healthCheckInterval: 0 },
      () => 'test-worker.js',
    );

    const firstWorker = workerState.instances.at(0);
    expect(firstWorker).toBeDefined();

    const p1 = pool.submit(makeTask('task-err'));
    const p2 = pool.submit(makeTask('task-after-err'));
    void p1.catch(() => undefined);

    firstWorker?.emit('error', new Error('uncaught worker crash'));
    await expect(p1).rejects.toThrow('uncaught worker crash');

    expect(firstWorker?.terminate).toHaveBeenCalledTimes(1);
    expect(pool.idleWorkers).toHaveLength(0);
    expect(workerState.instances).toHaveLength(2);

    const replacementWorker = workerState.instances.at(1);
    replacementWorker?.emit('message', { id: 'task-after-err', success: true, data: 42 });
    await expect(p2).resolves.toBe(42);
    expect(pool.healthCheck()).toBe('healthy');
    await pool.shutdown(50);
  });

  it('resumes queued task dispatch when a busy worker exits unexpectedly', async () => {
    const pool = new WorkerPool(
      { poolSize: 1, maxQueueSize: 10, defaultTimeout: 5000, healthCheckInterval: 0 },
      () => 'test-worker.js',
    );

    const firstWorker = workerState.instances.at(0);
    expect(firstWorker).toBeDefined();

    const p1 = pool.submit(makeTask('task-exit'));
    const p2 = pool.submit(makeTask('task-queued'));
    void p1.catch(() => undefined);

    firstWorker?.emit('exit', 1);
    await expect(p1).rejects.toThrow('exited unexpectedly');

    expect(workerState.instances).toHaveLength(2);
    const replacementWorker = workerState.instances.at(1);
    expect(replacementWorker?.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'task-queued' }),
    );

    replacementWorker?.emit('message', { id: 'task-queued', success: true, data: 'recovered' });
    await expect(p2).resolves.toBe('recovered');
    await pool.shutdown(50);
  });

  it('unrefs the healthCheckTimer so it does not keep the event loop alive', async () => {
    const unrefSpy = vi.fn();
    const fakeTimer = { unref: unrefSpy } as unknown as ReturnType<typeof setInterval>;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(fakeTimer);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {});

    const pool = new WorkerPool(
      { poolSize: 1, maxQueueSize: 10, defaultTimeout: 5000, healthCheckInterval: 250 },
      () => 'test-worker.js',
    );

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(unrefSpy).toHaveBeenCalledTimes(1);

    await pool.shutdown(50);
    expect(clearIntervalSpy).toHaveBeenCalledWith(fakeTimer);
  });
});
