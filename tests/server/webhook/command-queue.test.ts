import { describe, it, expect, beforeEach, vi } from 'vitest';
import { CommandQueue } from '@src/server/webhook/CommandQueue';

describe('CommandQueue', () => {
  let queue: CommandQueue;

  beforeEach(() => {
    queue = new CommandQueue({ maxRetries: 2, retryDelay: 100, processTimeout: 1000 });
  });

  describe('enqueue', () => {
    it('should add command to queue and return ID', async () => {
      const id = await queue.enqueue({
        endpointId: 'ep-1',
        payload: { action: 'test' },
      });
      expect(id).toBeDefined();
      expect(typeof id).toBe('string');
    });

    it('should emit enqueued event', async () => {
      const events: unknown[] = [];
      queue.on('enqueued', (e) => events.push(e));

      await queue.enqueue({ endpointId: 'ep-1', payload: {} });
      expect(events).toHaveLength(1);
    });
  });

  describe('dequeue', () => {
    it('should return all pending commands', async () => {
      await queue.enqueue({ endpointId: 'ep-1', payload: { a: 1 } });
      await queue.enqueue({ endpointId: 'ep-1', payload: { a: 2 } });

      const pending = await queue.dequeue({ status: 'pending' });
      expect(pending).toHaveLength(2);
    });

    it('should filter by endpointId', async () => {
      await queue.enqueue({ endpointId: 'ep-1', payload: {} });
      await queue.enqueue({ endpointId: 'ep-2', payload: {} });

      const filtered = await queue.dequeue({ endpointId: 'ep-1' });
      expect(filtered).toHaveLength(1);
      // @ts-expect-error
      expect(filtered[0].endpointId).toBe('ep-1');
    });

    it('should return empty array when no matches', async () => {
      const result = await queue.dequeue({ status: 'processed' });
      expect(result).toEqual([]);
    });
  });

  describe('process', () => {
    it('should process command successfully', async () => {
      const id = await queue.enqueue({ endpointId: 'ep-1', payload: { data: 'test' } });

      await queue.process(id, async () => {});
      const entries = await queue.dequeue({ status: 'processed' });
      expect(entries).toHaveLength(1);
    });

    it('should throw if command not found', async () => {
      await expect(queue.process('nonexistent', async () => {})).rejects.toThrow(
        'Command nonexistent not found',
      );
    });

    it('should throw if already processed', async () => {
      const id = await queue.enqueue({ endpointId: 'ep-1', payload: {} });
      await queue.process(id, async () => {});
      await expect(queue.process(id, async () => {})).rejects.toThrow('already processed');
    });

    it('should retry on failure up to maxRetries', async () => {
      const id = await queue.enqueue({ endpointId: 'ep-1', payload: {} });

      await expect(
        queue.process(id, async () => {
          throw new Error('fail');
        }),
      ).rejects.toThrow('fail');
      const entries1 = await queue.dequeue({ status: 'pending' });
      expect(entries1).toHaveLength(1);
      expect(entries1[0]!.retries).toBe(1);

      await expect(
        queue.process(id, async () => {
          throw new Error('fail');
        }),
      ).rejects.toThrow('fail');
      const entries2 = await queue.dequeue({ status: 'failed' });
      expect(entries2).toHaveLength(1);
    });

    it('should timeout on slow handler', async () => {
      const queue2 = new CommandQueue({ processTimeout: 50 });
      const id = await queue2.enqueue({ endpointId: 'ep-1', payload: {} });

      await expect(
        queue2.process(id, async () => {
          await new Promise((r) => setTimeout(r, 200));
        }),
      ).rejects.toThrow('Process timeout');
    });

    it('should emit processed event', async () => {
      const events: unknown[] = [];
      queue.on('processed', (e) => events.push(e));

      const id = await queue.enqueue({ endpointId: 'ep-1', payload: {} });
      await queue.process(id, async () => {});
      expect(events).toHaveLength(1);
    });

    it('should emit retried event on failure with retries remaining', async () => {
      const events: unknown[] = [];
      queue.on('retried', (e) => events.push(e));

      const id = await queue.enqueue({ endpointId: 'ep-1', payload: {} });
      await expect(
        queue.process(id, async () => {
          throw new Error('fail');
        }),
      ).rejects.toThrow();
      expect(events).toHaveLength(1);
    });

    it('should emit failed event when retries exhausted', async () => {
      const events: unknown[] = [];
      queue.on('failed', (e) => events.push(e));

      const id = await queue.enqueue({ endpointId: 'ep-1', payload: {} });
      await expect(
        queue.process(id, async () => {
          throw new Error('fail');
        }),
      ).rejects.toThrow();
      await expect(
        queue.process(id, async () => {
          throw new Error('fail');
        }),
      ).rejects.toThrow();
      expect(events).toHaveLength(1);
    });
  });

  describe('retry', () => {
    it('should re-queue failed command', async () => {
      const id = await queue.enqueue({ endpointId: 'ep-1', payload: {} });

      await expect(
        queue.process(id, async () => {
          throw new Error('fail');
        }),
      ).rejects.toThrow();
      await expect(
        queue.process(id, async () => {
          throw new Error('fail');
        }),
      ).rejects.toThrow();

      await queue.retry(id);
      const entries = await queue.dequeue({ status: 'pending' });
      expect(entries).toHaveLength(1);
      expect(entries[0]!.retries).toBe(0);
      expect(entries[0]!.lastError).toBeUndefined();
    });

    it('should throw if command not found', async () => {
      await expect(queue.retry('nonexistent')).rejects.toThrow('not found');
    });

    it('should throw if command not in failed state', async () => {
      const id = await queue.enqueue({ endpointId: 'ep-1', payload: {} });
      await expect(queue.retry(id)).rejects.toThrow('not in failed state');
    });
  });

  describe('state export/import', () => {
    it('should export and import state correctly', async () => {
      await queue.enqueue({ endpointId: 'ep-1', payload: { key: 'value' } });

      const state = queue.exportState();
      expect(state).toHaveLength(1);

      const queue2 = new CommandQueue();
      queue2.importState(state);
      const entries = await queue2.dequeue({ status: 'pending' });
      expect(entries).toHaveLength(1);
      expect(entries[0]!.payload).toEqual({ key: 'value' });
    });

    it('should handle empty state import', () => {
      const queue2 = new CommandQueue();
      queue2.importState([]);
      expect(queue2.exportState()).toEqual([]);
    });
  });

  describe('event listener off', () => {
    it('should remove event listener', async () => {
      const fn = vi.fn();
      queue.on('enqueued', fn);
      queue.off('enqueued', fn);

      await queue.enqueue({ endpointId: 'ep-1', payload: {} });
      expect(fn).not.toHaveBeenCalled();
    });
  });

  /**
   * Regression coverage for the incremental `inFlightCount` / `terminalCount`
   * counters (which replaced the O(n) `countInFlightCommands()` scan) and for
   * `evictTerminalBeyondCap()`. The counters are hand-maintained on every
   * transition, so drift is the risk.
   */
  describe('incremental counters and terminal eviction', () => {
    interface QueueInternals {
      inFlightCount: number;
      terminalCount: number;
    }
    const internals = (q: CommandQueue): QueueInternals => q as unknown as QueueInternals;

    const isTerminal = (status: string): boolean => status === 'processed' || status === 'failed';
    const actualInFlight = (q: CommandQueue): number =>
      q.exportState().filter((c) => !isTerminal(c.status)).length;
    const actualTerminal = (q: CommandQueue): number =>
      q.exportState().filter((c) => isTerminal(c.status)).length;

    function makeQueue(maxQueueSize: number): CommandQueue {
      // maxRetries: 1 makes the first failed attempt terminal (no retryDelay wait).
      return new CommandQueue({ maxRetries: 1, retryDelay: 0, processTimeout: 1000, maxQueueSize });
    }

    /** The invariant the hand-maintained counters must never violate. */
    function expectNoDrift(q: CommandQueue): void {
      expect(internals(q).inFlightCount).toBe(actualInFlight(q));
      expect(internals(q).terminalCount).toBe(actualTerminal(q));
    }

    it('evicts the OLDEST terminal entries once terminal count exceeds maxQueueSize', async () => {
      const q = makeQueue(2);
      const a = q.enqueue({ endpointId: 'ep', payload: 1 });
      const b = q.enqueue({ endpointId: 'ep', payload: 2 });
      await q.process(a, async () => {});
      await q.process(b, async () => {});

      const c = q.enqueue({ endpointId: 'ep', payload: 3 });
      const d = q.enqueue({ endpointId: 'ep', payload: 4 });
      await q.process(c, async () => {});
      await q.process(d, async () => {});

      // a and b were the oldest terminal entries; c and d must survive.
      expect(q.exportState().map((e) => e.id)).toEqual([c, d]);
      expect(internals(q).terminalCount).toBe(2);
      expectNoDrift(q);
    });

    it('never evicts in-flight entries, walking past them to reach terminal ones', async () => {
      const q = makeQueue(2);
      const a = q.enqueue({ endpointId: 'ep', payload: 'a' });
      const b = q.enqueue({ endpointId: 'ep', payload: 'b' });
      await q.process(b, async () => {}); // a stays pending

      const c = q.enqueue({ endpointId: 'ep', payload: 'c' });
      await q.process(c, async () => {});
      const d = q.enqueue({ endpointId: 'ep', payload: 'd' });
      await q.process(d, async () => {}); // terminal 3 > cap 2 -> evict, skipping pending a

      const ids = q.exportState().map((e) => e.id);
      expect(ids).toContain(a);
      expect(ids).not.toContain(b);
      expect(q.dequeue({ status: 'pending' }).map((e) => e.id)).toEqual([a]);
      expectNoDrift(q);
    });

    it('still rejects an enqueue at the in-flight threshold with the same message', () => {
      const q = makeQueue(2);
      q.enqueue({ endpointId: 'ep', payload: 1 });
      q.enqueue({ endpointId: 'ep', payload: 2 });
      expect(() => q.enqueue({ endpointId: 'ep', payload: 3 })).toThrow(
        'Command queue is full (2)',
      );
    });

    it('retry() (failed -> pending) moves the entry back into flight with correct counters', async () => {
      const q = makeQueue(2);
      const id = q.enqueue({ endpointId: 'ep', payload: {} });
      await expect(
        q.process(id, async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      expect(internals(q).terminalCount).toBe(1);
      expect(internals(q).inFlightCount).toBe(0);

      await q.retry(id);

      expect(internals(q).terminalCount).toBe(0);
      expect(internals(q).inFlightCount).toBe(1);
      expectNoDrift(q);
    });

    it('importState() resets and recomputes both counters and advances nextId', () => {
      const q = makeQueue(5);
      q.enqueue({ endpointId: 'ep', payload: 1 });
      q.enqueue({ endpointId: 'ep', payload: 2 });

      const stamp = '2026-01-01T00:00:00.000Z';
      q.importState([
        {
          id: 'cmd-1',
          payload: {},
          status: 'pending',
          retries: 0,
          createdAt: stamp,
          updatedAt: stamp,
        },
        {
          id: 'cmd-2',
          payload: {},
          status: 'processed',
          retries: 0,
          createdAt: stamp,
          updatedAt: stamp,
        },
        {
          id: 'cmd-3',
          payload: {},
          status: 'failed',
          retries: 1,
          createdAt: stamp,
          updatedAt: stamp,
        },
      ]);

      expect(internals(q).inFlightCount).toBe(1);
      expect(internals(q).terminalCount).toBe(2);
      expectNoDrift(q);
      expect(q.enqueue({ endpointId: 'ep', payload: 3 })).toBe('cmd-4');
    });

    it('keeps inFlightCount equal to the real non-terminal count across a mixed sequence', async () => {
      const q = makeQueue(3);
      const fail = async (): Promise<void> => {
        throw new Error('boom');
      };

      const a = q.enqueue({ endpointId: 'ep', payload: 'a' });
      const b = q.enqueue({ endpointId: 'ep', payload: 'b' });
      const c = q.enqueue({ endpointId: 'ep', payload: 'c' });
      expectNoDrift(q);

      await q.process(a, async () => {});
      expectNoDrift(q);

      await expect(q.process(b, fail)).rejects.toThrow('boom');
      expectNoDrift(q);

      const d = q.enqueue({ endpointId: 'ep', payload: 'd' });
      expectNoDrift(q);

      await q.retry(b);
      expectNoDrift(q);

      await expect(q.process(c, fail)).rejects.toThrow('boom');
      expectNoDrift(q);

      const e = q.enqueue({ endpointId: 'ep', payload: 'e' });
      expectNoDrift(q);

      await q.process(d, async () => {});
      expectNoDrift(q);

      // Terminal count now exceeds the cap -> eviction runs mid-sequence.
      await expect(q.process(e, fail)).rejects.toThrow('boom');
      expectNoDrift(q);

      await q.retry(c);
      expectNoDrift(q);
    });
  });
});
