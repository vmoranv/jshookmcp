/**
 * Handler for the activate_domain meta-tool.
 */
import { logger } from '@utils/logger';
import { asTextResponse } from '@server/domains/shared/response';
import { getToolsByDomains } from '@server/ToolCatalog';
import { createToolHandlerMap } from '@server/ToolHandlerMap';
import type { MCPServerContext } from '@server/MCPServer.context';
import type { ToolResponse } from '@server/types';
import { registerExtensionToolRecord } from '@server/extensions/ExtensionManager.tools';
import { getAllKnownDomains, ensureDomainLoaded } from '@server/registry/index';
import {
  createActivationBudgetTracker,
  estimateToolTokens,
  getActiveToolNames,
  summarizeActivationBudget,
} from '@server/MCPServer.search.helpers';
import { evictForBudget, precheckActivation } from '@server/MCPServer.search.handlers.activate';
import { startDomainTtl } from '@server/MCPServer.activation.ttl';
import {
  clearWarmedTool,
  decideToolListMutation,
  isWarmedTool,
  noteWarmedTool,
  withToolListCause,
} from '@server/activation/toolListMutation';
import type { ToolListMutationReason } from '@src/constants';
import { getRuntimeState } from '@server/runtime/ServerRuntimeState';
import { ACTIVATION_TTL_MINUTES } from '@src/constants';

