/**
 * DomainActivationService — structured domain activation decoupled from MCP
 * ToolResponse serialization.
 *
 * Centralizes domain tool resolution (with extension override deduplication),
 * budget admission/eviction, warm-only idempotency, router handler wiring,
 * TTL tracking, and canonical EventBus event publication.
 */
import type { Tool } from '@modelcontextprotocol/server';
import { logger } from '@utils/logger';
import { emitBusEvent } from '@server/EventBus';
import { getToolsByDomains } from '@server/ToolCatalog';
import { createToolHandlerMap } from '@server/ToolHandlerMap';
import type { MCPServerContext } from '@server/MCPServer.context';
import { getAllKnownDomains, ensureDomainLoaded } from '@server/registry/index';
import {
  createActivationBudgetTracker,
  estimateToolTokens,
  getActiveToolNames,
  summarizeActivationBudget,
  type ActivationBudgetSummary,
} from '@server/MCPServer.search.helpers';
import { registerExtensionToolCore } from '@server/tool-lifecycle';
import { evictForBudget } from './budgetEviction';
import { startDomainTtl } from './DomainTtlStore';
import {
  clearWarmedTool,
  decideToolListMutation,
  isWarmedTool,
  noteWarmedTool,
  withToolListCause,
} from './toolListMutation';
import {
  ACTIVATION_TTL_MINUTES,
  type ToolListMutationPolicy,
  type ToolListMutationReason,
} from '@src/constants';
import { getRuntimeState } from '@server/runtime/ServerRuntimeState';

/** What the caller actually got: everything, some, or nothing. */
export type DomainActivationStatus = 'full' | 'partial' | 'rejected';

/** Input parameters for activating a single domain. */
export interface DomainActivationRequest {
  domain: string;
  ttlMinutes?: number;
}

/** Optional attribution overrides for domain activation. */
export interface DomainActivationOptions {
  cause?: ToolListMutationReason;
}

/** Structured result when domain activation completes (full, partial, or budget-rejected). */
export interface DomainActivationCompletedResult {
  ok: boolean;
  status: DomainActivationStatus;
  domain: string;
  activationRatio: number;
  activated: string[];
  registered: string[];
  warmed: string[];
  mutatedToolList: boolean;
  cacheCold: boolean;
  mutationPolicy: ToolListMutationPolicy;
  skipped: Array<{ tool: string; reason: 'budget' | 'warm-capacity' }>;
  evicted: string[];
  budget: ActivationBudgetSummary;
  totalDomainTools: number;
  ttlMinutes: number | 'no expiry';
  recommendedSubset?: string[];
  nextAction?: string;
  error?: string;
}

/** Structured validation failure result when the requested domain is missing or unknown. */
export interface DomainActivationValidationError {
  ok: false;
  error: string;
  activated: [];
  warmed: [];
  registered: [];
}

/** Structured outcome returned by DomainActivationService. */
export type DomainActivationResult =
  | DomainActivationCompletedResult
  | DomainActivationValidationError;

/**
 * Resolve the set of known built-in and extension domains for the context.
 *
 * @param ctx Server context holding loaded extension tool definitions.
 * @returns Set of valid domain names.
 */
export function getValidActivationDomains(ctx: MCPServerContext): Set<string> {
  const validDomains = new Set<string>(getAllKnownDomains());
  for (const record of ctx.extensionToolsByName.values()) {
    validDomains.add(record.domain);
  }
  return validDomains;
}

/**
 * Collect deduplicated tool definitions for a domain, preserving catalog order
 * while letting extension overrides replace built-in tools of the same name.
 *
 * @param ctx Server context holding loaded extension tool definitions.
 * @param domain Validated domain identifier.
 * @returns Deduplicated array of tool definitions belonging to `domain`.
 */
export function collectDomainTools(ctx: MCPServerContext, domain: string): Tool[] {
  const domainToolsByName = new Map<string, Tool>();
  for (const builtinTool of getToolsByDomains([domain])) {
    domainToolsByName.set(builtinTool.name, builtinTool);
  }
  for (const record of ctx.extensionToolsByName.values()) {
    if (record.domain === domain) {
      domainToolsByName.set(record.name, record.tool);
    }
  }
  return [...domainToolsByName.values()];
}

/**
 * Validate a domain activation target without mutating server state.
 *
 * @param ctx Server context holding known domains and extension registrations.
 * @param domain Raw domain string to validate.
 * @returns Error message when invalid, or null when valid.
 */
