import { CDP_SESSION_TIMEOUT_MS } from '@src/constants';

/**
 * Create a CDP session bounded by `CDP_SESSION_TIMEOUT_MS`, clearing the timer
 * on settlement and detaching any late-resolving orphan session after timeout.
 *
 * @param page - Page exposing `createCDPSession()`.
 * @returns Newly created CDP session.
 * @throws {Error} Rejects with `cdp_session_timeout` if creation exceeds the timeout.
 */
export async function createCDPSessionWithTimeout<T extends { detach(): Promise<unknown> }>(page: {
  createCDPSession(): Promise<T>;
}): Promise<T> {
  const createPromise = page.createCDPSession();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      createPromise,
      new Promise<never>((unusedResolve, reject) => {
        void unusedResolve;
        timer = setTimeout(() => {
          reject(new Error('cdp_session_timeout'));
        }, CDP_SESSION_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } catch (err) {
    void createPromise
      .then((orphan) => {
        void orphan.detach().catch(() => undefined);
      })
      .catch(() => undefined);
    throw err;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
