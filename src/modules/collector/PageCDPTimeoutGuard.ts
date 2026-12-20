import type { CDPSession, Page } from 'rebrowser-puppeteer-core';
import { detachZombieSession } from '@modules/browser/cdp-probe';
import { setTimeout as asyncSetTimeout } from 'node:timers/promises';

const DEFAULT_CDP_OPERATION_TIMEOUT_MS = 30_000;
const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 500;

/**
 * Unified CDP timeout guard for PageController operations.
 * Wraps page.evaluate, page.evaluateOnNewDocument, and coverage operations
 * with pre-flight health checks and hard timeouts.
 */
export class PageCDPTimeoutGuard {
  private readonly defaultTimeoutMs = DEFAULT_CDP_OPERATION_TIMEOUT_MS;

  /**
   * Race `promise` against a timer, clearing the timer on every outcome so the
   * process is not kept alive (and the losing rejection stays handled).
   */
  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    void promise.catch(() => undefined);
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
          timeoutId.unref?.();
        }),
      ]);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  }

  /**
   * Pre-flight CDP health check: verify the page CDP target is responsive.
   * After debugger enable + pause/resume, the Playwright CDP session can enter
   * a zombie state where Runtime.evaluate hangs indefinitely without firing
   * 'disconnected'. Without this check, page.evaluate() blocks for the full 30 s
   * timeout — with this check we fail fast (~3 s) with a clear message.
   */
  async checkPageCDPHealth(page: Page, timeoutMs = 500): Promise<void> {
    return checkPageCDPHealth(page, timeoutMs);
  }

  /**
   * Wrap a page.evaluateOnNewDocument() call with:
   * 1. A CDP pre-flight health check
   * 2. A hard timeout (30 s) as a backstop
   */
  async evaluateOnNewDocumentWithTimeout<Args extends readonly unknown[], Result>(
    page: Page,
    pageFunction: string | ((...args: never[]) => Result),
    ...args: Args
  ): Promise<unknown> {
    const timeoutMs = this.defaultTimeoutMs;

    // Fail fast: detect zombie CDP sessions before they block evaluateOnNewDocument().
    await this.checkPageCDPHealth(page);

    return this.withTimeout(
      page.evaluateOnNewDocument(
        pageFunction as string | ((...args: never[]) => Result),
        ...([...args] as never[]),
      ),
      timeoutMs,
      'page.evaluateOnNewDocument',
    );
  }

  /**
   * Wrap page.coverage.startJSCoverage() with a timeout.
   */
  async coverageStartJSWithTimeout(
    page: CoveragePage,
    options?: { resetOnNavigation?: boolean; reportAnonymousScripts?: boolean },
  ): Promise<void> {
    return this.withTimeout(
      page.coverage.startJSCoverage(options),
      this.defaultTimeoutMs,
      'coverage.startJSCoverage',
    );
  }

  /**
   * Wrap page.coverage.startCSSCoverage() with a timeout.
   */
  async coverageStartCSSWithTimeout(
    page: CoveragePage,
    options?: { resetOnNavigation?: boolean },
  ): Promise<void> {
    return this.withTimeout(
      page.coverage.startCSSCoverage(options),
      this.defaultTimeoutMs,
      'coverage.startCSSCoverage',
    );
  }

  /**
   * Wrap page.coverage.stopJSCoverage() with a timeout.
   */
  async coverageStopJSWithTimeout(page: CoveragePage): Promise<unknown> {
    return this.withTimeout(
      page.coverage.stopJSCoverage(),
      this.defaultTimeoutMs,
      'coverage.stopJSCoverage',
    );
  }

  /**
   * Wrap page.coverage.stopCSSCoverage() with a timeout.
   */
  async coverageStopCSSWithTimeout(page: CoveragePage): Promise<unknown> {
    return this.withTimeout(
      page.coverage.stopCSSCoverage(),
      this.defaultTimeoutMs,
      'coverage.stopCSSCoverage',
    );
  }
}

/** Structural type for pages with coverage API (Puppeteer / rebrowser-puppeteer). */
interface CoveragePage {
  coverage: {
    startJSCoverage(options?: {
      resetOnNavigation?: boolean;
      reportAnonymousScripts?: boolean;
    }): Promise<void>;
    stopJSCoverage(): Promise<unknown>;
    startCSSCoverage(options?: { resetOnNavigation?: boolean }): Promise<void>;
    stopCSSCoverage(): Promise<unknown>;
  };
}

/**
 * How long a successful health probe is trusted for.
 *
 * A probe costs 3 CDP round-trips plus a native session create/destroy, and
 * every page.evaluate / evaluateOnNewDocument pays it. The zombie state it
 * guards against is a session-level transition (debugger enable + pause), not
 * a per-call condition, so 1 s of trust is enough: a hot interaction loop does
 * one probe per second instead of one per call, while a session that dies is
 * still caught within 1 s by the next probe — and never hangs forever, because
 * the caller keeps its own hard timeout as the backstop.
 */