export function validateActivationDomain(ctx: MCPServerContext, domain: string): string | null {
  if (!domain) {
    return 'domain must be a non-empty string';
  }
  const validDomains = getValidActivationDomains(ctx);
  if (!validDomains.has(domain)) {
    return `Unknown domain "${domain}". Valid: ${[...validDomains].join(', ')}`;
  }
  return null;
}

// Admission measures a context-wide budget before mutating the active set.
// Serialize that interval only, never external list notifications or event listeners.
const pendingMutations = new WeakMap<MCPServerContext, Promise<undefined>>();

async function withActivationMutation<T>(
  ctx: MCPServerContext,
  mutate: () => Promise<T>,
): Promise<T> {
  const previous = pendingMutations.get(ctx);
  const { promise, resolve } = Promise.withResolvers<undefined>();
  pendingMutations.set(ctx, promise);
  try {
    if (previous) await previous;
    return await mutate();
  } finally {
    resolve(undefined);
    if (pendingMutations.get(ctx) === promise) pendingMutations.delete(ctx);
  }
}

/**
 * Activate (register or warm) all tools in a domain, start TTL tracking, and
 * emit canonical EventBus activation events.
 *
 * @param ctx Server context owning active tools, router, TTL map, and event bus.
 * @param request Target domain and optional TTL duration in minutes.
 * @param options Optional mutation cause attribution (defaults to `'activate'`).
 * @returns Structured activation outcome without JSON/ToolResponse wrapping.
 */
export async function activateDomain(
  ctx: MCPServerContext,
  request: DomainActivationRequest,
  options?: DomainActivationOptions,
): Promise<DomainActivationResult> {
  const cause = options?.cause ?? 'activate';
  const domain = typeof request.domain === 'string' ? request.domain : '';
  const validationError = validateActivationDomain(ctx, domain);
  if (validationError) {
    return {
      ok: false,
      error: validationError,
      activated: [],
      warmed: [],
      registered: [],
    };
  }

  // Ensure the domain manifest is loaded before accessing tools/handlers
  await ensureDomainLoaded(domain, ctx.eventBus);

  const ttlMinutes =
    typeof request.ttlMinutes === 'number' ? request.ttlMinutes : ACTIVATION_TTL_MINUTES;

  const outcome = await withActivationMutation(ctx, () =>
    applyDomainActivation(ctx, domain, ttlMinutes, cause),
  );
  await notifyDomainActivation(ctx, domain, ttlMinutes, cause, outcome.batch);
  if ('error' in outcome) throw outcome.error;
  return outcome.result;
}

async function applyDomainActivation(
  ctx: MCPServerContext,
  domain: string,
  ttlMinutes: number,
  cause: ToolListMutationReason,
): Promise<
  | { batch: DomainActivationBatch; result: DomainActivationCompletedResult }
  | { batch: DomainActivationBatch; error: unknown }
> {
  const domainTools = collectDomainTools(ctx, domain);
  const activeNames = getActiveToolNames(ctx);
  const mutation = decideToolListMutation(ctx);
  const preWarmedNames = new Set(ctx.warmedToolNames ?? []);

  const batch: DomainActivationBatch = {
    activated: [],
    budgetExceeded: [],
    evicted: [],
    registered: [],
    warmed: [],
  };
  const budget = await createActivationBudgetTracker(ctx);

  // Tools owned by this domain must survive LRU eviction while it activates.
  const protectedNames = new Set(domainTools.map((t) => t.name));

  let failure: { error: unknown } | undefined;
  try {
    for (const toolDef of domainTools) {
      await activateSingleDomainTool(
        ctx,
        toolDef,
        activeNames,
        preWarmedNames,
        protectedNames,
        budget,
        mutation.allowRegistration,
        cause,
        batch,
      );
    }
  } catch (error) {
    // Earlier SDK registrations have committed. Finish their routing, TTL and
    // notifications before propagating the original registration error.
    if (!batch.registered.length && !batch.warmed.length && !batch.evicted.length) throw error;
    failure = { error };
  }

  // A warm batch can evict its own entries, including pre-existing ones.
  // Only the final warm set is reachable and may be announced or counted.
  if (!mutation.allowRegistration) {
    batch.warmed = batch.warmed.filter((name) => isWarmedTool(ctx, name));
  }
  batch.activated = [...batch.registered, ...batch.warmed];
  const covered = new Set(
    domainTools
      .map(({ name }) => name)
      .filter(
        (name) => activeNames.has(name) || (!mutation.allowRegistration && isWarmedTool(ctx, name)),
      ),
  );
  if (covered.size > 0) ctx.enabledDomains.add(domain);
  trackDomainActivation(ctx, domain, ttlMinutes, batch);
  if (failure) return { batch, error: failure.error };

  const result = buildDomainActivationCompletedResult(
    domain,
    ttlMinutes,
    domainTools,
    covered,
    budget,
    mutation,
    batch,
  );
  return { batch, result };
}

