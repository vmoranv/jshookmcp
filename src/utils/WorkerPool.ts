import { Worker, type ResourceLimits } from 'node:worker_threads';
import { ProcessRegistry } from '@utils/ProcessRegistry';
import {
  WORKER_POOL_MIN_WORKERS,
  WORKER_POOL_MAX_WORKERS,
  WORKER_POOL_IDLE_TIMEOUT_MS,
  WORKER_POOL_JOB_TIMEOUT_MS,
} from '@src/constants';

export interface WorkerPoolOptions {
  name?: string;
  workerScript: string;
  minWorkers?: number;
  maxWorkers?: number;
  idleTimeoutMs?: number;
  maxQueueSize?: number;
  maxStartupFailures?: number;
  resourceLimits?: ResourceLimits;
}

interface WorkerJob<TPayload, TResult> {
  id: number;
  payload: TPayload;
  timeoutMs: number;
  resolve: (value: TResult) => void;
  reject: (error: Error) => void;
}

interface ActiveWorkerJob<TPayload, TResult> extends WorkerJob<TPayload, TResult> {
  workerId: number;
  timeoutHandle: ReturnType<typeof setTimeout> | null;
}

interface WorkerResponseEnvelope<TResult> {
  jobId: number;
  ok: boolean;
  result?: TResult;
  error?: string;
}

interface PooledWorker {
  id: number;
  worker: Worker;
  busy: boolean;
  activeJobId: number | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  completedJobs: number;
  startupFailureRecorded: boolean;
}

const DEFAULT_MIN_WORKERS = WORKER_POOL_MIN_WORKERS;
const DEFAULT_MAX_WORKERS = WORKER_POOL_MAX_WORKERS;
const DEFAULT_IDLE_TIMEOUT_MS = WORKER_POOL_IDLE_TIMEOUT_MS;
const DEFAULT_JOB_TIMEOUT_MS = WORKER_POOL_JOB_TIMEOUT_MS;
/** Default maximum number of waiting jobs allowed in a pool queue. */
const DEFAULT_MAX_QUEUE_SIZE = 4096;
/** Consecutive zero-completion worker crashes before tripping startup circuit breaker. */
const DEFAULT_MAX_STARTUP_FAILURES = 3;

/**
 * Generic worker pool with bounded queue, startup-crash circuit breaker,
 * unref'd idle eviction timers, and graceful shutdown.
 */
export class WorkerPool<TPayload extends Record<string, unknown>, TResult> {
  private readonly name: string;
  private readonly workerScript: string;
  private readonly minWorkers: number;
  private readonly maxWorkers: number;
  private readonly idleTimeoutMs: number;
  private readonly maxQueueSize: number;
  private readonly maxStartupFailures: number;
  private readonly resourceLimits?: ResourceLimits;

  private readonly workers = new Map<number, PooledWorker>();
  private readonly queuedJobs: WorkerJob<TPayload, TResult>[] = [];
  private readonly activeJobs = new Map<number, ActiveWorkerJob<TPayload, TResult>>();

  private nextWorkerId = 1;
  private nextJobId = 1;
  private closed = false;
  private consecutiveStartupFailures = 0;
  private startupCircuitBroken = false;

  constructor(options: WorkerPoolOptions) {
    this.name = options.name ?? 'worker-pool';
    this.workerScript = options.workerScript;
    this.minWorkers = options.minWorkers ?? DEFAULT_MIN_WORKERS;
    this.maxWorkers = options.maxWorkers ?? DEFAULT_MAX_WORKERS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
    this.maxStartupFailures = options.maxStartupFailures ?? DEFAULT_MAX_STARTUP_FAILURES;
    this.resourceLimits = options.resourceLimits;

    if (!this.workerScript || this.workerScript.trim().length === 0) {
      throw this.toError('workerScript must be a non-empty string');
    }
    if (!Number.isInteger(this.minWorkers) || this.minWorkers < 0) {
      throw this.toError('minWorkers must be an integer >= 0');
    }
    if (!Number.isInteger(this.maxWorkers) || this.maxWorkers < 1) {
      throw this.toError('maxWorkers must be an integer >= 1');
    }
    if (this.minWorkers > this.maxWorkers) {
      throw this.toError('minWorkers cannot be greater than maxWorkers');
    }
    if (!Number.isInteger(this.maxQueueSize) || this.maxQueueSize < 1) {
      throw this.toError('maxQueueSize must be an integer >= 1');
    }
    if (!Number.isInteger(this.maxStartupFailures) || this.maxStartupFailures < 1) {
      throw this.toError('maxStartupFailures must be an integer >= 1');
    }

    ProcessRegistry.registerNamedPool?.(this.name);
    this.ensureMinWorkers();
  }

