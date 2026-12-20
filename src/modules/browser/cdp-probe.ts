import type { CDPSessionLike } from '@modules/browser/CDPSessionLike';

/**
 * Shared pause-safe CDP liveness helpers.
 *
 * V8 pauses the renderer's JS thread at a breakpoint, so `Runtime.evaluate`
 * never answers while the debugger is paused. A protocol-level command such as
 * `DOM.getDocument` is served by the browser process and still responds during
 * a pause, which makes it a reliable liveness probe for zombie sessions.
 */

/** Timeout for a single protocol-level liveness probe. */
export const CDP_HEALTH_PROBE_TIMEOUT_MS = 3000;

/** Upper bound for best-effort detach cleanup of a dead session. */
export const ZOMBIE_DETACH_TIMEOUT_MS = 500;

/**
 * Error message Chrome returns when the target has no DOM agent (e.g. a worker).
 * Receiving it still proves the protocol socket is alive.
 */
const MISSING_DOM_AGENT_PATTERN = /DOM\.getDocument.*wasn't found/i;

/**
 * Pause-safe CDP liveness probe. Resolves when the session answers the
 * protocol-level `DOM.getDocument` with `depth: 0` (or reports that the target
 * has no DOM agent, which still proves the socket is live). Rejects on timeout
 * with `session_unreachable` or on transport error.
 *
 * @param session - CDP session to probe.
 * @param timeoutMs - Probe timeout in milliseconds.
 */
export async function probeCdpSession(
  session: Pick<CDPSessionLike, 'send'>,
  timeoutMs: number = CDP_HEALTH_PROBE_TIMEOUT_MS,
): Promise<void> {
  const { promise: deadline, reject: rejectDeadline } = Promise.withResolvers<never>();
  const timer = setTimeout(() => rejectDeadline(new Error('session_unreachable')), timeoutMs);
  timer.unref?.();
  try {
    const probeCommand = session.send('DOM.getDocument', { depth: 0 });
    void probeCommand.catch(() => undefined);
    await Promise.race([probeCommand, deadline]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (MISSING_DOM_AGENT_PATTERN.test(message)) {
      return;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Detach an unresponsive CDP session on a best-effort basis. The detach is
 * raced against a short deadline so a dead socket cannot block reinitialization
 * or the return of a health check.
 *
 * @param session - CDP session to detach.
 * @param timeoutMs - Maximum time to wait for the detach to settle.
 */
export async function detachZombieSession(
  session: { detach?: () => unknown },
  timeoutMs: number = ZOMBIE_DETACH_TIMEOUT_MS,
): Promise<void> {
  const detachFn = session.detach;
  if (typeof detachFn !== 'function') {
    return;
  }
  const { promise: deadline, resolve: resolveDeadline } = Promise.withResolvers<void>();
  const timer = setTimeout(resolveDeadline, timeoutMs);
  timer.unref?.();
  try {
    const detachPromise = Promise.resolve().then(() => detachFn.call(session));
    void detachPromise.catch(() => undefined);
    await Promise.race([detachPromise, deadline]);
  } catch {
    // Best-effort detach for dead or half-open CDP sockets.
  } finally {
    clearTimeout(timer);
  }
}
