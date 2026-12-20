/**
 * LIFO resource cleanup scope (devres RAII from Linux device-model).
 * Resources dispose in reverse registration order, each under its own
 * timeout; failures are collected, never leaking the rest.
 */
export class CleanupScope {
  private stack: Array<{ label: string; dispose: () => void | Promise<void> }> = [];

  push(label: string, dispose: () => void | Promise<void>): void {
    this.stack.push({ label, dispose });
  }

  /**
   * Dispose all registered resources in LIFO order with per-step timeouts.
   *
   * @param timeoutMs - Maximum duration in milliseconds allowed per cleanup step.
   * @returns Collected errors from any failed or timed-out cleanup callbacks.
   */
  async dispose(timeoutMs = 10_000): Promise<Error[]> {
    const errors: Error[] = [];
    while (this.stack.length > 0) {
      const { label, dispose } = this.stack.pop()!;
      try {
        await withTimeout(label, dispose, timeoutMs);
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    return errors;
  }
}

/**
 * Run a dispose callback under a bounded unref'd timer, guaranteeing timer
 * cleanup in `finally` even when `disposeFn` throws synchronously.
 *
 * @param label - Resource label included in timeout errors.
 * @param disposeFn - Synchronous or asynchronous cleanup callback.
 * @param timeoutMs - Timeout budget in milliseconds.
 */
async function withTimeout(
  label: string,
  disposeFn: () => void | Promise<void>,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => {
      if (timeoutMs < 0) {
        resolve();
        return;
      }
      reject(new Error(`Cleanup "${label}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const unrefable = timer as { unref?: () => void };
    if (typeof unrefable.unref === 'function') {
      unrefable.unref();
    }
  });
  timeoutPromise.catch(() => undefined);

  try {
    const workPromise = Promise.resolve(disposeFn());
    workPromise.catch(() => undefined);
    await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