export async function handleActivateDomain(
  ctx: MCPServerContext,
  args: Record<string, unknown>,
  options?: { cause?: ToolListMutationReason },
): Promise<ToolResponse> {
  // Boosts/compound conditions pass their own cause so the mutation ledger can
  // separate automatic warm-ups from explicit model requests.
  const cause = options?.cause ?? 'activate';
  const domain = typeof args.domain === 'string' ? args.domain : '';
  if (!domain) {
    return asTextResponse(
      JSON.stringify({ success: false, error: 'domain must be a non-empty string' }),
    );
  }
  const validDomains = new Set<string>(getAllKnownDomains());
  for (const record of ctx.extensionToolsByName.values()) {
    validDomains.add(record.domain);
  }

  if (!validDomains.has(domain)) {
    return asTextResponse(
      JSON.stringify({
        success: false,
        error: `Unknown domain "${domain}". Valid: ${[...validDomains].join(', ')}`,
      }),
    );
  }

  // Ensure the domain manifest is loaded before accessing tools/handlers
  await ensureDomainLoaded(domain, ctx.eventBus);

  const ttlMinutes = typeof args.ttlMinutes === 'number' ? args.ttlMinutes : ACTIVATION_TTL_MINUTES;

  const domainTools = [
    ...getToolsByDomains([domain]),
    ...[...ctx.extensionToolsByName.values()]
      .filter((record) => record.domain === domain)
      .map((record) => record.tool),
  ];
  const activeNames = getActiveToolNames(ctx);
  const activated: string[] = [];
  const budgetExceeded: string[] = [];
  const evicted: string[] = [];
  const registered: string[] = [];
  const warmed: string[] = [];
  const budget = await createActivationBudgetTracker(ctx);
  const mutation = decideToolListMutation(ctx);

  // Budget precheck (kimi-cu report P2-4): dry-run the whole domain batch
  // without touching state, so agents can see what would be evicted first.
  // `enabledDomains` is mutated only on real activation (below): a precheck
  // must not make the domain look enabled to search/route/resources.
  if (args.precheck === true) {
    const names = domainTools.map((t) => t.name);
    const pre = await precheckActivation(ctx, names);
    return asTextResponse(JSON.stringify({ success: true, domain, ...pre }));
  }

  // Real activation: the domain is now (or already was) enabled. Deliberately
  // after the precheck branch — a dry run must not mutate server state.
  ctx.enabledDomains.add(domain);

  // Tools owned by this domain must survive LRU eviction while it activates.
  const protectedNames = new Set(domainTools.map((t) => t.name));

  for (const toolDef of domainTools) {
    if (activeNames.has(toolDef.name)) continue;

    // Warming still costs memory, but not prompt tokens: no budget, no
    // registration, so `tools/list` never changes.
    if (!mutation.allowRegistration) {
      noteWarmedTool(ctx, toolDef.name);
      warmed.push(toolDef.name);
      activated.push(toolDef.name);
      continue;
    }

    const extensionRecord = ctx.extensionToolsByName.get(toolDef.name);
    const admitted = await admitWithinBudget(
      ctx,
      budget,
      protectedNames,
      extensionRecord?.tool ?? toolDef,
      evicted,
    );
    if (!admitted) {
      budgetExceeded.push(toolDef.name);
      continue;
    }

    if (extensionRecord) {
      withToolListCause(ctx, cause, () =>
        registerExtensionToolRecord(ctx, extensionRecord, 'activate_domain'),
      );
    } else {
      const registeredTool = withToolListCause(ctx, cause, () => ctx.registerSingleTool(toolDef));
      ctx.activatedToolNames.add(toolDef.name);
      ctx.activatedRegisteredTools.set(toolDef.name, registeredTool);
    }
    clearWarmedTool(ctx, toolDef.name);
    registered.push(toolDef.name);
    activated.push(toolDef.name);
  }

  // Everything that became dispatchable, whether exposed or only warmed.
  // Warming is capped: an entry evicted while this batch was noted must not get
  // its router handler reinstalled here.
  const dispatchable = [...registered, ...warmed].filter(
    (name) => ctx.activatedToolNames.has(name) || isWarmedTool(ctx, name),
  );

  if (dispatchable.length > 0) {
    wireDispatchHandlers(ctx, dispatchable);

    // Start TTL timer for this domain activation (warms are retired too: the
    // timer is the dispatch-cache GC when nothing was exposed).
    startDomainTtl(ctx, domain, ttlMinutes, dispatchable);
    getRuntimeState(ctx)?.setPendingDomainActivation(domain, ttlMinutes, dispatchable);
  }

  // Only a real registration changes `tools/list` (and the host prompt cache).
  if (registered.length > 0) {
    try {
      await withToolListCause(ctx, cause, () => ctx.server.sendToolListChanged());
    } catch (e) {
      logger.warn('sendToolListChanged failed:', e);
    }
  }

  logger.info(
    `activate_domain: domain="${domain}", activated ${activated.length} tools, ` +
      `budget_exceeded ${budgetExceeded.length}, ttl=${ttlMinutes}min`,
  );
  ctx.mcpLog.info('jshookmcp', {
    event: 'domain_activated',
    domain,
    toolCount: activated.length,
    budgetExcluded: budgetExceeded.length,
  });

  const budgetSummary = summarizeActivationBudget(budget);
  const totalDomainTools = domainTools.length;
  const alreadyActive = domainTools.filter((toolDef) => activeNames.has(toolDef.name)).length;
  const covered = Math.min(totalDomainTools, alreadyActive + activated.length);
  // 4 decimals: ratios are for humans and diffable payloads, not math.
  const activationRatio =
    totalDomainTools === 0 ? 1 : Math.round((covered / totalDomainTools) * 10_000) / 10_000;
  // Tri-state, not a boolean: "some tools landed" and "everything landed" are
  // different capabilities, and the old `success: true` conflated them.
  const status: DomainActivationStatus =
    activationRatio >= 1 ? 'full' : covered > 0 ? 'partial' : 'rejected';
  const skipped: Array<{ tool: string; reason: 'budget' }> = budgetExceeded.map((tool) => ({
    tool,
    reason: 'budget',
  }));

  return asTextResponse(
    JSON.stringify({
      success: status !== 'rejected',
      status,
      domain,
      activationRatio,
      activated: activated.length,
      activatedTools: activated,
      registered,
      warmed,
      mutatedToolList: registered.length > 0,
      cacheCold: mutation.cacheCold,
      mutationPolicy: mutation.policy,
      skipped,
      ...(status === 'full'
        ? {}
        : {
            recommendedSubset: recommendBudgetSubset(domainTools, budgetSummary),
            nextAction: describeActivationGap(status, skipped, budgetSummary, totalDomainTools),
          }),
      evicted,
      budget: budgetSummary,
      totalDomainTools,
      ttlMinutes: ttlMinutes > 0 ? ttlMinutes : 'no expiry',
    }),
  );
}