const HEALTH_PROBE_THROTTLE_MS = 1000;

/** Last successful probe time per page; a WeakMap so closed pages are collected. */
const lastHealthProbeAt = new WeakMap<Page, number>();

/** Single-flight in-progress probe per page so concurrent callers share the live check. */
const inFlightHealthProbes = new WeakMap<Page, Promise<void>>();

function cdpUnreachableError(cause: unknown): Error {
  return new Error(
    'CDP session unresponsive — the debugger may be blocking page evaluation. ' +
      "Call debugger_lifecycle({ action: 'disable' })() before this tool, or run it before " +
      "debugger_lifecycle({ action: 'enable' })().",
    { cause },
  );
}

/**
 * Run one pause-safe protocol-level CDP health probe for a Puppeteer Page.
 * Each probe owns its own session and deadline; the single-flight layer in
 * {@link checkPageCDPHealth} only shares that outcome across concurrent callers.
 *
 * @param page - Puppeteer Page to probe.
 * @param timeoutMs - Maximum duration in milliseconds before treating the session as unreachable.
 */
async function runPageCDPHealthProbe(page: Page, timeoutMs: number): Promise<void> {
  const ac = new AbortController();
  let cdp: CDPSession | null = null;
  let createPromise: Promise<CDPSession> | null = null;
  try {
    const timer = asyncSetTimeout(timeoutMs, undefined, { signal: ac.signal }).then((): never => {
      throw new Error('cdp_unreachable');
    });
    void timer.catch(() => undefined);

    createPromise = page.createCDPSession();
    cdp = await Promise.race([createPromise, timer]);
    const probeCommand = cdp.send('DOM.getDocument', { depth: 0 });
    void probeCommand.catch(() => undefined);
    await Promise.race([probeCommand, timer]);
    lastHealthProbeAt.set(page, Date.now());
  } catch (err) {
    lastHealthProbeAt.delete(page);
    if (!cdp && createPromise) {
      // We gave up before createCDPSession() settled: if it resolves later, the
      // native session must be detached or every health check leaks one.
      void createPromise
        .then((orphan) => Promise.resolve(orphan.detach?.()).catch(() => undefined))
        .catch(() => undefined);
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === 'cdp_unreachable') {
      throw cdpUnreachableError(err);
    }
    throw err;
  } finally {
    ac.abort();
    if (cdp) {
      // Fire-and-forget: the detach is deadline-bounded internally, so it
      // cannot stall the health check's return, and a dead socket's pending
      // detach must not add to the caller's probe budget.
      void detachZombieSession(cdp, timeoutMs).catch(() => undefined);
    }
  }
}

/**
 * Race the shared probe against this caller's own deadline without cancelling
 * the probe itself: a shorter-budget caller must not wait past its timeout,
 * and a longer-budget caller must not inherit an earlier caller's deadline.
 * Uses the abortable timers/promises timer so cleanup never leaves a pending
 * timer behind on any path.
 */
async function awaitWithCallerDeadline(promise: Promise<void>, timeoutMs: number): Promise<void> {
  const ac = new AbortController();
  const deadline = asyncSetTimeout(timeoutMs, undefined, { signal: ac.signal }).then((): never => {
    throw new Error('caller_deadline');
  });
  void deadline.catch(() => undefined);
  try {
    await Promise.race([promise, deadline]);
  } catch (err) {
    if (err instanceof Error && err.message === 'caller_deadline') {
      throw cdpUnreachableError(err);
    }
    throw err;
  } finally {
    ac.abort();
    void deadline.catch(() => undefined);
  }
}

/**
 * Pre-flight CDP health check (standalone form).
 *
 * Uses a pause-safe protocol probe (`DOM.getDocument` with `depth: 0`) and shares
 * an in-flight single-flight promise per page so concurrent requests never skip a
 * zombie target check while a probe is still running. Each caller still waits
 * against its own `timeoutMs` deadline, independent of the shared probe's.
 *
 * @param page - Puppeteer Page to validate.
 * @param timeoutMs - Per-caller deadline in milliseconds.
 */
export async function checkPageCDPHealth(
  page: Page,
  timeoutMs = DEFAULT_HEALTH_PROBE_TIMEOUT_MS,
): Promise<void> {
  const now = Date.now();
  const last = lastHealthProbeAt.get(page);
  if (last !== undefined && now - last < HEALTH_PROBE_THROTTLE_MS) {
    return;
  }

  let existing = inFlightHealthProbes.get(page);
  if (!existing) {
    existing = runPageCDPHealthProbe(page, timeoutMs).finally(() => {
      if (inFlightHealthProbes.get(page) === existing) {
        inFlightHealthProbes.delete(page);
      }
    });
    // Callers with their own shorter deadline may abandon this promise: keep
    // its late rejection handled so it cannot become an unhandled rejection.
    void existing.catch(() => undefined);
    inFlightHealthProbes.set(page, existing);
  }
  await awaitWithCallerDeadline(existing, timeoutMs);
}
