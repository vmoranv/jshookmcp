import { logger } from '@utils/logger';
import { NetworkMonitor } from '@modules/monitor/NetworkMonitor';
import { PlaywrightNetworkMonitor } from '@modules/monitor/PlaywrightNetworkMonitor';
import type { CDPSessionLike } from '@modules/browser/CDPSessionLike';
import type { NetworkMonitorLike } from '@modules/monitor/NetworkMonitor.types';
import type {
  ConsoleMessage,
  ConsoleMessageAddedEvent,
  ExceptionInfo,
  PageFrameNavigatedEvent,
  PlaywrightConsoleMessageLike,
  PlaywrightConsolePageLike,
  PlaywrightFrameLike,
  RuntimeConsoleApiCalledEvent,
  RuntimeExceptionThrownEvent,
  StackFrame,
  CdpRemoteObject,
} from './ConsoleMonitor.types';

type PlaywrightNetworkMonitorPage = ConstructorParameters<typeof PlaywrightNetworkMonitor>[0];

interface SessionCoreContext {
  cdpSession: CDPSessionLike | null;
  networkMonitor: NetworkMonitorLike | null;
  playwrightNetworkMonitor: PlaywrightNetworkMonitor | null;
  playwrightPage: unknown;
  playwrightConsoleHandler: ((msg: PlaywrightConsoleMessageLike) => void) | null;
  playwrightErrorHandler: ((error: Error) => void) | null;
  playwrightFrameNavigatedHandler?: ((frame: PlaywrightFrameLike) => void) | null;
  usingManagedTargetSession: boolean;
  messages: ConsoleMessage[];
  // Message snapshots for the most recent main-frame navigations, oldest first.
  preservedNavigations: ConsoleMessage[][];
  MAX_PRESERVED_NAVIGATIONS: number;
  exceptions: ExceptionInfo[];
  MAX_MESSAGES: number;
  MAX_EXCEPTIONS: number;
  lastEnableOptions: { enableNetwork?: boolean; enableExceptions?: boolean };
  /** Remembered ExtraInfo opt-in so newly created network monitors inherit it. */
  captureExtraInfoOptIn?: boolean;
  formatRemoteObject(obj: CdpRemoteObject): string;
  extractValue(obj: CdpRemoteObject): unknown;
  // Stored so disableCore() can detach them. Re-enabling the same managed
  // target session otherwise accumulates duplicate listeners.
  cdpDisconnectedHandler?: (() => void) | null;
  cdpConsoleApiCalledHandler?: ((params: RuntimeConsoleApiCalledEvent) => void) | null;
  cdpConsoleMessageHandler?: ((params: ConsoleMessageAddedEvent) => void) | null;
  cdpExceptionHandler?: ((params: RuntimeExceptionThrownEvent) => void) | null;
  cdpFrameNavigatedHandler?: ((params: PageFrameNavigatedEvent) => void) | null;
}

function asSessionCtx(ctx: unknown): SessionCoreContext {
  return ctx as SessionCoreContext;
}

/**
 * Monotonic message counter scoped to one monitor state. Kept off the state
 * shape so no consumer needs to know about it; a WeakMap lets old monitors be
 * collected.
 */
const messageCounters = new WeakMap<object, number>();

function pushMessage(state: SessionCoreContext, message: ConsoleMessage): void {
  const next = (messageCounters.get(state) ?? 0) + 1;
  messageCounters.set(state, next);
  state.messages.push({ ...message, id: `msg-${next}` });
  if (state.messages.length > state.MAX_MESSAGES) {
    state.messages = state.messages.slice(-Math.floor(state.MAX_MESSAGES / 2));
  }
}

/**
 * Append a message captured outside this monitor's own CDP session — for
 * example DevTools logpoints, whose console output is delivered only to the
 * debugging session. The message joins the same buffer (and id sequence) as
 * natively captured messages, so console_get_logs / devtools_get_console_message
 * can read it without special cases.
 */
export function appendExternalConsoleMessage(
  ctx: unknown,
  message: Omit<ConsoleMessage, 'id'>,
): void {
  pushMessage(asSessionCtx(ctx), message);
}

/**
 * Move the live buffer into the preserved-navigation ring on a main-frame
 * navigation, keeping only the newest `MAX_PRESERVED_NAVIGATIONS` snapshots.
 * Message objects (and therefore ids) are moved by reference, so ids from a
 * previous navigation stay retrievable and the id counter keeps advancing.
 */