interface DomainActivationBatch {
  activated: string[];
  budgetExceeded: string[];
  evicted: string[];
  registered: string[];
  warmed: string[];
}

async function activateSingleDomainTool(
  ctx: MCPServerContext,
  toolDef: Tool,
  activeNames: Set<string>,
  preWarmedNames: ReadonlySet<string>,
  protectedNames: ReadonlySet<string>,
  budget: Awaited<ReturnType<typeof createActivationBudgetTracker>>,
  allowRegistration: boolean,
  cause: ToolListMutationReason,
  batch: DomainActivationBatch,
): Promise<void> {
  if (activeNames.has(toolDef.name)) return;

  // Warming still costs memory, but not prompt tokens: skip already-warmed tools
  // so repeated warm-only activations are idempotent.
  if (!allowRegistration) {
    if (preWarmedNames.has(toolDef.name)) return;
    noteWarmedTool(ctx, toolDef.name);
    batch.warmed.push(toolDef.name);
    return;
  }

  const extensionRecord = ctx.extensionToolsByName.get(toolDef.name);
  const admitted = await admitWithinBudget(
    ctx,
    budget,
    protectedNames,
    extensionRecord?.tool ?? toolDef,
    batch.evicted,
  );
  if (!admitted) {
    batch.budgetExceeded.push(toolDef.name);
    return;
  }

  if (extensionRecord) {
    withToolListCause(ctx, cause, () =>
      registerExtensionToolCore(ctx, extensionRecord, 'activate_domain'),
    );
  } else {
    const registeredTool = withToolListCause(ctx, cause, () => ctx.registerSingleTool(toolDef));
    ctx.activatedToolNames.add(toolDef.name);
    ctx.activatedRegisteredTools.set(toolDef.name, registeredTool);
  }
  clearWarmedTool(ctx, toolDef.name);
  activeNames.add(toolDef.name);
  batch.registered.push(toolDef.name);
}

function trackDomainActivation(
  ctx: MCPServerContext,
  domain: string,
  ttlMinutes: number,
  batch: DomainActivationBatch,
): void {
  const dispatchable = batch.activated.filter(
    (name) => ctx.activatedToolNames.has(name) || isWarmedTool(ctx, name),
  );
  if (dispatchable.length === 0) return;
  wireDispatchHandlers(ctx, dispatchable);

  // Replacing the timer must not orphan tools from a previous partial batch.
  // Do not take ownership of permanent/base tools or revive retired entries.
  const tracked = new Set(dispatchable);
  for (const name of ctx.domainTtlEntries?.get(domain)?.toolNames ?? []) {
    if (ctx.activatedToolNames.has(name) || isWarmedTool(ctx, name)) tracked.add(name);
  }
  const names = [...tracked];
  startDomainTtl(ctx, domain, ttlMinutes, names);
  getRuntimeState(ctx)?.setPendingDomainActivation(domain, ttlMinutes, names);
}

async function notifyDomainActivation(
  ctx: MCPServerContext,
  domain: string,
  ttlMinutes: number,
  cause: ToolListMutationReason,
  batch: DomainActivationBatch,
): Promise<void> {
  // A reentrant list notification may evict these tools immediately.
  emitDomainActivationEvents(ctx, domain, batch);
  if (batch.registered.length > 0 || batch.evicted.length > 0) {
    try {
      await withToolListCause(ctx, cause, () => ctx.server.sendToolListChanged());
    } catch (e) {
      logger.warn('sendToolListChanged failed:', e);
    }
  }

  logger.info(
    `activate_domain: domain="${domain}", activated ${batch.activated.length} tools, ` +
      `budget_exceeded ${batch.budgetExceeded.length}, ttl=${ttlMinutes}min`,
  );
  ctx.mcpLog?.info('jshookmcp', {
    event: 'domain_activated',
    domain,
    toolCount: batch.activated.length,
    budgetExcluded: batch.budgetExceeded.length,
  });
}

