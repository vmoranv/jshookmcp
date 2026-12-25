import { createToolHandlerMap } from '@server/ToolHandlerMap';
import type { MCPServerContext } from '@server/MCPServer.context';

/**
 * Wire router dispatch handlers for built-in and extension tools.
 *
 * Built-in tools resolve via `createToolHandlerMap`; extension tools bind their
 * recorded handler directly. Safe for partial contexts where `extensionToolsByName`
 * or `router` may be stubbed.
 */
export function wireDispatchHandlers(ctx: MCPServerContext, dispatchable: readonly string[]): void {
  if (!ctx.router || dispatchable.length === 0) return;

  const extensionTools = ctx.extensionToolsByName;
  const builtinNames = new Set(dispatchable.filter((name) => !extensionTools?.has(name)));
  if (builtinNames.size > 0 && ctx.handlerDeps) {
    ctx.router.addHandlers(createToolHandlerMap(ctx.handlerDeps, builtinNames));
  }
  if (!extensionTools) return;

  for (const name of dispatchable) {
    const record = extensionTools.get(name);
    if (record?.handler) {
      ctx.router.addHandlers({
        [name]: record.handler as Parameters<typeof ctx.router.addHandlers>[0][string],
      });
    }
  }
}
