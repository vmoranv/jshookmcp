import { describe, expect, it, vi } from 'vitest';
import { awaitWithSignal } from '@utils/async';

describe('awaitWithSignal', () => {
  it('returns the result and removes its abort listener', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await expect(awaitWithSignal(async () => 42, controller.signal)).resolves.toBe(42);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('propagates failures and removes the listener', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const failure = new Error('lookup failed');
    await expect(awaitWithSignal(() => Promise.reject(failure), controller.signal)).rejects.toBe(
      failure,
    );
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('handles synchronous failures', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const failure = new Error('start failed');
    await expect(
      awaitWithSignal(() => {
        throw failure;
      }, controller.signal),
    ).rejects.toBe(failure);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('does not start work after the deadline', async () => {
    const controller = new AbortController();
    const reason = new Error('deadline exceeded');
    controller.abort(reason);
    const operation = vi.fn(async () => 42);
    await expect(awaitWithSignal(operation, controller.signal)).rejects.toBe(reason);
    expect(operation).not.toHaveBeenCalled();
  });

  it('stops waiting and consumes a failure from work that finishes later', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    let fail!: (reason: Error) => void;
    const work = new Promise<never>((_resolve, reject) => {
      fail = reject;
    });
    const reason = new Error('deadline exceeded');
    const result = expect(awaitWithSignal(() => work, controller.signal)).rejects.toBe(reason);
    controller.abort(reason);
    await result;
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    fail(new Error('late lookup failure'));
    await Promise.resolve();
  });
});
