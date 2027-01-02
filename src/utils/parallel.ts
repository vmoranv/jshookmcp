import { logger } from '@utils/logger';
import {
  PARALLEL_DEFAULT_CONCURRENCY,
  PARALLEL_DEFAULT_TIMEOUT_MS,
  PARALLEL_DEFAULT_MAX_RETRIES,
  PARALLEL_RETRY_BACKOFF_BASE_MS,
} from '@src/constants';

export interface ParallelOptions {
  maxConcurrency?: number;
  timeout?: number;
  retryOnError?: boolean;
  maxRetries?: number;
}

export interface TaskResult<T> {
  success: boolean;
  data?: T;
  error?: Error;
  duration: number;
}

export async function parallelExecute<T, R>(
  items: T[],
  executor: (item: T, index: number) => Promise<R>,
  options: ParallelOptions = {},
): Promise<TaskResult<R>[]> {
  const {
    maxConcurrency = PARALLEL_DEFAULT_CONCURRENCY,
    timeout = PARALLEL_DEFAULT_TIMEOUT_MS,
    retryOnError = false,
    maxRetries = PARALLEL_DEFAULT_MAX_RETRIES,
  } = options;

  const results: TaskResult<R>[] = [];
  const executing = new Set<Promise<void>>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === undefined) continue;

    const task = (async () => {
      const startTime = Date.now();
      let lastError: Error | undefined;

      for (let attempt = 0; attempt <= (retryOnError ? maxRetries : 0); attempt++) {
        try {
          const result = await new Promise<R>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Task timeout')), timeout);
            // Route the executor through Promise.resolve() so a synchronous throw
            // becomes a rejected promise instead of escaping mid-callback; both
            // settle paths clear the timer, otherwise a sync throw would leak it
            // and keep the event loop (and the process) alive for the full timeout.
            Promise.resolve()
              .then(() => executor(item, i))
              .then(
                (v) => {
                  clearTimeout(timer);
                  resolve(v);
                },
                (e) => {
                  clearTimeout(timer);
                  reject(e);
                },
              );
          });

          results[i] = {
            success: true,
            data: result,
            duration: Date.now() - startTime,
          };
          return;
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
          if (attempt < (retryOnError ? maxRetries : 0)) {
            logger.warn(`Task ${i} failed, retrying (${attempt + 1}/${maxRetries})...`);
            await new Promise((resolve) =>
              setTimeout(resolve, PARALLEL_RETRY_BACKOFF_BASE_MS * (attempt + 1)),
            );
          }
        }
      }

      results[i] = {
        success: false,
        error: lastError,
        duration: Date.now() - startTime,
      };
    })();

    const wrappedTask = task.finally(() => {
      executing.delete(wrappedTask);
    });
    executing.add(wrappedTask);

    if (executing.size >= maxConcurrency) {
      await Promise.race(executing);
    }
  }

  await Promise.all(executing);

  return results;
}

export async function batchProcess<T, R>(
  items: T[],
  executor: (batch: T[]) => Promise<R[]>,
  batchSize: number = 10,
): Promise<R[]> {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`batchProcess: batchSize must be a positive integer (received ${batchSize})`);
  }

  const results: R[] = [];

  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    logger.debug(
      `Processing batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(items.length / batchSize)}`,
    );

    try {
      const batchResults = await executor(batch);
      results.push(...batchResults);
    } catch (error) {
      logger.error(`Batch processing failed at index ${i}`, error);
      throw error;
    }
  }

  return results;
}

/** Head-cursor threshold at which consumed TaskQueue slots are compacted. */
const TASK_QUEUE_COMPACT_THRESHOLD = 1024;

export class TaskQueue<T, R> {
  private queue: Array<
    | {
        item: T;
        resolve: (value: R) => void;
        reject: (error: Error) => void;
      }
    | undefined
  > = [];
  /**
   * Head cursor instead of Array.shift(): shift() is O(n), and add()/every
   * `finally` re-entered process(), so N adds did O(N^2) shifting. The array is
   * reset once the cursor catches up, preserving FIFO order exactly.
   */
  private head = 0;
  private running = 0;
  private maxConcurrency: number;
  private executor: (item: T) => Promise<R>;

