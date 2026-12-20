import { logger } from '@utils/logger';
import { PrerequisiteError } from '@errors/PrerequisiteError';
import { DEBUGGER_WAIT_FOR_PAUSED_TIMEOUT_MS } from '@src/constants';
import type { PausedState } from '@modules/debugger/DebuggerManager.impl.core.class';

type PauseOnExceptionsState = 'none' | 'uncaught' | 'all';

type CDPSessionLike = {
  send(method: string, params?: unknown): Promise<unknown>;
};

interface ExecutionCoreContext {
  enabled: boolean;
  cdpSession: CDPSessionLike | null;
  pauseOnExceptionsState: PauseOnExceptionsState;
  pausedState: PausedState | null;
  pausedResolvers: Array<(state: PausedState) => void>;
  persistentPausedWaiters: Array<(state: PausedState) => void>;
}

interface EvaluateOnCallFrameResult {
  result: {
    value?: unknown;
    [key: string]: unknown;
  };
}

export interface EvaluateOnCallFrameValue {
  value?: unknown;
  [key: string]: unknown;
}

function asExecutionCoreContext(ctx: unknown): ExecutionCoreContext {
  return ctx as ExecutionCoreContext;
}

export async function setPauseOnExceptionsCore(
  ctx: unknown,
  state: PauseOnExceptionsState,
): Promise<void> {
  const coreCtx = asExecutionCoreContext(ctx);

  if (!coreCtx.enabled || !coreCtx.cdpSession) {
    throw new PrerequisiteError('Debugger not enabled');
  }

  try {
    await coreCtx.cdpSession.send('Debugger.setPauseOnExceptions', { state });
    coreCtx.pauseOnExceptionsState = state;
    logger.info(`Pause on exceptions set to: ${state}`);
  } catch (error) {
    logger.error('Failed to set pause on exceptions:', error);
    throw error;
  }
}

export function getPauseOnExceptionsStateCore(ctx: unknown): PauseOnExceptionsState {
  const coreCtx = asExecutionCoreContext(ctx);
  return coreCtx.pauseOnExceptionsState;
}

export async function pauseCore(ctx: unknown): Promise<void> {
  const coreCtx = asExecutionCoreContext(ctx);

  if (!coreCtx.enabled || !coreCtx.cdpSession) {
    throw new PrerequisiteError('Debugger not enabled');
  }

  try {
    await coreCtx.cdpSession.send('Debugger.pause');
    logger.info('Execution paused');
  } catch (error) {
    logger.error('Failed to pause execution:', error);
    throw error;
  }
}

export async function resumeCore(ctx: unknown): Promise<void> {
  const coreCtx = asExecutionCoreContext(ctx);

  if (!coreCtx.enabled || !coreCtx.cdpSession) {
    throw new PrerequisiteError('Debugger not enabled');
  }

  try {
    await coreCtx.cdpSession.send('Debugger.resume');
    logger.info('Execution resumed');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    // CDP throws "Can only perform operation while paused" when not paused
    if (
      msg.includes('not paused') ||
      msg.includes('cannot be resumed') ||
      msg.includes('while paused')
    ) {
      logger.warn('Debugger resume skipped: not currently paused');
      return; // Graceful no-op instead of throwing
    }
    logger.error('Failed to resume execution:', error);
    throw error;
  }
}

export async function stepIntoCore(ctx: unknown): Promise<void> {
  const coreCtx = asExecutionCoreContext(ctx);

  if (!coreCtx.enabled || !coreCtx.cdpSession) {
    throw new PrerequisiteError('Debugger not enabled');
  }

  try {
    await coreCtx.cdpSession.send('Debugger.stepInto');
    logger.info('Step into');
  } catch (error) {
    logger.error('Failed to step into:', error);
    throw error;
  }
}

