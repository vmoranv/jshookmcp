/**
 * Global concurrency limiters for different resource categories.
 * Prevents OOM and event-loop starvation under heavy load.
 *
 * Usage:
 *   import { ioLimit, cpuLimit, cdpLimit } from '@utils/concurrency';
 *   const result = await ioLimit(() => runExternalTool(...));
 */
import { readEnvInteger } from '@src/config/environment';

// Lightweight p-limit compatible concurrency limiter

type LimitFunction = <T>(fn: () => Promise<T> | T) => Promise<T>;

/** Default concurrency per resource category. */
const IO_CONCURRENCY_DEFAULT = 4;
const CPU_CONCURRENCY_DEFAULT = 2;
const CDP_CONCURRENCY_DEFAULT = 2;

/**
 * Default cap on *waiting* callers per limiter. It must stay above the largest
 * single fan-out in the repo: `NativeMemoryManager.scanMemory` maps one
 * `cpuLimit()` call per readable memory region with no region cap, and a large
 * process can exceed a few thousand regions — a lower default would start
 * rejecting regions that queue successfully today. 65_536 keeps that caller
 * working while still bounding a pathological burst; the queue itself is now
 * O(1) to drain, so a large cap costs only memory. Overridable via
 * JSHOOK_MAX_QUEUE.
 */
const DEFAULT_MAX_QUEUE = 65_536;

/** Rejection thrown when a limiter's wait queue is already at capacity. */
class ConcurrencyQueueFullError extends Error {
  readonly code = 'CONCURRENCY_QUEUE_FULL';

  constructor(maxQueue: number) {
    super(`Concurrency limiter queue is full (${maxQueue} waiting)`);
    this.name = 'ConcurrencyQueueFullError';
  }
}

function pLimit(concurrency: number, maxQueue: number = Number.POSITIVE_INFINITY): LimitFunction {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError('concurrency must be an integer >= 1');
  }

  let activeCount = 0;
  // Head cursor instead of Array.shift(): shift() is O(n) per dispatch, which
  // made a full drain of N queued callers O(N^2). The array is reset once the
  // cursor catches up, so FIFO order is preserved exactly.
  const queue: Array<() => void> = [];
  let head = 0;

  function next(): void {
    if (head < queue.length && activeCount < concurrency) {
      activeCount++;
      const resolve = queue[head]!;
      head++;
      if (head === queue.length) {
        queue.length = 0;
        head = 0;
      }
      resolve();
    }
  }

  function run<T>(fn: () => Promise<T> | T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const execute = async () => {
        try {
          const result = await fn();
          resolve(result);
        } catch (err) {
          reject(err);
        } finally {
          activeCount--;
          next();
        }
      };

      if (activeCount < concurrency) {
        activeCount++;
        void execute();
        return;
      }

      // Bounded backpressure: reject rather than enqueue without limit.
      if (queue.length - head >= maxQueue) {
        reject(new ConcurrencyQueueFullError(maxQueue));
        return;
      }
      queue.push(() => {
        void execute();
      });
    });
  }

  return run;
}

const MAX_QUEUE = readEnvInteger('JSHOOK_MAX_QUEUE', DEFAULT_MAX_QUEUE, { min: 1 });

/** External CLI calls, HAR export, large file I/O */
export const ioLimit = pLimit(
  readEnvInteger(
    'JSHOOK_IO_CONCURRENCY',
    readEnvInteger('jshook_IO_CONCURRENCY', IO_CONCURRENCY_DEFAULT, { min: 1 }),
    { min: 1 },
  ),
  MAX_QUEUE,
);

/** CPU-heavy: AST parsing, deobfuscation, binary decoding */
export const cpuLimit = pLimit(
  readEnvInteger(
    'JSHOOK_CPU_CONCURRENCY',
    readEnvInteger('jshook_CPU_CONCURRENCY', CPU_CONCURRENCY_DEFAULT, { min: 1 }),
    { min: 1 },
  ),
  MAX_QUEUE,
);

/** CDP-heavy: heap snapshots, traces, profiling */
export const cdpLimit = pLimit(
  readEnvInteger(
    'JSHOOK_CDP_CONCURRENCY',
    readEnvInteger('jshook_CDP_CONCURRENCY', CDP_CONCURRENCY_DEFAULT, { min: 1 }),
    { min: 1 },
  ),
  MAX_QUEUE,
);