  /**
   * Submit a payload for execution on a pooled worker thread.
   *
   * @param payload - Serializable job input sent to the worker.
   * @param timeoutMs - Per-job execution timeout in milliseconds.
   * @returns Promise resolving with the worker's response payload.
   */
  submit(payload: TPayload, timeoutMs = DEFAULT_JOB_TIMEOUT_MS): Promise<TResult> {
    if (this.closed) {
      return Promise.reject(this.toError('pool is closed'));
    }
    if (this.startupCircuitBroken && this.workers.size === 0) {
      return Promise.reject(
        this.toError(
          `worker startup circuit breaker open after ${this.consecutiveStartupFailures} consecutive startup failures`,
        ),
      );
    }
    if (this.queuedJobs.length >= this.maxQueueSize) {
      return Promise.reject(
        this.toError(`worker queue is full (maxQueueSize=${this.maxQueueSize})`),
      );
    }

    return new Promise<TResult>((resolve, reject) => {
      const job: WorkerJob<TPayload, TResult> = {
        id: this.nextJobId++,
        payload,
        timeoutMs,
        resolve,
        reject,
      };
      this.queuedJobs.push(job);
      this.pumpQueue();
    });
  }

  async warmup(count = 1): Promise<void> {
    if (this.closed) return;
    const toSpawn = Math.min(count, this.maxWorkers - this.workers.size);
    for (let i = 0; i < toSpawn; i++) {
      const worker = this.spawnWorker();
      this.armIdleTimer(worker);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    ProcessRegistry.unregisterNamedPool?.(this.name);

    const closeError = this.toError('pool is closed');
    while (this.queuedJobs.length > 0) {
      const job = this.queuedJobs.shift();
      job?.reject(closeError);
    }

    for (const activeJob of this.activeJobs.values()) {
      if (activeJob.timeoutHandle) {
        clearTimeout(activeJob.timeoutHandle);
      }
      activeJob.reject(closeError);
    }
    this.activeJobs.clear();

    const workerIds = Array.from(this.workers.keys());
    await Promise.all(workerIds.map((workerId) => this.terminateWorker(workerId)));
  }

  /**
   * Terminate all idle workers beyond minWorkers, freeing memory immediately
   * instead of waiting for the idle timeout.
   */
  async drainIdle(): Promise<void> {
    if (this.closed) return;
    const toTerminate: number[] = [];
    for (const [id, worker] of this.workers) {
      if (!worker.busy && this.workers.size - toTerminate.length > this.minWorkers) {
        toTerminate.push(id);
      }
    }
    await Promise.all(toTerminate.map((id) => this.terminateWorker(id)));
  }

  private ensureMinWorkers(): void {
    /* v8 ignore next */
    if (this.closed || this.startupCircuitBroken) return;
    while (this.workers.size < this.minWorkers) {
      this.spawnWorker();
    }
  }

  private pumpQueue(): void {
    /* v8 ignore next */
    if (this.closed) return;

    while (this.queuedJobs.length > 0) {
      let worker = this.findIdleWorker();
      if (!worker) {
        if (!this.startupCircuitBroken && this.workers.size < this.maxWorkers) {
          worker = this.spawnWorker();
        } else {
          return;
        }
      }

      const job = this.queuedJobs.shift();
      /* v8 ignore next */
      if (!job) return;
      this.dispatchJob(worker, job);
    }
  }

  private findIdleWorker(): PooledWorker | undefined {
    for (const worker of this.workers.values()) {
      if (!worker.busy) return worker;
    }
    return undefined;
  }

  private spawnWorker(): PooledWorker {
    const id = this.nextWorkerId++;
    const worker = new Worker(this.workerScript, {
      eval: true,
      resourceLimits: this.resourceLimits,
    });
    if (typeof worker.unref === 'function') {
      worker.unref();
    }
    ProcessRegistry.register(worker);

    const pooled: PooledWorker = {
      id,
      worker,
      busy: false,
      activeJobId: null,
      idleTimer: null,
      completedJobs: 0,
      startupFailureRecorded: false,
    };

    worker.on('message', (message: unknown) => this.handleWorkerMessage(id, message));
    worker.on('error', (error: Error) => this.handleWorkerFailure(id, error));
    worker.on('exit', (code: number) => this.handleWorkerExit(id, code));

    this.workers.set(id, pooled);
    return pooled;
  }

  private dispatchJob(worker: PooledWorker, job: WorkerJob<TPayload, TResult>): void {
    worker.busy = true;
    worker.activeJobId = job.id;
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }

    const timeoutHandle = setTimeout(() => {
      this.handleJobTimeout(job.id, job.timeoutMs);
    }, job.timeoutMs);

    this.activeJobs.set(job.id, {
      ...job,
      workerId: worker.id,
      timeoutHandle,
    });

    try {
      worker.worker.postMessage({
        jobId: job.id,
        payload: job.payload,
      });
    } catch (error) {
      const activeJob = this.activeJobs.get(job.id);
      if (activeJob?.timeoutHandle) clearTimeout(activeJob.timeoutHandle);
      this.activeJobs.delete(job.id);
      worker.busy = false;
      worker.activeJobId = null;
      job.reject(this.toError(error instanceof Error ? error.message : String(error)));
      void this.terminateWorker(worker.id).then(() => {
        this.ensureMinWorkers();
        this.pumpQueue();
      });
    }
  }

