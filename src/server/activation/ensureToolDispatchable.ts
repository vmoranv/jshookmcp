import { createToolHandlerMap } from '@server/ToolHandlerMap';
import type { MCPServerContext } from '@server/MCPServer.context';
import { noteWarmedTool } from '@server/activation/toolListMutation';
import { normalizeToolName } from '@server/MCPServer.search.validation';
import { isRegistryInitialised } from '@server/registry/state';

function wireDispatchHandlers(ctx: MCPServerContext, dispatchable: readonly string[]): void {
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

/**
 * Ensure `rawToolName` has a dispatch handler installed in `ctx.router`
 * without mutating `tools/list` (prompt-cache safe).
 *
 * Orchestrators (`WorkflowEngine`, `MacroRunner`, `ReverseSessionHandlers`,
 * `WorkflowHandlers`, `LiveStateFetcher`) invoke tools directly through
 * `executeToolWithTracking` even in the default `search` profile where domain
 * manifests are lazily loaded and handlers are not yet wired into `ctx.router`.
 *
 * Returns `true` when the tool is dispatchable (or when `ctx` is a partial
 * test stub without a router), and `false` when no handler could be wired.
 */
export async function ensureToolDispatchable(
  ctx: MCPServerContext | undefined,
  rawToolName: string,
): Promise<boolean> {
  if (!ctx?.router || typeof ctx.router.has !== 'function') {
    return true;
  }

  const toolName = normalizeToolName(rawToolName);
  if (ctx.router.has(toolName)) {
    return true;
  }

  // Extension tools live outside the static search catalog.
  const extRecord = ctx.extensionToolsByName?.get(toolName);
  if (extRecord?.handler) {
    wireDispatchHandlers(ctx, [toolName]);
    if (ctx.router.has(toolName)) {
      if (!ctx.activatedToolNames?.has(toolName)) {
        noteWarmedTool(ctx, toolName);
      }
      ctx.enabledDomains?.add(extRecord.domain);
      return true;
    }
    return false;
  }

  if (!isRegistryInitialised()) {
    return false;
  }

  const { loadSearchCatalog } = await import('@server/registry/SearchCatalog');
  const catalog = await loadSearchCatalog();
  const domain = catalog.entryByName.get(toolName)?.domain;
  if (domain && typeof ctx.ensureDomainLoaded === 'function') {
    await ctx.ensureDomainLoaded(domain);
  }

  wireDispatchHandlers(ctx, [toolName]);
  if (ctx.router.has(toolName)) {
    if (!ctx.activatedToolNames?.has(toolName)) {
      noteWarmedTool(ctx, toolName);
    }
    if (domain) {
      ctx.enabledDomains?.add(domain);
    }
    return true;
  }
  return false;
}