function archiveNavigationMessages(state: SessionCoreContext): void {
  if (state.messages.length === 0) {
    return;
  }
  state.preservedNavigations.push(state.messages);
  const overflow = state.preservedNavigations.length - state.MAX_PRESERVED_NAVIGATIONS;
  if (overflow > 0) {
    state.preservedNavigations.splice(0, overflow);
  }
  state.messages = [];
}

function isPlaywrightMainFrame(
  page: PlaywrightConsolePageLike,
  frame: PlaywrightFrameLike | null | undefined,
): boolean {
  if (!frame) {
    return false;
  }
  if (typeof frame.parentFrame === 'function') {
    return frame.parentFrame() === null;
  }
  if (typeof page.mainFrame === 'function') {
    return page.mainFrame() === frame;
  }
  return false;
}

function attachPlaywrightNavigationListener(
  state: SessionCoreContext,
  page: PlaywrightConsolePageLike,
): void {
  if (state.playwrightFrameNavigatedHandler) {
    return;
  }
  const handler = (frame: PlaywrightFrameLike): void => {
    if (!isPlaywrightMainFrame(page, frame)) {
      return;
    }
    archiveNavigationMessages(state);
  };
  state.playwrightFrameNavigatedHandler = handler;
  try {
    page.on('framenavigated', handler);
  } catch (error) {
    state.playwrightFrameNavigatedHandler = null;
    logger.warn('Failed to attach Playwright navigation listener:', error);
  }
}

/**
 * Detach the Playwright `framenavigated` listener. Pass the page explicitly
 * when the monitor is switching pages, before `playwrightPage` is replaced.
 */
export function detachPlaywrightNavigationListener(ctx: unknown, page?: unknown): void {
  const state = asSessionCtx(ctx);
  const handler = state.playwrightFrameNavigatedHandler;
  state.playwrightFrameNavigatedHandler = null;
  if (!handler) {
    return;
  }
  const target = (page ?? state.playwrightPage) as PlaywrightConsolePageLike | null;
  if (!target) {
    return;
  }
  try {
    target.off('framenavigated', handler);
  } catch {
    /* best-effort detach during a page switch */
  }
}

function detachCdpHandlers(state: SessionCoreContext, session: CDPSessionLike | null): void {
  if (!session) {
    return;
  }
  const detach = (
    event: string,
    handler: ((...args: never[]) => void) | null | undefined,
  ): void => {
    if (!handler) {
      return;
    }
    try {
      session.off(event, handler as (payload: unknown) => void);
    } catch {
      /* best-effort detach during shutdown */
    }
  };
  detach('disconnected', state.cdpDisconnectedHandler);
  detach('Runtime.consoleAPICalled', state.cdpConsoleApiCalledHandler);
  detach('Console.messageAdded', state.cdpConsoleMessageHandler);
  detach('Runtime.exceptionThrown', state.cdpExceptionHandler);
  detach('Page.frameNavigated', state.cdpFrameNavigatedHandler);
  state.cdpDisconnectedHandler = null;
  state.cdpConsoleApiCalledHandler = null;
  state.cdpConsoleMessageHandler = null;
  state.cdpExceptionHandler = null;
  state.cdpFrameNavigatedHandler = null;
}

