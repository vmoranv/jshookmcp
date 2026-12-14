/**
 * ExecutionSandbox — executes untrusted JavaScript in the QuickJS WASM runtime.
 *
 * Node's vm module is not a security boundary. QuickJS keeps guest code away
 * from the worker's Node.js realm, and execution retains memory, time, and
 * concurrency limits.
 */

import { cpuLimit } from '@utils/concurrency';
import { SANDBOX_EXEC_TIMEOUT_MS, SANDBOX_MEMORY_LIMIT_MB } from '@src/constants';
import { executeQuickJS } from '@modules/security/QuickJSExecutor';

export interface SandboxExecuteRequest {
  /** JavaScript code to execute */
  code: string;
  /** Execution timeout in ms (default: 5000) */
  timeoutMs?: number;
  /** Memory limit in MB (default: 128) */
  memoryLimitMB?: number;
}

export interface SandboxExecuteResult {
  ok: boolean;
  output?: unknown;
  error?: string;
  timedOut: boolean;
  durationMs: number;
}

export class ExecutionSandbox {
  /** Execute untrusted JavaScript in QuickJS with global concurrency control. */
  async execute(request: SandboxExecuteRequest): Promise<SandboxExecuteResult> {
    return cpuLimit(async () => {
      const result = await executeQuickJS(request.code, {
        timeoutMs: request.timeoutMs ?? SANDBOX_EXEC_TIMEOUT_MS,
        memoryLimitBytes: (request.memoryLimitMB ?? SANDBOX_MEMORY_LIMIT_MB) * 1024 * 1024,
      });

      return {
        ok: result.ok,
        output: result.output,
        error: result.error,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
      };
    });
  }
}
