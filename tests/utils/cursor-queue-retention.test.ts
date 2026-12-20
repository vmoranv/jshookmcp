import { describe, expect, it } from 'vitest';
import { pLimit } from '@utils/concurrency';
import { TaskQueue } from '@utils/parallel';

describe('Cursor queue slot release under continuous non-empty load', () => {
  it('compacts TaskQueue backing storage and clears consumed slots while queue remains non-empty', async () => {
    const gates: Array<() => void> = [];
    const queue = new TaskQueue<number, number>(
      (item) =>
        new Promise<number>((resolve) => {
          gates.push(() => resolve(item));
        }),
      1,
    );

    const total = 1500;
    const promises: Array<Promise<number>> = [];
    promises.push(queue.add(0));
    promises.push(queue.add(1));
    promises.push(queue.add(2));

    for (let i = 3; i < total; i++) {
      const nextGate = gates.shift();
      expect(nextGate).toBeDefined();
      nextGate!();
      await promises[i - 3];
      // Yield one turn so finally -> pump() starts the next waiting item before we inspect or release
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      promises.push(queue.add(i));

      const internal = queue as unknown as { queue: Array<unknown>; head: number };
      for (let slot = 0; slot < internal.head; slot++) {
        expect(internal.queue[slot]).toBeUndefined();
      }
      expect(internal.queue.length).toBeLessThan(1100);
    }

    while (gates.length > 0 || promises.length > 0) {
      const gate = gates.shift();
      if (!gate) break;
      gate();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }

    const settled = await Promise.all(promises);
    expect(settled).toHaveLength(total);
    expect(settled[0]).toBe(0);
    expect(settled[total - 1]).toBe(total - 1);
  });

  it('preserves FIFO order in concurrency limiter across sustained overlapping compactions', async () => {
    // Deterministic concurrency below the 6 pipelined tasks so the wait queue
    // actually accumulates consumed cursor slots and hits the compaction threshold.
    const limiter = pLimit(2);
    const gates: Array<() => void> = [];
    const order: number[] = [];

    const enqueue = (id: number): Promise<number> =>
      limiter(
        () =>
          new Promise<number>((resolve) => {
            order.push(id);
            gates.push(() => resolve(id));
          }),
      );

    const total = 1400;
    const promises: Array<Promise<number>> = [];
    for (let i = 0; i < 6; i++) {
      promises.push(enqueue(i));
    }
    expect(limiter.queueStats().waiting).toBe(4);

    let observedCompaction = false;
    for (let i = 6; i < total; i++) {
      const nextGate = gates.shift();
      expect(nextGate).toBeDefined();
      nextGate!();
      await promises[i - 6];
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      promises.push(enqueue(i));

      const stats = limiter.queueStats();
      expect(stats.retainedConsumed).toBe(0);
      expect(stats.length).toBeLessThan(1100);
      if (stats.head === 0 && stats.length <= 8) {
        observedCompaction = true;
      }
    }
    expect(observedCompaction).toBe(true);

    while (gates.length > 0) {
      const gate = gates.shift();
      if (!gate) break;
      gate();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }

    const settled = await Promise.all(promises);
    expect(settled).toHaveLength(total);
    expect(order[0]).toBe(0);
    expect(order[1024]).toBe(1024);
    expect(order[total - 1]).toBe(total - 1);
    expect(limiter.queueStats()).toEqual({
      length: 0,
      head: 0,
      waiting: 0,
      retainedConsumed: 0,
    });
  });
});