export async function doEnableCdpCore(
  ctx: unknown,
  session: CDPSessionLike,
  managed: boolean,
  options?: { enableNetwork?: boolean; enableExceptions?: boolean },
): Promise<void> {
  const state = asSessionCtx(ctx);
  // Drop listeners from a previous session before replacing it.
  if (state.cdpSession && state.cdpSession !== session) {
    detachCdpHandlers(state, state.cdpSession);
  }
  state.cdpSession = session;
  state.usingManagedTargetSession = managed;
  state.lastEnableOptions = { ...options };

  const disconnectedHandler = (): void => {
    logger.warn('ConsoleMonitor CDP session disconnected');
    // Guard against a stale zombie session's late 'disconnected' event
    // clobbering a newer session installed after reinitialization.
    if (state.cdpSession === session) {
      state.cdpSession = null;
      state.networkMonitor = null;
      state.usingManagedTargetSession = false;
    }
  };
  state.cdpDisconnectedHandler = disconnectedHandler;
  session.on('disconnected', disconnectedHandler);

  await cdpSendWithTimeout(session, 'Runtime.enable', {}, 5000);
  await cdpSendWithTimeout(session, 'Console.enable', {}, 5000);
  try {
    // Page.frameNavigated is only delivered while the Page domain is enabled.
    await cdpSendWithTimeout(session, 'Page.enable', {}, 5000);
  } catch (error) {
    logger.warn('Failed to enable Page domain for navigation log preservation:', error);
  }

  if (state.cdpSession !== session) {
    // The session disconnected (or was replaced) while the domains were being
    // enabled. Registering listeners now would mutate a dead/stale session.
    logger.warn('ConsoleMonitor CDP session changed during enable; aborting listener setup');
    detachCdpHandlers(state, session);
    return;
  }

  const frameNavigatedHandler = (params: PageFrameNavigatedEvent): void => {
    // Subframe navigations must not archive the live buffer; only a new
    // top-level document signals that the previous page's logs are now history.
    const frame = params?.frame;
    if (!frame || frame.parentId) {
      return;
    }
    archiveNavigationMessages(state);
  };
  state.cdpFrameNavigatedHandler = frameNavigatedHandler;
  session.on('Page.frameNavigated', frameNavigatedHandler);

  const consoleApiCalledHandler = (params: RuntimeConsoleApiCalledEvent): void => {
    const stackTrace: StackFrame[] =
      params.stackTrace?.callFrames?.map((frame) => ({
        functionName: frame.functionName || '(anonymous)',
        url: frame.url,
        lineNumber: frame.lineNumber,
        columnNumber: frame.columnNumber,
      })) || [];
    const message: ConsoleMessage = {
      type: params.type,
      text: params.args.map((arg) => state.formatRemoteObject(arg)).join(' '),
      args: params.args.map((arg) => state.extractValue(arg)),
      timestamp: params.timestamp,
      stackTrace,
      url: stackTrace[0]?.url,
      lineNumber: stackTrace[0]?.lineNumber,
      columnNumber: stackTrace[0]?.columnNumber,
    };
    pushMessage(state, message);
    logger.debug(`Console ${params.type}: ${message.text}`);
  };
  state.cdpConsoleApiCalledHandler = consoleApiCalledHandler;
  session.on('Runtime.consoleAPICalled', consoleApiCalledHandler);

  const consoleMessageHandler = (params: ConsoleMessageAddedEvent): void => {
    const msg = params.message;
    const message: ConsoleMessage = {
      type: msg.level || 'log',
      text: msg.text,
      timestamp: Date.now(),
      url: msg.url,
      lineNumber: msg.line,
      columnNumber: msg.column,
    };
    pushMessage(state, message);
  };
  state.cdpConsoleMessageHandler = consoleMessageHandler;
  session.on('Console.messageAdded', consoleMessageHandler);

  if (options?.enableExceptions !== false) {
    const exceptionHandler = (params: RuntimeExceptionThrownEvent): void => {
      const exception = params.exceptionDetails;
      const stackTrace: StackFrame[] =
        exception.stackTrace?.callFrames?.map((frame) => ({
          functionName: frame.functionName || '(anonymous)',
          url: frame.url,
          lineNumber: frame.lineNumber,
          columnNumber: frame.columnNumber,
        })) || [];
      const exceptionInfo: ExceptionInfo = {
        text: exception.exception?.description || exception.text,
        exceptionId: exception.exceptionId,
        timestamp: Date.now(),
        stackTrace,
        url: exception.url,
        lineNumber: exception.lineNumber,
        columnNumber: exception.columnNumber,
        scriptId: exception.scriptId,
      };
      state.exceptions.push(exceptionInfo);
      if (state.exceptions.length > state.MAX_EXCEPTIONS) {
        state.exceptions = state.exceptions.slice(-Math.floor(state.MAX_EXCEPTIONS / 2));
      }
      logger.error(`Exception thrown: ${exceptionInfo.text}`, {
        url: exceptionInfo.url,
        line: exceptionInfo.lineNumber,
      });
    };
    state.cdpExceptionHandler = exceptionHandler;
    session.on('Runtime.exceptionThrown', exceptionHandler);
  }

  if (options?.enableNetwork) {
    const collectorWithTargets = state as SessionCoreContext & {
      getManagedTargetNetworkMonitor?: () => NetworkMonitorLike | null;
    };
    state.networkMonitor =
      collectorWithTargets.getManagedTargetNetworkMonitor?.() ?? new NetworkMonitor(session);
    if (state.captureExtraInfoOptIn) {
      state.networkMonitor.setCaptureExtraInfo?.(true);
    }
    await state.networkMonitor.enable();
  }

  logger.info('ConsoleMonitor enabled', {
    network: options?.enableNetwork || false,
    exceptions: options?.enableExceptions !== false,
  });
}

