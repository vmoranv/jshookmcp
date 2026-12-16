/** Keep rejection reasons Error-shaped so callers can inspect abort and operation failures consistently. */
function normalizeRejectionReason(reason: unknown, fallback: string): Error {
  if (reason instanceof Error) return reason;
  const message = typeof reason === 'string' && reason.length > 0 ? reason : fallback;
  return new Error(message, { cause: reason });
}

/** Bound waits on non-cancellable work and consume failures that arrive after cancellation. */
export function awaitWithSignal<T>(
  operation: () => PromiseLike<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(normalizeRejectionReason(signal.reason, 'The asynchronous operation was aborted'));
      return;
    }
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(normalizeRejectionReason(signal.reason, 'The asynchronous operation was aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      Promise.resolve(operation()).then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (error: unknown) => {
          cleanup();
          reject(normalizeRejectionReason(error, 'The asynchronous operation failed'));
        },
      );
    } catch (error) {
      cleanup();
      reject(normalizeRejectionReason(error, 'The asynchronous operation failed'));
    }
  });
}
