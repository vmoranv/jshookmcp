import { logger } from '@utils/logger';
import { getToolRequestContext } from '@server/runtime/ToolRequestContext';

export interface CircuitBreakerState {
  toolName: string;
  failureCount: number;
  lastFailureTime: number;
  state: 'closed' | 'open' | 'half-open';
}

export type CircuitBreakerEventHandler = (event: 'opened' | 'recovered', toolName: string) => void;

const FAILURE_THRESHOLD = 3;
const RECOVERY_MS = 30_000;
const HALF_OPEN_MAX_CALLS = 1;
const DEFAULT_SESSION_ID = 'default';
const SESSION_TOOL_KEY_SEPARATOR = '\u0000';
/**
 * Deadline for an admitted half-open probe. The probe slot is consumed on
 * admission, so a call that never reaches recordSuccess/recordFailure (early
 * validation rejection, caller abort, thrown outside telemetry) would otherwise
 * wedge the tool in half-open forever. When the deadline lapses the breaker
 * re-opens and, after a fresh recovery window, admits a new probe.
 */
const HALF_OPEN_PROBE_TIMEOUT_MS = 60_000;
/**
 * Max tracked session×tool breaker states. `states` is only ever added to
 * (`recordFailure`), and nothing in production calls `reset`, so a long-lived
 * Streamable HTTP daemon accumulated one entry per (session × failing tool)
 * forever. Mirrors `CallLoopDetector`'s MAX_REPEAT_SCOPES bound: at capacity
 * the oldest insertion is dropped, so the map is bounded by construction.
 * Safe because a dropped entry only means "no history" — the breaker starts
 * closed again and must re-earn its open state through FAILURE_THRESHOLD
 * failures, exactly like a first-time call.
 */
const MAX_BREAKER_STATES = 256;

export class ToolCircuitBreaker {
  private readonly states = new Map<string, CircuitBreakerState>();
  private readonly halfOpenCalls = new Map<string, number>();
  /** When the currently admitted half-open probe was handed out. */
  private readonly halfOpenStartedAt = new Map<string, number>();
  private readonly listeners = new Set<CircuitBreakerEventHandler>();

  /**
   * Build the composite map key scoping a tool breaker entry to the active session.
   *
   * @param toolName - Name of the MCP tool being tracked.
   * @returns Session-qualified state key.
   */
  private stateKey(toolName: string): string {
    const sessionId = getToolRequestContext()?.sessionId ?? DEFAULT_SESSION_ID;
    return `${sessionId}${SESSION_TOOL_KEY_SEPARATOR}${toolName}`;
  }

  /**
   * Subscribe to circuit breaker state transition notifications.
   *
   * @param handler - Callback invoked when a session-scoped breaker opens or recovers.
   */
  onChange(handler: CircuitBreakerEventHandler): void {
    this.listeners.add(handler);
  }

  /**
   * Notify registered listeners of a circuit breaker transition without propagating listener errors.
   *
   * @param event - Transition kind (`'opened'` or `'recovered'`).
   * @param toolName - Name of the tool whose state transitioned.
   */
  private emit(event: 'opened' | 'recovered', toolName: string): void {
    for (const handler of this.listeners) {
      try {
        handler(event, toolName);
      } catch (error) {
        logger.warn('[CircuitBreaker] state change listener failed:', error);
      }
    }
  }

  getState(toolName: string): CircuitBreakerState | undefined {
    return this.states.get(this.stateKey(toolName));
  }

  shouldBlock(toolName: string): boolean {
    const key = this.stateKey(toolName);
    const entry = this.states.get(key);
    if (!entry) return false;

    if (entry.state === 'closed') return false;

    if (entry.state === 'open') {
      const elapsed = Date.now() - entry.lastFailureTime;
      if (elapsed >= RECOVERY_MS) {
        entry.state = 'half-open';
        this.halfOpenCalls.set(key, 1);
        this.halfOpenStartedAt.set(key, Date.now());
        logger.info(`[CircuitBreaker] ${toolName}: open → half-open`);
        return false;
      }
      return true;
    }

    if (entry.state === 'half-open') {
      const startedAt = this.halfOpenStartedAt.get(key);
      if (startedAt !== undefined && Date.now() - startedAt >= HALF_OPEN_PROBE_TIMEOUT_MS) {
        // The probe was never reported back. Re-open rather than block forever;
        // a fresh recovery window later admits a new probe.
        entry.state = 'open';
        entry.lastFailureTime = Date.now();
        this.halfOpenCalls.delete(key);
        this.halfOpenStartedAt.delete(key);
        logger.warn(`[CircuitBreaker] ${toolName}: half-open probe timed out → open`);
        return true;
      }
      const calls = this.halfOpenCalls.get(key) ?? 0;
      if (calls >= HALF_OPEN_MAX_CALLS) return true;
      this.halfOpenCalls.set(key, calls + 1);
      return false;
    }

    return false;
  }