export async function enablePlaywrightCore(
  ctx: unknown,
  options?: { enableNetwork?: boolean; enableExceptions?: boolean },
): Promise<void> {
  const state = asSessionCtx(ctx);
  const page = state.playwrightPage as PlaywrightConsolePageLike;

  if (state.playwrightConsoleHandler) {
    attachPlaywrightNavigationListener(state, page);
    if (options?.enableNetwork && !state.playwrightNetworkMonitor) {
      state.playwrightNetworkMonitor = new PlaywrightNetworkMonitor(
        state.playwrightPage as PlaywrightNetworkMonitorPage,
      );
      await state.playwrightNetworkMonitor.enable();
      logger.info('Network monitoring added to existing ConsoleMonitor Playwright session');
    }
    return;
  }

  attachPlaywrightNavigationListener(state, page);
  state.playwrightConsoleHandler = (msg: PlaywrightConsoleMessageLike) => {
    const message: ConsoleMessage = {
      type: msg.type() || 'log',
      text: msg.text(),
      timestamp: Date.now(),
    };
    pushMessage(state, message);
  };
  page.on('console', state.playwrightConsoleHandler);

  if (options?.enableExceptions !== false) {
    state.playwrightErrorHandler = (error: Error) => {
      const exceptionInfo: ExceptionInfo = {
        text: error.message,
        exceptionId: Date.now(),
        timestamp: Date.now(),
      };
      state.exceptions.push(exceptionInfo);
      if (state.exceptions.length > state.MAX_EXCEPTIONS) {
        state.exceptions = state.exceptions.slice(-Math.floor(state.MAX_EXCEPTIONS / 2));
      }
    };
    page.on('pageerror', state.playwrightErrorHandler);
  }

  if (options?.enableNetwork) {
    state.playwrightNetworkMonitor = new PlaywrightNetworkMonitor(
      state.playwrightPage as PlaywrightNetworkMonitorPage,
    );
    await state.playwrightNetworkMonitor.enable();
  }

  logger.info('ConsoleMonitor enabled (Playwright/camoufox mode)', {
    network: options?.enableNetwork || false,
  });
}

export async function disableCore(ctx: unknown): Promise<void> {
  const state = asSessionCtx(ctx);

  if (state.playwrightPage) {
    const page = state.playwrightPage as PlaywrightConsolePageLike;
    detachPlaywrightNavigationListener(state, page);
    if (state.playwrightConsoleHandler) {
      try {
        page.off('console', state.playwrightConsoleHandler);
      } catch {
        /* best-effort detach during shutdown */
      }
      state.playwrightConsoleHandler = null;
    }
    if (state.playwrightErrorHandler) {
      try {
        page.off('pageerror', state.playwrightErrorHandler);
      } catch {
        /* best-effort detach during shutdown */
      }
      state.playwrightErrorHandler = null;
    }
  }

  if (state.playwrightNetworkMonitor) {
    try {
      await state.playwrightNetworkMonitor.disable();
    } catch (error) {
      logger.warn('Failed to disable Playwright network monitor:', error);
    }
    state.playwrightNetworkMonitor = null;
  }

  if (state.cdpSession) {
    const session = state.cdpSession;
    if (state.networkMonitor) {
      try {
        await state.networkMonitor.disable();
      } catch (error) {
        logger.warn('Failed to disable network monitor:', error);
      }
      state.networkMonitor = null;
    }
    try {
      // A zombie session never answers; bound each cleanup step so disable()
      // (including the enable() rollback path) always terminates.
      await cdpSendWithTimeout(session, 'Console.disable', undefined, 5000);
    } catch (error) {
      logger.warn('Failed to disable Console domain:', error);
    }
    try {
      // A zombie session never answers; bound each cleanup step so disable()
      // (including the enable() rollback path) always terminates.
      await cdpSendWithTimeout(session, 'Runtime.disable', undefined, 5000);
    } catch (error) {
      logger.warn('Failed to disable Runtime domain:', error);
    }
    // Detach listeners regardless of whether the domain disables succeeded,
    // otherwise a reused managed target session accumulates duplicates.
    detachCdpHandlers(state, session);
    if (!state.usingManagedTargetSession) {
      try {
        await session.detach();
      } catch (error) {
        logger.warn('Failed to detach ConsoleMonitor CDP session:', error);
      }
    } else {
      logger.debug('ConsoleMonitor released managed target session without detaching target');
    }
    state.cdpSession = null;
    state.usingManagedTargetSession = false;
    logger.info('ConsoleMonitor disabled');
  }
}

export async function cdpSendWithTimeout<T>(
  session: { send(method: string, params?: Record<string, unknown>): Promise<T> },
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = 30000,
): Promise<T> {
  // Clear the timer on every outcome (resolve / timeout / reject) so a session
  // that is enabled/disabled repeatedly does not leak a 30 s timer per command.
  // The abandoned loser keeps a handler so its rejection is not unhandled.
  const operation = params === undefined ? session.send(method) : session.send(method, params);
  void operation.catch(() => undefined);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}
