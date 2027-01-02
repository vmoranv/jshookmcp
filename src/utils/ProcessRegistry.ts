import { execFile, type ChildProcess } from 'node:child_process';
import type { Worker } from 'node:worker_threads';
import { logger } from '@utils/logger';
import { EXTERNAL_TOOL_FORCE_KILL_GRACE_MS } from '@src/constants';

type TrackedProcess = ChildProcess | Worker;

function logTrackedProcessError(err: unknown): void {
  logger.debug(
    `[ProcessRegistry] Tracked process emitted error: ${err instanceof Error ? err.message : String(err)}`,
  );
}

/**
 * Global singleton registry to track and safely terminate orphaned child
 * processes and worker threads upon server shutdown.
 */
class ProcessRegistrySingleton {
  private processes = new Set<TrackedProcess>();
  private errorHandlers = new WeakSet<TrackedProcess>();
  private namedPools = new Map<string, number>();

  /**
   * Record an instantiated named worker pool so shutdown can dispose only
   * pools that were actually created without dynamically importing unloaded
   * worker modules.
   *
   * @param name - Logical worker pool name (e.g. `webcrack`, `heap-parse`).
   */
  registerNamedPool(name: string): void {
    if (!name) return;
    this.namedPools.set(name, (this.namedPools.get(name) ?? 0) + 1);
  }

  /**
   * Decrement the active count for a named worker pool upon disposal.
   *
   * @param name - Logical worker pool name to unregister.
   */
  unregisterNamedPool(name: string): void {
    const count = this.namedPools.get(name);
    if (!count) return;
    if (count <= 1) {
      this.namedPools.delete(name);
    } else {
      this.namedPools.set(name, count - 1);
    }
  }

  /**
   * Check whether at least one active worker pool with the given name exists.
   *
   * @param name - Logical worker pool name to query.
   * @returns True when a pool with `name` is currently instantiated and open.
   */
  hasNamedPool(name: string): boolean {
    return (this.namedPools.get(name) ?? 0) > 0;
  }

  /**
   * Register a ChildProcess or Worker for automatic cleanup on shutdown,
   * attaching a defensive `'error'` listener so unhandled spawn/worker errors
   * never crash the host process.
   *
   * @param proc - Child process or Worker thread to track.
   */
  register(proc: TrackedProcess): void {
    const raw: unknown = proc;
    if (typeof raw !== 'object' || raw === null) return;
    if (this.processes.has(proc)) return;
    this.processes.add(proc);

    const emitter = proc as unknown as {
      on?: (event: string, listener: (...args: unknown[]) => void) => void;
      once?: (event: string, listener: (...args: unknown[]) => void) => void;
    };

    if (!this.errorHandlers.has(proc) && typeof emitter.on === 'function') {
      emitter.on('error', logTrackedProcessError);
      this.errorHandlers.add(proc);
    }

    // Auto-deregister on completion to prevent memory leaks
    if ('kill' in proc) {
      // ChildProcess — listen on 'close' (fires after stdio streams close, more reliable than 'exit')
      if (typeof emitter.once === 'function') {
        emitter.once('close', () => {
          this.unregister(proc);
        });
      } else if (typeof emitter.on === 'function') {
        emitter.on('close', () => {
          this.unregister(proc);
        });
      }
    } else if ('terminate' in proc) {
      // It's a Worker
      if (typeof emitter.once === 'function') {
        emitter.once('exit', () => {
          this.unregister(proc);
        });
      } else if (typeof emitter.on === 'function') {
        emitter.on('exit', () => {
          this.unregister(proc);
        });
      }
    }
  }