  private handleWorkerMessage(workerId: number, message: unknown): void {
    const envelope = message as Partial<WorkerResponseEnvelope<TResult>> | null;
    if (!envelope || typeof envelope !== 'object' || typeof envelope.jobId !== 'number') {
      return;
    }

    const activeJob = this.activeJobs.get(envelope.jobId);
    if (!activeJob) return;

    if (activeJob.timeoutHandle) clearTimeout(activeJob.timeoutHandle);
    this.activeJobs.delete(envelope.jobId);

    const worker = this.workers.get(workerId);
    if (worker) {
      worker.completedJobs += 1;
      this.consecutiveStartupFailures = 0;
      this.startupCircuitBroken = false;
      worker.busy = false;
      worker.activeJobId = null;
      this.armIdleTimer(worker);
    }

    if (!envelope.ok) {
      activeJob.reject(this.toError(envelope.error ?? 'worker task failed'));
    } else if (typeof envelope.result === 'undefined') {
      activeJob.reject(this.toError('worker returned empty result'));
    } else {
      activeJob.resolve(envelope.result);
    }

    this.pumpQueue();
  }

  /**
   * Record a worker crash when the thread has never completed any job and trip
   * the circuit breaker once `maxStartupFailures` consecutive startup crashes occur.
   *
   * @param worker - Failing pooled worker entry.
   */
  private recordStartupFailureIfNeeded(worker: PooledWorker): void {
    if (worker.completedJobs > 0 || worker.startupFailureRecorded) {
      return;
    }
    worker.startupFailureRecorded = true;
    this.consecutiveStartupFailures += 1;
    if (this.consecutiveStartupFailures >= this.maxStartupFailures) {
      this.startupCircuitBroken = true;
      if (this.workers.size === 0) {
        this.rejectQueuedOnStartupCircuit();
      }
    }
  }

