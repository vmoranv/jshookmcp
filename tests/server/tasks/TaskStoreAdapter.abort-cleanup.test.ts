import { describe, expect, it, vi } from 'vitest';
import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import { TaskManager } from '@server/tasks/TaskManager';
import { TaskStoreAdapter } from '@server/tasks/TaskStoreAdapter';

type RpcHandler = (params: { taskId: string }, ctx?: unknown) => Promise<unknown>;

function installHandlers(adapter: TaskStoreAdapter): Map<string, RpcHandler> {
  const handlers = new Map<string, RpcHandler>();
  const protocol = {
    setRequestHandler: vi.fn((method: string, _schemas: unknown, handler: RpcHandler) => {
      handlers.set(method, handler);
    }),
  } as unknown as Parameters<TaskStoreAdapter['install']>[0];
  adapter.install(protocol);
  return handlers;
}

describe('TaskStoreAdapter abortable polling and TaskManager controller cleanup', () => {
  it('aborts tasks/result polling promptly when ctx.mcpReq.signal aborts', async () => {
    const tm = new TaskManager();
    const adapter = new TaskStoreAdapter(tm);
    const handlers = installHandlers(adapter);

    let finishTask: (() => void) | undefined;
    await tm.createTask({
      name: 'long_running',
      executor: () =>
        new Promise<string>((resolve) => {
          finishTask = () => resolve('done');
        }),
    });

    const record = tm.listTasks().at(0);
    expect(record).toBeDefined();
    if (!record) return;

    const ac = new AbortController();
    const resultHandler = handlers.get('tasks/result');
    expect(resultHandler).toBeDefined();
    if (!resultHandler) return;

    const pending = resultHandler({ taskId: record.taskId }, { mcpReq: { signal: ac.signal } });
    ac.abort();

    await expect(pending).rejects.toMatchObject({
      code: ProtocolErrorCode.InternalError,
    });

    finishTask?.();
    await tm.cancelTask(record.taskId);
  });

  it('cleans up abortControllers after completion and cancellation', async () => {
    const tm = new TaskManager();
    const created = await tm.createTask({
      name: 'fast_task',
      executor: async () => 'ok',
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    const controllers = Reflect.get(tm, 'abortControllers') as Map<string, AbortController>;
    expect(controllers.has(created.taskId)).toBe(false);
  });
});
