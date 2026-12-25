/**
 * LRU activation budget eviction helper.
 *
 * Extracted under `src/server/activation/` so both `DomainActivationService`
 * and `MCPServer.search.handlers.activate` share one cycle-free implementation.
 */
import { logger } from '@utils/logger';
import { emitBusEvent } from '@server/EventBus';
import type { MCPServerContext } from '@server/MCPServer.context';
import {
  estimateToolTokens,
  getToolLastUsedAt,
  type ActivationBudgetTracker,
} from '@server/MCPServer.search.helpers';
import { loadSearchCatalog } from '@server/registry/SearchCatalog';
import { deactivateToolCore } from '@server/tool-lifecycle';
import { withToolListCause } from '@server/activation/toolListMutation';

/**
 * Evict least-recently-used dynamic tools until an incoming tool fits the
 * activation budget. Tools in `protectedNames` are never evicted; meta-tools
 * live outside `activatedToolNames` and are never candidates.
 *
 * @param ctx Server context holding active tools, router, and event bus.
 * @param budget Active budget tracker for the current activation batch.
 * @param protectedNames Tool names that must not be evicted for this batch.
 * @param incoming Tool and token counts required by the incoming activation.
 * @returns Evicted tool names, or an empty array when no eviction was needed or feasible.
 */
export async function evictForBudget(
  ctx: MCPServerContext,
  budget: ActivationBudgetTracker,
  protectedNames: ReadonlySet<string>,
  incoming: { tools: number; tokens: number },
): Promise<string[]> {
  if (!budget.enforced) return [];
  const fits = () =>
    budget.activeTools + incoming.tools <= budget.maxTools &&
    budget.usedTokens + incoming.tokens <= budget.maxTokens;
  if (fits()) return [];

  const catalog = await loadSearchCatalog();
  const lastUsed = getToolLastUsedAt(ctx);
  // Never-used tools sort oldest (0) and go first; recency keeps hot tools armed.
  const candidates = [...ctx.activatedToolNames]
    .filter((name) => !protectedNames.has(name))
    .toSorted((a, b) => (lastUsed.get(a) ?? 0) - (lastUsed.get(b) ?? 0));

  // Atomicity pre-check: only start evicting when the FULL candidate pool can
  // free enough room. Evicting is irreversible (deactivateToolCore mutates
  // ctx), so a hopeless request must leave every tool armed and fall through
  // to the budgetExceeded path instead of deactivating tools for nothing.
  let potentialTools = 0;
  let potentialTokens = 0;
  for (const name of candidates) {
    const def = ctx.extensionToolsByName.get(name)?.tool ?? catalog.toolByName.get(name);
    if (!def) continue;
    potentialTools += 1;
    potentialTokens += estimateToolTokens(def);
  }
  if (
    budget.activeTools - potentialTools + incoming.tools > budget.maxTools ||
    budget.usedTokens - potentialTokens + incoming.tokens > budget.maxTokens
  ) {
    return [];
  }

  const evicted: string[] = [];
  for (const name of candidates) {
    if (fits()) break;
    const def = ctx.extensionToolsByName.get(name)?.tool ?? catalog.toolByName.get(name);
    if (!def) continue;
    withToolListCause(ctx, 'prune', () =>
      deactivateToolCore(name, {
        activatedToolNames: ctx.activatedToolNames,
        activatedRegisteredTools: ctx.activatedRegisteredTools,
        router: ctx.router,
        extensionToolsByName: ctx.extensionToolsByName,
      }),
    );
    budget.release(def);
    evicted.push(name);
  }

  if (evicted.length > 0) {
    const timestamp = new Date().toISOString();
    emitBusEvent(ctx.eventBus, 'tool.activation.changed', {
      action: 'lru-evicted',
      toolNames: evicted,
      timestamp,
    });
    for (const name of evicted) {
      const domain =
        ctx.extensionToolsByName.get(name)?.domain ?? catalog.entryByName.get(name)?.domain;
      if (domain) {
        emitBusEvent(ctx.eventBus, 'tool:deactivated', { toolName: name, domain, timestamp });
      }
    }
    logger.info(`activate_tools: LRU-evicted ${evicted.length} tool(s) to make budget room`);
  }
  return evicted;
}
