import type { QuickJSContext, QuickJSHandle } from 'quickjs-emscripten';
import { SANDBOX_EXEC_TIMEOUT_MS, SANDBOX_MEMORY_LIMIT_MB } from '@src/constants';

export interface QuickJSExecutionOptions {
  timeoutMs?: number;
  memoryLimitBytes?: number;
}

export interface QuickJSExecutionResult {
  ok: boolean;
  output?: unknown;
  error?: string;
  timedOut: boolean;
  durationMs: number;
  logs: string[];
}

type QuickJSModule = Awaited<ReturnType<typeof import('quickjs-emscripten').getQuickJS>>;
type ContextInitializer = (context: QuickJSContext, logs: string[]) => void;

let quickjsPromise: Promise<QuickJSModule> | null = null;

function getQuickJS(): Promise<QuickJSModule> {
  if (!quickjsPromise) {
    quickjsPromise = import('quickjs-emscripten').then((module) => module.getQuickJS());
  }
  return quickjsPromise;
}

function disposeEvalResult(result: unknown): void {
  const handles = result as { value?: QuickJSHandle; error?: QuickJSHandle };
  handles.value?.dispose();
  handles.error?.dispose();
}

function dumpValue(context: QuickJSContext, handle: QuickJSHandle): unknown {
  const type = context.typeof(handle);
  if (type === 'undefined') return undefined;
  if (type === 'number') return context.getNumber(handle);
  if (type === 'string') return context.getString(handle);
  return context.dump(handle);
}

export async function executeQuickJS(
  code: string,
  options: QuickJSExecutionOptions = {},
  initializeContext: ContextInitializer = () => {},
): Promise<QuickJSExecutionResult> {
  const timeoutMs = options.timeoutMs ?? SANDBOX_EXEC_TIMEOUT_MS;
  const memoryLimitBytes = options.memoryLimitBytes ?? SANDBOX_MEMORY_LIMIT_MB * 1024 * 1024;
  const startTime = Date.now();
  const logs: string[] = [];
  const timeoutState = { timedOut: false };

  let runtime: Awaited<ReturnType<QuickJSModule['newRuntime']>> | undefined;
  let context: QuickJSContext | undefined;

  try {
    const QuickJS = await getQuickJS();
    runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(memoryLimitBytes);
    runtime.setInterruptHandler(() => {
      timeoutState.timedOut = Date.now() - startTime > timeoutMs;
      return timeoutState.timedOut;
    });
    const activeContext = runtime.newContext();
    context = activeContext;

    const consoleObject = activeContext.newObject();
    const logFunction = activeContext.newFunction('log', (...args: QuickJSHandle[]) => {
      logs.push(
        args
          .map((argument) => {
            const value = dumpValue(activeContext, argument);
            return typeof value === 'string' ? value : JSON.stringify(value);
          })
          .join(' '),
      );
    });
    activeContext.setProp(consoleObject, 'log', logFunction);
    activeContext.setProp(consoleObject, 'warn', logFunction);
    activeContext.setProp(consoleObject, 'error', logFunction);
    activeContext.setProp(activeContext.global, 'console', consoleObject);
    logFunction.dispose();
    consoleObject.dispose();

    initializeContext(activeContext, logs);
    const result = activeContext.evalCode(code, 'sandbox-eval.js');
    if (result.error) {
      const error = activeContext.dump(result.error);
      disposeEvalResult(result);
      return {
        ok: false,
        error: timeoutState.timedOut
          ? 'Execution timed out'
          : typeof error === 'string'
            ? error
            : String(JSON.stringify(error)),
        timedOut: timeoutState.timedOut,
        durationMs: Date.now() - startTime,
        logs,
      };
    }

    const output = dumpValue(activeContext, result.value);
    disposeEvalResult(result);
    return { ok: true, output, timedOut: false, durationMs: Date.now() - startTime, logs };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      timedOut: timeoutState.timedOut,
      durationMs: Date.now() - startTime,
      logs,
    };
  } finally {
    context?.dispose();
    runtime?.dispose();
  }
}