export async function stepOverCore(ctx: unknown): Promise<void> {
  const coreCtx = asExecutionCoreContext(ctx);

  if (!coreCtx.enabled || !coreCtx.cdpSession) {
    throw new PrerequisiteError('Debugger not enabled');
  }

  try {
    await coreCtx.cdpSession.send('Debugger.stepOver');
    logger.info('Step over');
  } catch (error) {
    logger.error('Failed to step over:', error);
    throw error;
  }
}

export async function stepOutCore(ctx: unknown): Promise<void> {
  const coreCtx = asExecutionCoreContext(ctx);

  if (!coreCtx.enabled || !coreCtx.cdpSession) {
    throw new PrerequisiteError('Debugger not enabled');
  }

  try {
    await coreCtx.cdpSession.send('Debugger.stepOut');
    logger.info('Step out');
  } catch (error) {
    logger.error('Failed to step out:', error);
    throw error;
  }
}

export function getPausedStateCore(ctx: unknown): PausedState | null {
  const coreCtx = asExecutionCoreContext(ctx);
  return coreCtx.pausedState;
}

export function isPausedCore(ctx: unknown): boolean {
  const coreCtx = asExecutionCoreContext(ctx);
  return coreCtx.pausedState !== null;
}

export async function waitForPausedCore(
  ctx: unknown,
  timeout = DEBUGGER_WAIT_FOR_PAUSED_TIMEOUT_MS,
): Promise<PausedState> {
  const coreCtx = asExecutionCoreContext(ctx);

  if (!coreCtx.enabled || !coreCtx.cdpSession) {
    throw new PrerequisiteError('Debugger is not enabled. Call init() or enable() first.');
  }

  if (coreCtx.pausedState) {
    return coreCtx.pausedState;
  }

  const { promise, resolve, reject } = Promise.withResolvers<PausedState>();
  const removeWaiter = (waiter: (state: PausedState) => void): void => {
    const index = coreCtx.pausedResolvers.indexOf(waiter);
    if (index > -1) {
      coreCtx.pausedResolvers.splice(index, 1);
    }
    const persistentIndex = coreCtx.persistentPausedWaiters.indexOf(waiter);
    if (persistentIndex > -1) {
      coreCtx.persistentPausedWaiters.splice(persistentIndex, 1);
    }
  };
  const timer = setTimeout(() => {
    removeWaiter(waiter);
    reject(new Error('Timeout waiting for paused event'));
  }, timeout);
  // Registered in both lists: a pause on the current session resolves via
  // `pausedResolvers`, while a session rebuild that drops `pausedResolvers`
  // (and settles them empty) still lets a pause on the replacement session
  // resolve this waiter through `persistentPausedWaiters`.
  const waiter = (state: PausedState): void => {
    clearTimeout(timer);
    removeWaiter(waiter);
    resolve(state);
  };
  coreCtx.pausedResolvers.push(waiter);
  coreCtx.persistentPausedWaiters.push(waiter);
  return promise;
}

export async function evaluateOnCallFrameCore(
  ctx: unknown,
  params: {
    callFrameId: string;
    expression: string;
    returnByValue?: boolean;
  },
): Promise<EvaluateOnCallFrameValue> {
  const coreCtx = asExecutionCoreContext(ctx);

  if (!coreCtx.enabled || !coreCtx.cdpSession) {
    throw new PrerequisiteError('Debugger not enabled');
  }

  if (!coreCtx.pausedState) {
    throw new PrerequisiteError('Not in paused state');
  }

  try {
    const result = (await coreCtx.cdpSession.send('Debugger.evaluateOnCallFrame', {
      callFrameId: params.callFrameId,
      expression: params.expression,
      returnByValue: params.returnByValue !== false,
    })) as EvaluateOnCallFrameResult;

    logger.info(`Evaluated on call frame: ${params.expression}`, {
      result: result.result.value,
    });

    return result.result as EvaluateOnCallFrameValue;
  } catch (error) {
    logger.error('Failed to evaluate on call frame:', error);
    throw error;
  }
}
