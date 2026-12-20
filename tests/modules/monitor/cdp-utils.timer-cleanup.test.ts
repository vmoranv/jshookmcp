import { afterEach, describe, expect, it, vi } from 'vitest';
import { CDP_SESSION_TIMEOUT_MS } from '@src/constants';
import { createCDPSessionWithTimeout } from '@modules/monitor/cdp-utils';

describe('createCDPSessionWithTimeout timer cleanup', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears the timeout timer immediately after resolving a CDP session', async () => {
    vi.useFakeTimers();
    const session = { detach: vi.fn(async () => undefined) };
    const result = await createCDPSessionWithTimeout({
      createCDPSession: async () => session,
    });

    expect(result).toBe(session);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects on timeout and detaches a late-resolving orphan session', async () => {
    vi.useFakeTimers();
    const orphan = { detach: vi.fn(async () => undefined) };
    let resolveLate: ((value: typeof orphan) => void) | undefined;

    const pending = createCDPSessionWithTimeout({
      createCDPSession: () =>
        new Promise<typeof orphan>((resolve) => {
          resolveLate = resolve;
        }),
    });
    const expectation = expect(pending).rejects.toThrow('cdp_session_timeout');

    await vi.advanceTimersByTimeAsync(CDP_SESSION_TIMEOUT_MS + 10);
    await expectation;
    expect(vi.getTimerCount()).toBe(0);

    resolveLate?.(orphan);
    await Promise.resolve();
    await Promise.resolve();
    expect(orphan.detach).toHaveBeenCalledTimes(1);
  });
});
