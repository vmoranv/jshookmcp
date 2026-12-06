/**
 * Shared CDP plumbing for the devtools domain.
 *
 * The domain wraps Chrome-DevTools-semantic capabilities that the existing
 * browser domain does not expose (accessibility tree addressing, the Emulation
 * matrix, CSS matching, screencast, PWA/Extensions/WebMCP, generic CDP access).
 *
 * Handlers depend on the narrow structural interfaces below rather than the
 * concrete collector, so slice units are testable with a fake session.
 */

import { ToolError } from '@errors/ToolError';

/** Minimal CDP session surface shared by puppeteer and test fakes. */
export interface DevtoolsCdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (payload: unknown) => void): void;
  off?(event: string, listener: (payload: unknown) => void): void;
  detach(): Promise<void>;
}

/** Browser-level CDP target exposed by Puppeteer. */
export interface DevtoolsBrowserTarget {
  createCDPSession(): Promise<DevtoolsCdpSession>;
}

/** Browser surface needed for browser-scoped CDP commands. */
export interface DevtoolsBrowser {
  wsEndpoint?(): string;
  target?(): DevtoolsBrowserTarget;
}

export type DevtoolsSessionScope = 'page' | 'browser';

/** Page surface needed by devtools handlers. */
export interface DevtoolsPage {
  url(): string;
  createCDPSession(): Promise<DevtoolsCdpSession>;
  evaluate(expression: string, ...args: unknown[]): Promise<unknown>;
  close?(): Promise<void>;
  /** Puppeteer browser handle, when the collector exposes one. */
  browser?(): DevtoolsBrowser | undefined;
  /**
   * Underlying collector page object. Devtools-owned consumers (Lighthouse
   * snapshot mode) need the real page, not this structural adapter.
   */
  raw?: unknown;
}

/** One captured console message, shaped for `devtools_get_console_message`. */
export interface DevtoolsConsoleMessage {
  id: string;
  type: string;
  text: string;
  timestamp: number;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  args?: unknown[];
  stackTrace?: unknown[];
}

/** Lazy page accessor; handlers resolve the active page per call. */
export interface DevtoolsDeps {
  getPage(): Promise<DevtoolsPage>;
  /** Look up one captured console message by its stable id. */
  getConsoleMessage?(id: string): Promise<DevtoolsConsoleMessage | null>;
  /**
   * Append a message captured on a devtools-owned CDP session (logpoint
   * output) to the shared console buffer so console_get_logs sees it.
   */
  recordConsoleMessage?(message: DevtoolsExternalConsoleMessage): void;
}

/** Console output produced by a devtools-owned CDP session. */
export interface DevtoolsExternalConsoleMessage {
  type: string;
  text: string;
  timestamp: number;
  args?: unknown[];
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
}

export interface WebmcpToolInfo {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
}

export interface ScreencastSession {
  readonly id: string;
  readonly pageUrl: string;
  readonly startedAt: number;
  frames: string[];
  readonly listener: (payload: unknown) => void;
}

/** Cross-call state owned by one domain instance. */
export interface DevtoolsState {
  /** Accessibility uid → backendNodeId, scoped per page object. */
  readonly uidMaps: WeakMap<DevtoolsPage, Map<string, number>>;
  /** Active screencast recordings keyed by recording id. */
  readonly screencasts: Map<string, ScreencastSession>;
  /**
   * Persistent CDP session per page carrying Emulation overrides. Emulation
   * state is session-scoped: detaching the session would revert every override.
   */
  readonly emulationSessions: WeakMap<DevtoolsPage, DevtoolsCdpSession>;
  /**
   * Persistent CDP session per page carrying Debugger logpoints. Breakpoints
   * are session-scoped: detaching the session drops every installed breakpoint.
   */
  readonly logpointSessions: WeakMap<DevtoolsPage, DevtoolsCdpSession>;
  /** Breakpoint ids installed by `devtools_set_logpoints`, per page. */
  readonly logpointBreakpoints: WeakMap<DevtoolsPage, string[]>;
  /** WebMCP tools observed while the domain was enabled, keyed by tool id. */
  readonly webmcpTools: Map<string, WebmcpToolInfo>;
  /**
   * Feature-scoped persistent CDP sessions per page, keyed by a stable feature
   * name. CDP overrides and event listeners live on the session, so features
   * such as Overlay, Animation, and event breakpoints must keep one session
   * alive instead of creating a one-shot session per call.
   */
  readonly featureSessions: WeakMap<DevtoolsPage, Map<string, DevtoolsCdpSession>>;
}

/** Everything a devtools handler needs: lazy page access plus cross-call state. */
export interface DevtoolsContext {
  readonly deps: DevtoolsDeps;
  readonly state: DevtoolsState;
}

export function createDevtoolsState(): DevtoolsState {
  return {
    uidMaps: new WeakMap<DevtoolsPage, Map<string, number>>(),
    screencasts: new Map<string, ScreencastSession>(),
    emulationSessions: new WeakMap<DevtoolsPage, DevtoolsCdpSession>(),
    logpointSessions: new WeakMap<DevtoolsPage, DevtoolsCdpSession>(),
    logpointBreakpoints: new WeakMap<DevtoolsPage, string[]>(),
    webmcpTools: new Map<string, WebmcpToolInfo>(),
    featureSessions: new WeakMap<DevtoolsPage, Map<string, DevtoolsCdpSession>>(),
  };
}