  constructor(executor: (item: T) => Promise<R>, maxConcurrency: number = 3) {
    // A zero/negative/non-integer limit makes process() return early forever:
    // every add() promise stays pending with no error surfaced.
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new Error(
        `TaskQueue: maxConcurrency must be a positive integer (received ${maxConcurrency})`,
      );
    }
    this.executor = executor;
    this.maxConcurrency = maxConcurrency;
  }

  async add(item: T): Promise<R> {
    return new Promise((resolve, reject) => {
      this.queue.push({ item, resolve, reject });
      // Start as many tasks as the concurrency limit allows; previously each
      // add() spawned a competing process() that could each shift a task.
      this.pump();
    });
  }

  /**
   * Single drain loop guarded by the `running` counter: it fills every free
   * slot and stops, so re-entrancy from add()/finally cannot double-shift.
   */
  private pump(): void {
    while (this.running < this.maxConcurrency && this.head < this.queue.length) {
      const idx = this.head;
      const task = this.queue.at(idx);
      this.queue.fill(undefined, idx, idx + 1);
      this.head++;
      if (this.head === this.queue.length) {
        this.queue.length = 0;
        this.head = 0;
      } else if (this.head >= TASK_QUEUE_COMPACT_THRESHOLD && this.head * 2 >= this.queue.length) {
        this.queue.splice(0, this.head);
        this.head = 0;
      }
      if (!task) continue;

      this.running++;
      void this.execute(task);
    }
  }

  private async execute(task: {
    item: T;
    resolve: (value: R) => void;
    reject: (error: Error) => void;
  }): Promise<void> {
    try {
      const result = await this.executor(task.item);
      task.resolve(result);
    } catch (error) {
      task.reject(error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.running--;
      this.pump();
    }
  }

  getStatus() {
    return {
      queueLength: this.queue.length - this.head,
      running: this.running,
      maxConcurrency: this.maxConcurrency,
    };
  }

  clear(): void {
    for (let i = this.head; i < this.queue.length; i++) {
      this.queue[i]?.reject(new Error('Queue cleared'));
    }
    this.queue = [];
    this.head = 0;
  }
}

export class RateLimiter {
  private tokens: number;
  private maxTokens: number;
  private refillRate: number;
  private lastRefill: number;

  constructor(maxTokens: number, refillRate: number) {
    // A non-positive refill rate makes acquire() compute Infinity-sized waits
    // and never refill; reject it where the mistake is made.
    if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
      throw new Error(`RateLimiter: maxTokens must be positive (received ${maxTokens})`);
    }
    if (!Number.isFinite(refillRate) || refillRate <= 0) {
      throw new Error(`RateLimiter: refillRate must be positive (received ${refillRate})`);
    }
    this.maxTokens = maxTokens;
    this.tokens = maxTokens;
    this.refillRate = refillRate;
    this.lastRefill = Date.now();
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    const tokensToAdd = elapsed * this.refillRate;

    this.tokens = Math.min(this.maxTokens, this.tokens + tokensToAdd);
    this.lastRefill = now;
  }

  async acquire(tokens: number = 1): Promise<void> {
    // A request larger than the bucket can never be satisfied: the loop would
    // wake every second forever. Reject instead of spinning.
    if (!Number.isFinite(tokens) || tokens <= 0 || tokens > this.maxTokens) {
      throw new Error(
        `RateLimiter: cannot satisfy ${tokens} token(s) (maxTokens=${this.maxTokens})`,
      );
    }

    while (true) {
      this.refill();

      if (this.tokens >= tokens) {
        this.tokens -= tokens;
        return;
      }

      const waitTime = ((tokens - this.tokens) / this.refillRate) * 1000;
      await new Promise((resolve) => setTimeout(resolve, Math.min(waitTime, 1000)));
    }
  }

  getTokens(): number {
    this.refill();
    return this.tokens;
  }
}
