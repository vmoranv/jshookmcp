import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let initialExitListeners: ReturnType<typeof process.listeners>;

beforeEach(() => {
  vi.resetModules();
  initialExitListeners = process.listeners('exit');
});

afterEach(() => {
  for (const listener of process.listeners('exit')) {
    if (!initialExitListeners.includes(listener)) process.removeListener('exit', listener);
  }
});

function cleanupListener() {
  const listeners = process
    .listeners('exit')
    .filter((listener) => !initialExitListeners.includes(listener));
  expect(listeners).toHaveLength(1);
  const listener = listeners[0];
  if (!listener) throw new Error('Benchmark cleanup listener was not registered');
  return listener;
}

describe('benchmark cleanup', () => {
  it('registers one exit listener for all suite cleanups', async () => {
    const { registerBenchmarkCleanup } = await import('@tests/benchmarks/cleanup');
    expect(process.listenerCount('exit')).toBe(initialExitListeners.length);
    const callbacks = Array.from({ length: 12 }, () => vi.fn());
    for (const callback of callbacks) registerBenchmarkCleanup(callback);

    expect(process.listenerCount('exit')).toBe(initialExitListeners.length + 1);
    cleanupListener()(0);
    for (const callback of callbacks) expect(callback).toHaveBeenCalledTimes(1);
  });

  it('continues cleaning up after a callback throws', async () => {
    const { registerBenchmarkCleanup } = await import('@tests/benchmarks/cleanup');
    const completed: string[] = [];
    registerBenchmarkCleanup(() => {
      completed.push('first');
    });
    registerBenchmarkCleanup(() => {
      completed.push('failed');
      throw new Error('Fixture deletion failed');
    });
    registerBenchmarkCleanup(() => {
      completed.push('last');
    });

    expect(() => cleanupListener()(0)).not.toThrow();
    expect(completed).toEqual(['first', 'failed', 'last']);
  });

  it('includes cleanups registered later without adding listeners', async () => {
    const { registerBenchmarkCleanup } = await import('@tests/benchmarks/cleanup');
    const completed: string[] = [];
    registerBenchmarkCleanup(() => {
      completed.push('suite import');
    });
    const listener = cleanupListener();
    await Promise.resolve();
    registerBenchmarkCleanup(() => {
      completed.push('case execution');
    });

    expect(cleanupListener()).toBe(listener);
    listener(0);
    expect(completed).toEqual(['suite import', 'case execution']);
  });
});
