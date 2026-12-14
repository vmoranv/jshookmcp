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
  let timedOut = false;

  let runtime: Awaited<ReturnType<QuickJSModule['newRuntime']>> | undefined;
  let context: QuickJSContext | undefined;

  try {
    const QuickJS = await getQuickJS();
    runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(memoryLimitBytes);
    runtime.setInterruptHandler(() => {
      timedOut = Date.now() - startTime > timeoutMs;
      return timedOut;
    });
    context = runtime.newContext();

    const consoleObject = context.newObject();
    const logFunction = context.newFunction('log', (...args: QuickJSHandle[]) => {
      logs.push(
        args
          .map((argument) => {
            const value = dumpValue(context!, argument);
            return typeof value === 'string' ? value : JSON.stringify(value);
          })
          .join(' '),
      );
    });
    context.setProp(consoleObject, 'log', logFunction);
    context.setProp(consoleObject, 'warn', logFunction);
    context.setProp(consoleObject, 'error', logFunction);
    context.setProp(context.global, 'console', consoleObject);
    logFunction.dispose();
    consoleObject.dispose();

    initializeContext(context, logs);
    const result = context.evalCode(code, 'sandbox-eval.js');
    if (result.error) {
      const error = context.dump(result.error);
      disposeEvalResult(result);
      return {
        ok: false,
        error: timedOut
          ? 'Execution timed out'
          : typeof error === 'object'
            ? JSON.stringify(error)
            : String(error),
        timedOut,
        durationMs: Date.now() - startTime,
        logs,
      };
    }

    const output = dumpValue(context, result.value);
    disposeEvalResult(result);
    return { ok: true, output, timedOut: false, durationMs: Date.now() - startTime, logs };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      timedOut,
      durationMs: Date.now() - startTime,
      logs,
    };
  } finally {
    context?.dispose();
    runtime?.dispose();
  }
}