function emitDomainActivationEvents(
  ctx: MCPServerContext,
  domain: string,
  batch: DomainActivationBatch,
): void {
  if (batch.activated.length > 0) {
    const timestamp = new Date().toISOString();
    emitBusEvent(ctx.eventBus, 'tool.activation.changed', {
      action: 'activated',
      toolNames: batch.activated,
      timestamp,
    });
    for (const toolName of batch.activated) {
      emitBusEvent(ctx.eventBus, 'tool:activated', { toolName, domain, timestamp });
    }
  }
  if (batch.budgetExceeded.length > 0) {
    emitBusEvent(ctx.eventBus, 'tool.activation.changed', {
      action: 'budget-rejected',
      toolNames: batch.budgetExceeded,
      timestamp: new Date().toISOString(),
    });
  }
}

function buildDomainActivationCompletedResult(
  domain: string,
  ttlMinutes: number,
  domainTools: readonly Tool[],
  coveredNames: ReadonlySet<string>,
  budget: Awaited<ReturnType<typeof createActivationBudgetTracker>>,
  mutation: ReturnType<typeof decideToolListMutation>,
  batch: DomainActivationBatch,
): DomainActivationCompletedResult {
  const budgetSummary = summarizeActivationBudget(budget);
  const totalDomainTools = domainTools.length;
  const covered = coveredNames.size;
  const activationRatio =
    totalDomainTools === 0 ? 1 : Math.round((covered / totalDomainTools) * 10_000) / 10_000;
  const status: DomainActivationStatus =
    covered === totalDomainTools ? 'full' : covered > 0 ? 'partial' : 'rejected';
  const skipped: DomainActivationCompletedResult['skipped'] = domainTools
    .filter(({ name }) => !coveredNames.has(name))
    .map(({ name }) => ({
      tool: name,
      reason: mutation.allowRegistration ? 'budget' : 'warm-capacity',
    }));
  const ok = status !== 'rejected';
  const gapDetails =
    status === 'full'
      ? {}
      : {
          recommendedSubset: mutation.allowRegistration
            ? recommendBudgetSubset(domainTools, budgetSummary)
            : [...coveredNames],
          nextAction: describeActivationGap(status, skipped, budgetSummary, totalDomainTools),
        };

  return {
    ok,
    status,
    domain,
    activationRatio,
    activated: batch.activated,
    registered: batch.registered,
    warmed: batch.warmed,
    mutatedToolList: batch.registered.length > 0,
    cacheCold: mutation.cacheCold,
    mutationPolicy: mutation.policy,
    skipped,
    ...gapDetails,
    evicted: batch.evicted,
    budget: budgetSummary,
    totalDomainTools,
    ttlMinutes: ttlMinutes > 0 ? ttlMinutes : 'no expiry',
    ...(!ok ? { error: gapDetails.nextAction } : {}),
  };
}

/**
 * Stateful service facade for domain activation bound to an MCPServerContext.
 */
export class DomainActivationService {
  private readonly ctx: MCPServerContext;

  constructor(ctx: MCPServerContext) {
    this.ctx = ctx;
  }

  activate(
    request: DomainActivationRequest,
    options?: DomainActivationOptions,
  ): Promise<DomainActivationResult> {
    return activateDomain(this.ctx, request, options);
  }
}

/**
 * The tools that fit a FRESH budget, in catalog order.
 *
 * Catalog order is the priority: it follows the domain manifest's curated
 * order, which is stable across releases.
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
 * One sentence the model can act on when a domain activation is partial or rejected.
 */
function describeActivationGap(
  status: DomainActivationStatus,
  skipped: DomainActivationCompletedResult['skipped'],
  budget: ReturnType<typeof summarizeActivationBudget>,
  totalDomainTools: number,
): string {
  if (skipped[0]?.reason === 'warm-capacity') {
    return (
      'The warm cache cannot hold this domain. Call the skipped tools directly with call_tool ' +
      'or increase SEARCH_WARM_SET_CAPACITY.'
    );
  }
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
 * Admit one tool, evicting LRU victims for it when the budget refuses.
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
    // registerExtensionToolCore already wired registered extensions.
    if (record?.handler && !ctx.activatedToolNames.has(name)) {
      ctx.router.addHandlers({
        [name]: record.handler as Parameters<typeof ctx.router.addHandlers>[0][string],
      });
    }
  }
}
