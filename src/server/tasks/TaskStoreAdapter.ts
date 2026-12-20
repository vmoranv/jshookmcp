/**
 * Adapter bridging our internal {@link TaskManager} to the 2025-11-25 task
 * wire methods (legacy-era interoperability surface).
 *
 * v2 removed the SDK's experimental taskStore integration (SEP-2663 — tasks
 * moved to the Extensions Track), so the four legacy methods are installed
 * explicitly via `setRequestHandler` with the deprecated-but-exported wire
 * schemas from `@modelcontextprotocol/core`. On 2026-07-28 connections the
 * protocol layer answers inbound `tasks/*` with `-32601` before these handlers
 * matter; Phase E adds the `io.modelcontextprotocol/tasks` extension for the
 * modern era.
 *
 * @module TaskStoreAdapter
 */
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { Server, Task } from '@modelcontextprotocol/server';
import {
  CancelTaskResultSchema,
  GetTaskPayloadResultSchema,
  GetTaskResultSchema,
  ListTasksResultSchema,
} from '@modelcontextprotocol/core';
import { z } from 'zod';

// The 2025-11-25 task request schemas bundle the method literal into the
// params object, which does not fit the custom-method (params-only) form.
// The wire params are minimal, so restate them locally.
const TaskIdParamsSchema = z.object({ taskId: z.string() });
const ListTasksParamsSchema = z.object({ cursor: z.string().optional() });
import type { TaskManager, TaskRecord } from './TaskManager';

const MAX_RESULT_WAIT_MS = 30_000;
// Start at the domain-side poll granularity (10ms) so SDK tasks/result wakes
// promptly after a task settles, then back off to bound the cost of a
// never-settling task (a 10ms fixed interval spins ~3000 times per request).
const RESULT_POLL_INTERVAL_MS = 10;
const RESULT_POLL_MAX_INTERVAL_MS = 100;
const TERMINAL_STATUSES = new Set<TaskRecord['status']>(['completed', 'failed', 'cancelled']);

interface RequestAbortCarrier {
  signal?: AbortSignal;
  mcpReq?: {
    signal?: AbortSignal;
  };
  http?: {
    req?: {
      signal?: AbortSignal;
    };
  };
}

/**
 * Resolve the request cancellation signal from an MCP SDK v2 `ServerContext`
 * (`ctx.mcpReq.signal` / `ctx.http?.req?.signal`) or a top-level `{ signal }` context.
 *
 * @param ctx - Protocol request handler context.
 * @returns Active request `AbortSignal`, if present.
 */
function resolveRequestSignal(ctx: unknown): AbortSignal | undefined {
  if (!ctx || typeof ctx !== 'object') {
    return undefined;
  }
  const carrier = ctx as RequestAbortCarrier;
  return carrier.mcpReq?.signal ?? carrier.signal ?? carrier.http?.req?.signal;
}

/**
 * Throw a protocol error if the caller's RPC request signal has already aborted.
 *
 * @param signal - Optional request abort signal from the protocol layer.
 * @param taskId - Target task identifier for diagnostics.
 */
function throwIfRequestAborted(signal: AbortSignal | undefined, taskId: string): void {
  if (signal?.aborted) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      `Task result request aborted while waiting for task: ${taskId}`,
    );
  }
}

/**
 * Sleep for `ms` milliseconds or abort immediately when `signal` fires.
 *
 * @param ms - Poll backoff duration in milliseconds.
 * @param signal - Optional request abort signal from the protocol context.
 * @param taskId - Target task identifier for diagnostics.
 */
