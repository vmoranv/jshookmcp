import { describe, expect, it } from 'vitest';
import { CommandQueue } from '@server/webhook/CommandQueue.impl';

describe('CommandQueue retry cap, payload size guard, and importState deduplication', () => {
  it('enforces maxQueueSize on retry() and maxPayloadBytes on enqueue()', async () => {
    const queue = new CommandQueue({
      maxQueueSize: 2,
      maxPayloadBytes: 128,
      maxRetries: 1,
      retryDelay: 0,
    });
    expect(() => queue.enqueue({ payload: { blob: 'x'.repeat(256) } })).toThrow(/payload/i);

    const id1 = queue.enqueue({ payload: { n: 1 } });
    await expect(
      queue.process(id1, () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    queue.enqueue({ payload: { n: 2 } });
    queue.enqueue({ payload: { n: 3 } });

    await expect(queue.retry(id1)).rejects.toThrow(/queue is full/i);
  });

  it('deduplicates repeated command IDs in importState and evicts excess terminal entries', () => {
    const queue = new CommandQueue({ maxQueueSize: 2, maxPayloadBytes: 1024 });
    const now = new Date().toISOString();
    queue.importState([
      {
        id: 'cmd-1',
        payload: { v: 1 },
        status: 'processed',
        retries: 0,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'cmd-1',
        payload: { v: 2 },
        status: 'failed',
        retries: 1,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'cmd-2',
        payload: { v: 3 },
        status: 'processed',
        retries: 0,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'cmd-3',
        payload: { v: 4 },
        status: 'processed',
        retries: 0,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const exported = queue.exportState();
    expect(exported.length).toBeLessThanOrEqual(2);
    expect(new Set(exported.map((c) => c.id)).size).toBe(exported.length);
  });
});
