const cleanups: Array<() => void> = [];
let exitListenerRegistered = false;

/** Keep fixture cleanup synchronous and share one process exit listener across suites. */
export function registerBenchmarkCleanup(cleanup: () => void): void {
  cleanups.push(cleanup);
  if (exitListenerRegistered) return;
  exitListenerRegistered = true;
  process.once('exit', () => {
    for (const runCleanup of cleanups) {
      try {
        runCleanup();
      } catch {
        // A failed deletion must not leave the remaining fixtures behind.
      }
    }
  });
}