async function sleepWithAbort(
  ms: number,
  signal: AbortSignal | undefined,
  taskId: string,
): Promise<void> {
  throwIfRequestAborted(signal, taskId);
  await new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const unrefable = timer as { unref?: () => void };
    if (typeof unrefable.unref === 'function') {
      unrefable.unref();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  throwIfRequestAborted(signal, taskId);
}

function invalidTask(taskId: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown task: ${taskId}`);
}

/**
 * Adapts a {@link TaskManager} to the legacy (2025-11-25) task method surface.
 *
 * Tasks created here are store-driven: they stay `working` until the task
 * flow settles them via `storeTaskResult` / `updateTaskStatus`. Tasks created
 * internally by long-running tools (with an executor) settle themselves and
 * are surfaced through the same read paths. Session binding: the SDK context's
 * transport-provided sessionId scopes visibility per caller.
 */
export class TaskStoreAdapter {
  private readonly taskManager: TaskManager;

  constructor(taskManager: TaskManager) {
    this.taskManager = taskManager;
  }

  /**
   * Install the legacy `tasks/get | tasks/result | tasks/list | tasks/cancel`
   * handlers onto the low-level protocol server (explicit-schema custom-method
   * form — the typed method maps exclude task methods by design).
   */
  install(protocol: Pick<Server, 'setRequestHandler'>): void {
    protocol.setRequestHandler(
      'tasks/get',
      { params: TaskIdParamsSchema, result: GetTaskResultSchema },
      // Task result schemas are flat — the task fields sit at the result top level.
      (params, ctx) => this.getTaskOrThrow(params.taskId, ctx?.sessionId),
    );

    protocol.setRequestHandler(
      'tasks/result',
      { params: TaskIdParamsSchema, result: GetTaskPayloadResultSchema },
      async (params, ctx) => {
        const requestSignal = resolveRequestSignal(ctx);
        throwIfRequestAborted(requestSignal, params.taskId);
        const deadline = Date.now() + MAX_RESULT_WAIT_MS;
        let payload = this.taskManager.getTaskPayload(params.taskId, ctx?.sessionId);
        let pollIntervalMs = RESULT_POLL_INTERVAL_MS;
        while (payload && !TERMINAL_STATUSES.has(payload.status) && Date.now() < deadline) {
          await sleepWithAbort(pollIntervalMs, requestSignal, params.taskId);
          throwIfRequestAborted(requestSignal, params.taskId);
          pollIntervalMs = Math.min(RESULT_POLL_MAX_INTERVAL_MS, pollIntervalMs * 2);
          payload = this.taskManager.getTaskPayload(params.taskId, ctx?.sessionId);
        }
        if (!payload) {
          throw invalidTask(params.taskId);
        }
        if (!TERMINAL_STATUSES.has(payload.status)) {
          throw new ProtocolError(
            ProtocolErrorCode.InternalError,
            `Task result timed out while task remained ${payload.status}: ${params.taskId}`,
          );
        }
        if (payload.status === 'failed') {
          throw new ProtocolError(ProtocolErrorCode.InternalError, payload.error ?? 'Task failed');
        }
        if (payload.status === 'cancelled') {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Task cancelled: ${params.taskId}`,
          );
        }
        const relatedTaskMeta = {
          ['io.modelcontextprotocol/related-task']: { taskId: params.taskId },
        };
        if (payload.result === undefined) return { _meta: relatedTaskMeta };
        if (
          typeof payload.result !== 'object' ||
          payload.result === null ||
          Array.isArray(payload.result)
        ) {
          return {
            content: [{ type: 'text', text: String(payload.result) }],
            _meta: relatedTaskMeta,
          };
        }
        const result = payload.result as Record<string, unknown>;
        return {
          ...result,
          _meta: {
            ...(typeof result._meta === 'object' && result._meta !== null ? result._meta : {}),
            ...relatedTaskMeta,
          },
        };
      },
    );

    protocol.setRequestHandler(
      'tasks/list',
      { params: ListTasksParamsSchema, result: ListTasksResultSchema },
      (_params, ctx) => ({
        tasks: this.taskManager.listTasks(ctx?.sessionId).map((r) => this.toSdkTask(r)),
        // No pagination — all tasks fit in a single page for our use case.
      }),
    );

    protocol.setRequestHandler(
      'tasks/cancel',
      { params: TaskIdParamsSchema, result: CancelTaskResultSchema },
      async (params, ctx) => {
        const task = this.taskManager.getTask(params.taskId, ctx?.sessionId);
        if (!task || task.status !== 'working') {
          throw invalidTask(params.taskId);
        }
        const cancelled = await this.taskManager.cancelTask(params.taskId, ctx?.sessionId);
        if (!cancelled) {
          throw invalidTask(params.taskId);
        }
        // CancelTaskResult is flat — the task fields sit at the result top level.
        const cancelledTask = this.taskManager.getTask(params.taskId, ctx?.sessionId);
        if (!cancelledTask) {
          throw invalidTask(params.taskId);
        }
        return this.toSdkTask(cancelledTask);
      },
    );
  }

  /** Store-driven settle hooks — used by future tool-task integrations. */

  storeTaskResult(taskId: string, status: 'completed' | 'failed', result: unknown): boolean {
    return this.taskManager.setTaskResult(taskId, status, result);
  }

  getTaskResult(taskId: string): {
    status: TaskRecord['status'];
    result?: unknown;
    error?: string;
  } {
    const payload = this.taskManager.getTaskPayload(taskId);
    if (!payload) {
      throw invalidTask(taskId);
    }
    return payload;
  }

  private getTaskOrThrow(taskId: string, callerSession?: string | null): Task {
    const record = this.taskManager.getTask(taskId, callerSession);
    if (!record) {
      throw invalidTask(taskId);
    }
    return this.toSdkTask(record);
  }

  /** Convert our {@link TaskRecord} to the wire {@link Task} shape. */
  private toSdkTask<T>(record: TaskRecord<T>): Task {
    return {
      taskId: record.taskId,
      status: record.status,
      ttl: record.ttl,
      createdAt: record.createdAt,
      lastUpdatedAt: record.lastUpdatedAt,
      ...(record.pollInterval !== undefined ? { pollInterval: record.pollInterval } : {}),
      ...(record.message !== undefined ? { statusMessage: record.message } : {}),
    };
  }
}