  /**
   * Unregister a process/worker and detach the defensive `'error'` listener.
   *
   * @param proc - Child process or Worker thread to untrack.
   */
  unregister(proc: TrackedProcess): void {
    const raw: unknown = proc;
    if (typeof raw !== 'object' || raw === null) return;
    this.processes.delete(proc);
    if (this.errorHandlers.has(proc)) {
      this.errorHandlers.delete(proc);
      const emitter = proc as unknown as {
        off?: (event: string, listener: (err: unknown) => void) => void;
        removeListener?: (event: string, listener: (err: unknown) => void) => void;
      };
      if (typeof emitter.off === 'function') {
        emitter.off('error', logTrackedProcessError);
      } else if (typeof emitter.removeListener === 'function') {
        emitter.removeListener('error', logTrackedProcessError);
      }
    }
  }

  /**
   * Terminate all tracked processes and workers.
   * Sends SIGTERM, then after a grace period sends SIGKILL.
   */
  async terminateAll(): Promise<void> {
    if (this.processes.size === 0) return;

    logger.debug(
      `[ProcessRegistry] Attempting to terminate ${this.processes.size} active processes/workers...`,
    );

    const terminationPromises: Promise<void>[] = [];

    for (const proc of this.processes) {
      if ('terminate' in proc) {
        // Handle Worker thread
        terminationPromises.push(
          proc
            .terminate()
            .then(() => {
              this.unregister(proc);
            })
            .catch((err: Error) => {
              logger.warn(`[ProcessRegistry] Error terminating worker: ${err.message}`);
            }),
        );
      } else if ('kill' in proc) {
        // Handle ChildProcess
        terminationPromises.push(
          new Promise<void>((resolve) => {
            if (proc.killed || proc.exitCode !== null || proc.signalCode !== null) {
              this.unregister(proc);
              return resolve();
            }

            // Send SIGTERM first. ChildProcess.kill() can throw synchronously
            // (ESRCH if it already exited, ERR_UNKNOWN_SIGNAL for a bad signal).
            // If that escaped the executor, terminateAll() would reject and skip
            // every remaining process, so settle this entry instead.
            try {
              proc.kill('SIGTERM');
            } catch (error) {
              logger.warn(
                `[ProcessRegistry] Failed to send SIGTERM: ${error instanceof Error ? error.message : String(error)}`,
              );
              this.unregister(proc);
              return resolve();
            }

            let settled = false;

            const handleExit = () => {
              if (settled) return;
              settled = true;
              this.unregister(proc);
              resolve();
            };

            proc.once('exit', handleExit);
            proc.once('close', handleExit);

            // Fallback to tree force-kill / SIGKILL after grace period. Do NOT gate on
            // `proc.killed`: Node sets that flag as soon as kill('SIGTERM') is
            // sent successfully, not when the child actually terminates, so a
            // child that ignores SIGTERM would never be force-killed. Exit
            // state is the reliable "still running" signal on every platform.
            setTimeout(() => {
              if (!settled && proc.exitCode === null && proc.signalCode === null) {
                logger.debug(`[ProcessRegistry] Force killing child process PID ${proc.pid}`);
                if (process.platform === 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
                  execFile(
                    'taskkill',
                    ['/F', '/T', '/PID', String(proc.pid)],
                    { windowsHide: true },
                    (error) => {
                      if (error && !settled && proc.exitCode === null && proc.signalCode === null) {
                        try {
                          proc.kill('SIGKILL');
                        } catch {
                          // The process may have exited while taskkill was running.
                        }
                      }
                      handleExit();
                    },
                  );
                  return;
                }
                try {
                  proc.kill('SIGKILL');
                } catch {
                  // Ignore
                }
                handleExit();
              }
            }, EXTERNAL_TOOL_FORCE_KILL_GRACE_MS).unref();
          }),
        );
      }
    }

    // Wait for all to finish, but don't block indefinitely
    await Promise.race([
      Promise.all(terminationPromises),
      new Promise<void>((resolve) =>
        setTimeout(resolve, EXTERNAL_TOOL_FORCE_KILL_GRACE_MS + 1000).unref(),
      ),
    ]);

    this.processes.clear();
    logger.debug(`[ProcessRegistry] Termination sweep complete.`);
  }
}

export const ProcessRegistry = new ProcessRegistrySingleton();