  /**
   * Drain queued jobs when no live workers remain and the startup circuit breaker is open.
   */
  private rejectQueuedOnStartupCircuit(): void {
    const breakerError = this.toError(
      `worker startup circuit breaker open after ${this.consecutiveStartupFailures} consecutive startup failures`,
    );
    while (this.queuedJobs.length > 0) {
      const job = this.queuedJobs.shift();
      job?.reject(breakerError);
    }
  }

  private handleWorkerFailure(workerId: number, error: Error): void {
    const worker = this.workers.get(workerId);
    /* v8 ignore next */
    if (!worker) return;

    this.recordStartupFailureIfNeeded(worker);

    const activeJobId = worker.activeJobId;
    if (activeJobId !== null) {
      const activeJob = this.activeJobs.get(activeJobId);
      if (activeJob) {
        if (activeJob.timeoutHandle) clearTimeout(activeJob.timeoutHandle);
        this.activeJobs.delete(activeJobId);
        activeJob.reject(this.toError(error.message));
      }
    }

    void this.terminateWorker(workerId).then(() => {
      if (this.startupCircuitBroken && this.workers.size === 0) {
        this.rejectQueuedOnStartupCircuit();
        return;
      }
      this.ensureMinWorkers();
      this.pumpQueue();
    });
  }

  private handleWorkerExit(workerId: number, code: number): void {
    const worker = this.workers.get(workerId);
    /* v8 ignore next */
    if (!worker) return;

    const activeJobId = worker.activeJobId;
    this.workers.delete(workerId);
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    this.recordStartupFailureIfNeeded(worker);

    if (activeJobId !== null) {
      const activeJob = this.activeJobs.get(activeJobId);
      if (activeJob) {
        if (activeJob.timeoutHandle) clearTimeout(activeJob.timeoutHandle);
        this.activeJobs.delete(activeJobId);
        activeJob.reject(this.toError(`worker exited unexpectedly with code ${code}`));
      }
    }

    if (this.startupCircuitBroken && this.workers.size === 0) {
      this.rejectQueuedOnStartupCircuit();
      return;
    }

    this.ensureMinWorkers();
    this.pumpQueue();
  }

  private handleJobTimeout(jobId: number, timeoutMs: number): void {
    const activeJob = this.activeJobs.get(jobId);
    /* v8 ignore next */
    if (!activeJob) return;
    this.activeJobs.delete(jobId);
    activeJob.reject(this.toError(`worker task timed out after ${timeoutMs}ms`));
    void this.terminateWorker(activeJob.workerId).then(() => {
      this.ensureMinWorkers();
      this.pumpQueue();
    });
  }

  private armIdleTimer(worker: PooledWorker): void {
    if (this.idleTimeoutMs <= 0 || this.workers.size <= this.minWorkers) return;
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    worker.idleTimer = setTimeout(() => {
      const current = this.workers.get(worker.id);
      /* v8 ignore next */
      if (!current || current.busy || this.workers.size <= this.minWorkers) return;
      void this.terminateWorker(worker.id);
    }, this.idleTimeoutMs);
    if (typeof (worker.idleTimer as { unref?: () => void }).unref === 'function') {
      worker.idleTimer.unref();
    }
  }

  private async terminateWorker(workerId: number): Promise<void> {
    const worker = this.workers.get(workerId);
    /* v8 ignore next */
    if (!worker) return;
    this.workers.delete(workerId);
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
    // Strip message/error handlers so a terminating worker's late events cannot
    // touch pool state, but KEEP the 'exit' listener: removing it would also
    // strip ProcessRegistry's auto-unregister once('exit') and leak the dead
    // worker inside the registry forever. handleWorkerExit is already a no-op
    // here because this worker is gone from the map.
    worker.worker.removeAllListeners('message');
    worker.worker.removeAllListeners('error');
    ProcessRegistry.unregister(worker.worker);
    try {
      await worker.worker.terminate();
    } catch {
      // Worker already exited or detached — safe to ignore
    }
  }

  private toError(message: string): Error {
    return new Error(`[${this.name}] ${message}`);
  }
}
