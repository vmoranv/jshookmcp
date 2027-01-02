import { afterEach, describe, expect, it, vi } from 'vitest';
import { CleanupScope } from '@utils/CleanupScope';

describe('CleanupScope timer cleanup', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears the timeout timer even when a dispose callback throws synchronously', async () => {
    vi.useFakeTimers();
    const scope = new CleanupScope();
    scope.push('sync-failure', () => {
      throw new Error('sync boom');
    });

    const errors = await scope.dispose(10_000);
    expect(errors).toHaveLength(1);
    expect(errors.at(0)?.message).toBe('sync boom');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([500, -1])('continues after a stalled callback with timeout %i', async (ms) => {
    vi.useFakeTimers();
    const scope = new CleanupScope();
    const remaining = vi.fn();
    scope.push('remaining', remaining);
    scope.push('stuck', () => new Promise<void>(() => undefined));

    const disposePromise = scope.dispose(ms);

    await vi.advanceTimersByTimeAsync(500);
    const errors = await disposePromise;

    expect(errors).toHaveLength(1);
    expect(errors.at(0)?.message).toContain('timed out');
    expect(remaining).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