/**
 * Adapt the collector's page to the narrow interface.
 *
 * Puppeteer's overloaded `evaluate` signature is not structurally assignable to
 * the simplified interface, so the cast is deliberate and contained here.
 */
const adapterCache = new WeakMap<object, DevtoolsPage>();

export function adaptPage(page: unknown): DevtoolsPage {
  // uid maps are keyed by adapter identity, so callers that resolve the same
  // page repeatedly (manifest getPage) must receive the same adapter object.
  const key =
    page !== null && (typeof page === 'object' || typeof page === 'function')
      ? (page as object)
      : null;
  if (key !== null) {
    const cached = adapterCache.get(key);
    if (cached !== undefined) return cached;
  }
  const concrete = page as {
    url(): string;
    createCDPSession(): Promise<DevtoolsCdpSession>;
    evaluate(expression: string, ...args: unknown[]): Promise<unknown>;
    close?(): Promise<void>;
    browser?(): DevtoolsBrowser | undefined;
  };
  const closeFn = concrete.close?.bind(concrete);
  const browserFn = concrete.browser?.bind(concrete);
  const adapter: DevtoolsPage = {
    url: () => concrete.url(),
    createCDPSession: () => concrete.createCDPSession(),
    evaluate: (expression, ...args) => concrete.evaluate(expression, ...args),
    ...(closeFn ? { close: closeFn } : {}),
    ...(browserFn ? { browser: () => browserFn() } : {}),
    raw: page,
  };
  if (key !== null) adapterCache.set(key, adapter);
  return adapter;
}

/** Run `fn` against a fresh CDP session and always detach it. */
export async function withSession<T>(
  deps: DevtoolsDeps,
  fn: (session: DevtoolsCdpSession, page: DevtoolsPage) => Promise<T>,
  scope: DevtoolsSessionScope = 'page',
): Promise<T> {
  const page = await deps.getPage().catch((error: unknown) => {
    throw new ToolError('PREREQUISITE', 'No active browser page is available.', {
      cause: error instanceof Error ? error : undefined,
    });
  });
  let session: DevtoolsCdpSession;
  try {
    if (scope === 'browser') {
      const browserTarget = page.browser?.()?.target?.();
      if (browserTarget === undefined) {
        throw new ToolError(
          'PREREQUISITE',
          'The active browser does not expose a browser-level CDP target.',
        );
      }
      session = await browserTarget.createCDPSession();
    } else {
      session = await page.createCDPSession();
    }
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError('CONNECTION', 'Failed to create a CDP ' + scope + ' session.', {
      cause: error instanceof Error ? error : undefined,
    });
  }
  try {
    return await fn(session, page);
  } finally {
    await session.detach().catch(() => undefined);
  }
}

/**
 * Run `fn` against a CDP session that stays attached for the life of the page,
 * keyed by `feature`. Use for commands whose effect dies with the session
 * (overlays, animation playback, event listeners).
 */
export async function withFeatureSession<T>(
  ctx: DevtoolsContext,
  feature: string,
  fn: (session: DevtoolsCdpSession, page: DevtoolsPage) => Promise<T>,
): Promise<T> {
  const page = await ctx.deps.getPage().catch((error: unknown) => {
    throw new ToolError('PREREQUISITE', 'No active browser page is available.', {
      cause: error instanceof Error ? error : undefined,
    });
  });
  let byFeature = ctx.state.featureSessions.get(page);
  if (byFeature === undefined) {
    byFeature = new Map();
    ctx.state.featureSessions.set(page, byFeature);
  }
  let session = byFeature.get(feature);
  if (session === undefined) {
    try {
      session = await page.createCDPSession();
    } catch (error) {
      throw new ToolError('CONNECTION', `Failed to create a CDP session for ${feature}.`, {
        cause: error instanceof Error ? error : undefined,
      });
    }
    byFeature.set(feature, session);
  }
  return fn(session, page);
}

/** Narrow an unknown CDP payload to an object (never throws). */
export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** Narrow an unknown CDP payload to an array (never throws). */
export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Read a string property from an unknown object payload. */
export function readString(value: unknown, key: string): string | undefined {
  const record = asRecord(value);
  const candidate = record[key];
  return typeof candidate === 'string' ? candidate : undefined;
}

/** Read a number property from an unknown object payload. */
export function readNumber(value: unknown, key: string): number | undefined {
  const record = asRecord(value);
  const candidate = record[key];
  return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : undefined;
}

/** Map a CDP rejection to a classified ToolError. */
export function cdpError(method: string, error: unknown): ToolError {
  const message = error instanceof Error ? error.message : String(error);
  const code = /not (found|supported|implemented)|wasn't found|does not exist/i.test(message)
    ? 'PREREQUISITE'
    : 'RUNTIME';
  return new ToolError(code, `CDP ${method} failed: ${message}`, {
    cause: error instanceof Error ? error : undefined,
    details: { method },
  });
}