  recordSuccess(toolName: string): void {
    const key = this.stateKey(toolName);
    const entry = this.states.get(key);
    if (!entry) return;

    if (entry.state === 'half-open') {
      entry.state = 'closed';
      entry.failureCount = 0;
      this.halfOpenCalls.delete(key);
      this.halfOpenStartedAt.delete(key);
      logger.info(`[CircuitBreaker] ${toolName}: half-open → closed`);
      this.emit('recovered', toolName);
      return;
    }

    entry.failureCount = 0;
  }

  /**
   * Drop the oldest tracked state when the cap is reached, preferring an entry
   * that is already closed: evicting an open/half-open breaker would let a
   * failing tool be retried immediately, whereas evicting a closed one only
   * forgets an unreached failure count. Falls back to plain oldest-first if
   * every entry is non-closed, so the cap always holds.
   *
   * The evicted key is deleted from `halfOpenCalls` / `halfOpenStartedAt` too,
   * so the three maps never disagree about which keys are live — an orphaned
   * probe counter would otherwise wedge a re-created key's first half-open.
   */
  private evictOldestIfFull(): void {
    if (this.states.size < MAX_BREAKER_STATES) return;

    let victim: string | undefined;
    for (const [key, entry] of this.states) {
      if (entry.state === 'closed') {
        victim = key;
        break;
      }
      victim ??= key;
    }
    if (victim === undefined) return;

    this.states.delete(victim);
    this.halfOpenCalls.delete(victim);
    this.halfOpenStartedAt.delete(victim);
  }

  recordFailure(toolName: string): void {
    const key = this.stateKey(toolName);
    let entry = this.states.get(key);
    if (!entry) {
      entry = {
        toolName,
        failureCount: 0,
        lastFailureTime: 0,
        state: 'closed',
      };
      this.evictOldestIfFull();
      this.states.set(key, entry);
    }

    entry.failureCount++;
    entry.lastFailureTime = Date.now();

    if (entry.state === 'half-open') {
      entry.state = 'open';
      this.halfOpenCalls.delete(key);
      this.halfOpenStartedAt.delete(key);
      logger.warn(`[CircuitBreaker] ${toolName}: half-open → open (probe failed)`);
      this.emit('opened', toolName);
      return;
    }

    if (entry.state === 'closed' && entry.failureCount >= FAILURE_THRESHOLD) {
      entry.state = 'open';
      logger.warn(
        `[CircuitBreaker] ${toolName}: closed → open (${entry.failureCount} consecutive failures)`,
      );
      this.emit('opened', toolName);
    }
  }

  getStates(): CircuitBreakerState[] {
    return Array.from(this.states.values());
  }

  /**
   * Clear tracked circuit breaker state for a single tool in the current session context.
   *
   * @param toolName - Name of the MCP tool to reset.
   */
  reset(toolName: string): void {
    const key = this.stateKey(toolName);
    this.states.delete(key);
    this.halfOpenCalls.delete(key);
    this.halfOpenStartedAt.delete(key);
  }

  /**
   * Remove all circuit breaker tracking entries owned by a closed MCP session.
   *
   * @param sessionId - Identifier of the closed MCP session.
   * @returns True if at least one tracked breaker entry was removed.
   */
  dropSession(sessionId: string): boolean {
    if (!sessionId) return false;
    const prefix = `${sessionId}${SESSION_TOOL_KEY_SEPARATOR}`;
    let dropped = false;
    for (const key of this.states.keys()) {
      if (key.startsWith(prefix)) {
        this.states.delete(key);
        this.halfOpenCalls.delete(key);
        this.halfOpenStartedAt.delete(key);
        dropped = true;
      }
    }
    return dropped;
  }

  /**
   * Return the recovery window duration in milliseconds before an open breaker probes half-open.
   *
   * @returns Recovery window in milliseconds.
   */
  getRecoveryMs(): number {
    return RECOVERY_MS;
  }
}