/** What the caller actually got: everything, some, or nothing. */
type DomainActivationStatus = 'full' | 'partial' | 'rejected';

/**
 * The tools that fit a FRESH budget, in catalog order.
 *
 * Catalog order is the priority: it follows the domain manifest's curated
 * order, which is stable across releases. The subset is what
 * `activate_tools` can safely be given on a clean session, so a 85-tool domain
 * reports the 50-tool prefix instead of making the model guess.
 */
function recommendBudgetSubset(
  domainTools: ReadonlyArray<Parameters<typeof estimateToolTokens>[0] & { name: string }>,
  budget: { maxTools: number; maxTokens: number },
): string[] {
  const subset: string[] = [];
  let tokens = 0;
  for (const tool of domainTools) {
    if (subset.length >= budget.maxTools) break;
    const cost = estimateToolTokens(tool);
    if (tokens + cost > budget.maxTokens) break;
    subset.push(tool.name);
    tokens += cost;
  }
  return subset;
}

/**
 * One sentence the model can act on. A partial activation must never read like
 * a full one: it names what is missing, why, and the two ways forward.
 */
function describeActivationGap(
  status: DomainActivationStatus,
  skipped: ReadonlyArray<{ tool: string; reason: 'budget' }>,
  budget: ReturnType<typeof summarizeActivationBudget>,
  totalDomainTools: number,
): string {
  if (status === 'rejected') {
    return (
      `Nothing could be activated: the budget is already full ` +
      `(${budget.usedTokens}/${budget.maxTokens} tokens, ${budget.activeTools}/${budget.maxTools} tools). ` +
      `Deactivate unused tools first, or call these tools directly with call_tool — it does not need activation.`
    );
  }
  return (
    `Activated ${totalDomainTools - skipped.length}/${totalDomainTools} tool(s); ${skipped.length} do not fit the budget ` +
    `(${budget.usedTokens}/${budget.maxTokens} tokens, ${budget.activeTools}/${budget.maxTools} tools). ` +
    `Call the skipped ones with call_tool, raise MCP_TOOL_ACTIVATION_BUDGET_TOKENS / MCP_TOOL_MAX_ACTIVE_TOOLS, ` +
    `or activate the recommendedSubset explicitly on a clean session.`
  );
}

/**
 * Admit one tool, evicting LRU victims for it when the budget refuses. Returns
 * false when even after eviction the tool does not fit; the caller records it
 * as skipped and moves on.
 */
async function admitWithinBudget(
  ctx: MCPServerContext,
  budget: Awaited<ReturnType<typeof createActivationBudgetTracker>>,
  protectedNames: ReadonlySet<string>,
  tool: Parameters<typeof estimateToolTokens>[0],
  evicted: string[],
): Promise<boolean> {
  if (budget.admit(tool)) return true;
  evicted.push(
    ...(await evictForBudget(ctx, budget, protectedNames, {
      tools: 1,
      tokens: estimateToolTokens(tool),
    })),
  );
  return budget.admit(tool);
}

/** Built-in tools go through the handler map; extension tools keep their own. */
function wireDispatchHandlers(ctx: MCPServerContext, dispatchable: readonly string[]): void {
  const builtinNames = new Set(dispatchable.filter((n) => !ctx.extensionToolsByName.has(n)));
  if (builtinNames.size > 0) {
    ctx.router.addHandlers(createToolHandlerMap(ctx.handlerDeps, builtinNames));
  }
  for (const name of dispatchable) {
    const record = ctx.extensionToolsByName.get(name);
    if (record?.handler) {
      ctx.router.addHandlers({
        [name]: record.handler as Parameters<typeof ctx.router.addHandlers>[0][string],
      });
    }
  }
}
