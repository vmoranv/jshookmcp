/**
 * Helper utilities for the search meta-tool module.
 *
 * Provides tool name resolution, search engine construction with caching,
 * and domain description generation.
 */
import { createHash } from 'node:crypto';
import { logger } from '@utils/logger';
import { emitBusEvent } from '@server/EventBus';
import { getProfileDomains, getToolDomain } from '@server/ToolCatalog';
import type { Tool } from '@modelcontextprotocol/server';
import type { ToolProfile } from '@server/ToolCatalog';
import type { MCPServerContext } from '@server/MCPServer.context';
import { ToolSearchEngine } from '@server/ToolSearch';
import { DOMAIN_TOOL_COUNT_MAP } from '@server/registry/generated-domains';
import { loadSearchCatalog } from '@server/registry/SearchCatalog';
import { registerSearchSnapshotSourcesFromCtx } from '@server/search/snapshotRegistration';
import { buildCatalogDescriptors, describeCatalogChange } from '@server/search/CatalogSnapshot';
import { compareCodeUnit, stableStringify } from '@server/search/CanonicalJson';
import {
  MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
  MCP_TOOL_MAX_ACTIVE_TOOLS,
  SEARCH_EXTENSION_TOOL_BOOST_MULTIPLIER,
  SEARCH_WORKFLOW_DOMAIN_BOOST_MULTIPLIER,
  SEARCH_WORKFLOW_LIST_TOOL_BOOST_MULTIPLIER,
  SEARCH_WORKFLOW_TOOL_BOOST_MULTIPLIER,
} from '@src/constants';

// ── active-tool helpers ──

export function getActiveToolNames(ctx: MCPServerContext): Set<string> {
  const names = new Set(ctx.selectedTools.map((t) => t.name));
  for (const name of ctx.activatedToolNames) names.add(name);
  return names;
}

/**
 * Names the model can invoke right now: exposed (selected + activated) plus
 * warmed handlers reachable through `call_tool`. Ranking context and the
 * `isActive` flag must key off this set, not exposure alone — under a
 * cache-safe mutation policy activation warms without registering, so
 * `getActiveToolNames` would report an empty session and silently starve the
 * workflow-transition prior.
 *
 * Deliberately NOT used for budget accounting or LRU eviction: warmed handlers
 * cost memory, not prompt tokens.
 */
export function getReachableToolNames(ctx: MCPServerContext): Set<string> {
  const names = getActiveToolNames(ctx);
  for (const name of ctx.warmedToolNames ?? []) names.add(name);
  return names;
}

/**
 * Resolve the set of domains visible to the caller under their current profile
 * tier (`baseTier`), unioned with any domains already activated via TTL-backed
 * activation. Drives the tier-aware ranking penalty inside `ToolSearchEngine`.
 *
 * Returns an empty set only when both the base profile and activation state
 * are empty, which disables the penalty (search behaves tier-agnostic).
 */
export function getVisibleDomainsForTier(ctx: MCPServerContext): ReadonlySet<string> {
  const visible = new Set<string>(getProfileDomains(ctx.baseTier));
  for (const domain of ctx.enabledDomains) visible.add(domain);
  for (const record of ctx.extensionToolsByName.values()) {
    visible.add(record.domain);
  }
  for (const toolName of getActiveToolNames(ctx)) {
    const extensionDomain = ctx.extensionToolsByName.get(toolName)?.domain;
    if (extensionDomain) {
      visible.add(extensionDomain);
      continue;
    }
    const toolDomain = getToolDomain(toolName);
    if (toolDomain) visible.add(toolDomain);
  }
  return visible;
}

export function getBaseTier(ctx: MCPServerContext): ToolProfile {
  return ctx.baseTier;
}

export function getExtensionDomainMap(ctx: MCPServerContext): Map<string, string> {
  const map = new Map<string, string>();
  for (const record of ctx.extensionToolsByName.values()) {
    map.set(record.name, record.domain);
  }
  return map;
}

export async function getCombinedTools(ctx: MCPServerContext): Promise<Tool[]> {
  const catalog = await loadSearchCatalog();
  const tools = new Map(catalog.tools.map((tool) => [tool.name, tool]));
  // Extension registration order follows discovery order, which can vary with
  // the filesystem/locale. Sort by registration key so two runs that loaded the same
  // extensions index the same document order — tie-breaking and the catalog
  // root must not depend on plugin load order.
  const extensions = [...ctx.extensionToolsByName.entries()].toSorted(([left], [right]) =>
    compareCodeUnit(left, right),
  );
  for (const [name, record] of extensions) {
    // Registration key, not `record.tool.name`: the map key is what the router
    // resolves, and an extension may deliberately override a built-in slot.
    tools.set(name, record.tool);
  }
  return [...tools.values()];
}

export async function getToolByName(ctx: MCPServerContext): Promise<Map<string, Tool>> {
  return new Map((await getCombinedTools(ctx)).map((tool) => [tool.name, tool]));
}

// ── ToolSearchEngine build cache ──

interface CachedSearchEngine {
  signature: string;
  engine: ToolSearchEngine;
}

const searchEngineCache = new WeakMap<MCPServerContext, CachedSearchEngine>();
/** In-flight construction, so concurrent callers share one index build. */
const searchEngineInflight = new WeakMap<
  MCPServerContext,
  { signature: string; promise: Promise<ToolSearchEngine> }
>();

/**
 * Commit the engine cache to the witness that actually builds the index:
 * name, domain, description, and input schema. A description edit that keeps
 * the same name must rebuild BM25 and the embedding cache together.
 */
function hashExtensionWitness(
  name: string,
  domain: string,
  tool: { description?: string; inputSchema?: unknown } | undefined,
): string {
  const hash = createHash('sha256');
  hash.update(name);
  hash.update('\0');
  hash.update(domain);
  hash.update('\0');
  hash.update(tool?.description ?? '');
  hash.update('\0');
  hash.update(tool?.inputSchema === undefined ? '' : stableStringify(tool.inputSchema));
  return hash.digest('hex').slice(0, 12);
}

interface CachedExtensionSignatureEntry {
  readonly name: string;
  readonly record: unknown;
  readonly domain: string;
  readonly tool: unknown;
  readonly description: string | undefined;
  readonly inputSchema: unknown;
}

interface CachedExtensionSignature {
  readonly workflowSize: number;
  readonly extMapRef: unknown;
  readonly entries: readonly CachedExtensionSignatureEntry[];
  readonly signature: string;
}

const extensionSignatureCache = new WeakMap<MCPServerContext, CachedExtensionSignature>();

function isExtensionSignatureCacheValid(
  cached: CachedExtensionSignature,
  ctx: MCPServerContext,
): boolean {
  if (cached.workflowSize !== ctx.extensionWorkflowRuntimeById.size) return false;
  if (cached.extMapRef !== ctx.extensionToolsByName) return false;
  if (cached.entries.length !== ctx.extensionToolsByName.size) return false;
  for (const entry of cached.entries) {
    const record = ctx.extensionToolsByName.get(entry.name);
    if (!record || record !== entry.record) return false;
    if ((record.domain ?? '') !== entry.domain) return false;
    if (record.tool !== entry.tool) return false;
    if (record.tool?.description !== entry.description) return false;
    if (record.tool?.inputSchema !== entry.inputSchema) return false;
  }
  return true;
}

export function buildSearchSignature(ctx: MCPServerContext): string {
  const workflowSize = ctx.extensionWorkflowRuntimeById.size;
  if (ctx.extensionToolsByName.size === 0) {
    return `${workflowSize}::`;
  }

  const cached = extensionSignatureCache.get(ctx);
  if (cached && isExtensionSignatureCacheValid(cached, ctx)) {
    return cached.signature;
  }

  const extParts: string[] = [];
  const entries: CachedExtensionSignatureEntry[] = [];
  for (const [name, record] of ctx.extensionToolsByName) {
    const domain = record.domain ?? '';
    extParts.push(`${name}:${domain}:${hashExtensionWitness(name, domain, record.tool)}`);
    entries.push({
      name,
      record,
      domain,
      tool: record.tool,
      description: record.tool?.description,
      inputSchema: record.tool?.inputSchema,
    });
  }
  extParts.sort();

  const signature = `${workflowSize}::${extParts.join('|')}`;
  extensionSignatureCache.set(ctx, {
    workflowSize,
    extMapRef: ctx.extensionToolsByName,
    entries,
    signature,
  });
  return signature;
}

export async function getSearchEngine(ctx: MCPServerContext): Promise<ToolSearchEngine> {
  const signature = buildSearchSignature(ctx);
  const cached = searchEngineCache.get(ctx);
  if (cached?.signature === signature) return cached.engine;

  // Dedupe concurrent construction: two callers (e.g. resources + search_tools)
  // must not race the snapshot restore or build the BM25 index twice.
  const inflight = searchEngineInflight.get(ctx);
  if (inflight?.signature === signature) return inflight.promise;

  const build = buildAndRegisterSearchEngine(ctx, signature);
  searchEngineInflight.set(ctx, { signature, promise: build });
  try {
    return await build;
  } finally {
    if (searchEngineInflight.get(ctx)?.promise === build) {
      searchEngineInflight.delete(ctx);
    }
  }
}

async function buildAndRegisterSearchEngine(
  ctx: MCPServerContext,
  signature: string,
): Promise<ToolSearchEngine> {
  const previous = searchEngineCache.get(ctx);
  const catalog = await loadSearchCatalog();
  const tools = await getCombinedTools(ctx);
  const toolDomains = new Map(catalog.domainByToolName);
  for (const [name, domain] of getExtensionDomainMap(ctx)) toolDomains.set(name, domain);
  const domainScoreMultipliers = new Map<string, number>();
  const toolScoreMultipliers = new Map<string, number>();
  for (const record of ctx.extensionToolsByName.values()) {
    toolScoreMultipliers.set(record.name, SEARCH_EXTENSION_TOOL_BOOST_MULTIPLIER);
  }
  // Apply workflow domain boost when workflow tools are at runtime
  if (ctx.extensionWorkflowRuntimeById.size > 0) {
    domainScoreMultipliers.set('workflow', SEARCH_WORKFLOW_DOMAIN_BOOST_MULTIPLIER);
    toolScoreMultipliers.set('run_extension_workflow', SEARCH_WORKFLOW_TOOL_BOOST_MULTIPLIER);
    toolScoreMultipliers.set(
      'list_extension_workflows',
      SEARCH_WORKFLOW_LIST_TOOL_BOOST_MULTIPLIER,
    );
  }

  const catalogDescriptors = buildCatalogDescriptors(tools, toolDomains);
  const engine = new ToolSearchEngine(
    tools,
    toolDomains,
    domainScoreMultipliers,
    toolScoreMultipliers,
    ctx.config.search,
    catalog.sceneKeywordsByToolName,
    catalogDescriptors,
  );
  engine.extensionEtag = signature;

  // Expose the engine + its quality tracker to synchronous consumers: the
  // tool-call feedback and search-quality association hooks in
  // MCPServer.execution read them via getDomainInstance. Before this wiring
  // execution saw a separately-constructed tracker that never received a
  // single recordSearch, so associateLastSearch was a permanent no-op.
  // Registered on every (re)construction so extension reloads swap the live
  // instances; a signature-stable cache hit skips re-registration because the
  // instances are unchanged.
  if (typeof ctx.setDomainInstance === 'function') {
    ctx.setDomainInstance('searchEngine', engine);
    ctx.setDomainInstance('searchQualityTracker', engine.getSearchQualityTracker());
  }
  // Persistence registration lives here so every construction path (not just
  // the search_tools / call_tool handlers) wires the snapshot scheduler.
  // Awaited: registerAsync completes the restore before the engine is handed
  // out, so the first recordSearch can never race (and be clobbered by) a
  // still-in-flight restoreSnapshot.
  await registerSearchSnapshotSourcesFromCtx(ctx, engine);

  // Explain catalog drift whenever a rebuild was triggered. The signature can
  // also change for non-catalog reasons (workflow runtime count), so announce
  // only when the descriptor diff is non-empty.
  if (previous) {
    const transition = describeCatalogChange(
      previous.engine.getCatalogSnapshot(),
      engine.getCatalogSnapshot(),
    );
    const mutated = transition.mutated.map((entry) => ({
      name: entry.name,
      path: entry.fields[0]?.path ?? '$',
    }));
    if (transition.added.length > 0 || transition.removed.length > 0 || mutated.length > 0) {
      emitBusEvent(ctx.eventBus, 'search:catalog_changed', {
        digestBefore: previous.engine.getStateRoot(),
        digestAfter: engine.getStateRoot(),
        added: [...transition.added],
        removed: [...transition.removed],
        mutated,
        truncated: transition.truncated,
        timestamp: new Date().toISOString(),
      });
      logger.info(
        `[search] catalog changed: +${transition.added.length} ` +
          `-${transition.removed.length} ~${transition.mutated.length}` +
          `${transition.truncated ? ' (truncated)' : ''}`,
      );
    }
  }

  // Publish only after registration succeeds: a failure must not leave a
  // cached engine whose snapshot sources were never wired (which every later
  // signature-stable call would then short-circuit on).
  searchEngineCache.set(ctx, { signature, engine });

  return engine;
}

// ── tool activation budget ──

/** Minimal definition shape needed for token estimation (structural subset of Tool). */
export type ToolTokenEstimateInput = {
  name: string;
  description?: string;
  inputSchema?: unknown;
};

/**
 * Rough token estimate of a tool definition as it would appear in a
 * tools/list payload: ceil((name + description + JSON input schema) / 4).
 */
export function estimateToolTokens(def: ToolTokenEstimateInput): number {
  const schemaJson = def.inputSchema === undefined ? '' : JSON.stringify(def.inputSchema);
  return Math.ceil(`${def.name}${def.description ?? ''}${schemaJson}`.length / 4);
}

export interface ActivationBudgetLimits {
  maxTokens: number;
  maxTools: number;
}

/** Resolve the budget limits from config; constants remain the fallback for bare test contexts. */
export function getActivationBudgetLimits(ctx: MCPServerContext): ActivationBudgetLimits {
  return {
    maxTokens: ctx.config?.mcp?.toolActivationBudgetTokens ?? MCP_TOOL_ACTIVATION_BUDGET_TOKENS,
    maxTools: ctx.config?.mcp?.toolActivationMaxTools ?? MCP_TOOL_MAX_ACTIVE_TOOLS,
  };
}

export interface ActivationBudgetTracker extends ActivationBudgetLimits {
  /** Budget only gates dynamic activation in search-tier sessions (base profile tools are never limited). */
  readonly enforced: boolean;
  usedTokens: number;
  activeTools: number;
  /**
   * Reserve the tool when it fits the remaining budget; returns false without
   * reserving when the budget would be exceeded. Usage accumulates even when
   * enforcement is off so summaries stay accurate.
   */
  admit(def: ToolTokenEstimateInput): boolean;
  /**
   * Return a previously admitted tool's footprint to the tracker (LRU
   * eviction path) so the running counts stay accurate after a deactivate.
   */
  release(def: ToolTokenEstimateInput): void;
}

// ── tool last-use tracking (LRU eviction input) ──

/**
 * Per-context map of tool name → epoch ms of the last executeToolWithTracking
 * call. A WeakMap keyed on the context keeps server and test contexts
 * isolated without growing the MCPServerContext interface. Tools missing
 * from the map count as oldest (never used).
 */
const toolLastUsedByContext = new WeakMap<MCPServerContext, Map<string, number>>();

/** Record a tool invocation for LRU eviction ordering. Called on every tool execution. */
export function recordToolUse(ctx: MCPServerContext, toolName: string): void {
  let map = toolLastUsedByContext.get(ctx);
  if (!map) {
    map = new Map();
    toolLastUsedByContext.set(ctx, map);
  }
  map.set(toolName, Date.now());
}

/** Read the last-use timestamps for a context (shared map, do not mutate). */
export function getToolLastUsedAt(ctx: MCPServerContext): Map<string, number> {
  return toolLastUsedByContext.get(ctx) ?? new Map();
}

/** Sum estimated tokens of the dynamically activated tools (never base profile tools). */
async function measureActivatedToolUsage(ctx: MCPServerContext): Promise<{
  usedTokens: number;
  activeTools: number;
}> {
  const catalog = await loadSearchCatalog();
  let usedTokens = 0;
  for (const name of ctx.activatedToolNames) {
    const def = ctx.extensionToolsByName.get(name)?.tool ?? catalog.toolByName.get(name);
    if (def) {
      usedTokens += estimateToolTokens(def);
    }
  }
  return { usedTokens, activeTools: ctx.activatedToolNames.size };
}

export async function createActivationBudgetTracker(
  ctx: MCPServerContext,
): Promise<ActivationBudgetTracker> {
  const initial = await measureActivatedToolUsage(ctx);
  const limits = getActivationBudgetLimits(ctx);
  const enforced = ctx.baseTier === 'search';
  let usedTokens = initial.usedTokens;
  let activeTools = initial.activeTools;

  return {
    enforced,
    maxTokens: limits.maxTokens,
    maxTools: limits.maxTools,
    get usedTokens() {
      return usedTokens;
    },
    get activeTools() {
      return activeTools;
    },
    admit(def: ToolTokenEstimateInput): boolean {
      const tokens = estimateToolTokens(def);
      if (enforced) {
        if (activeTools + 1 > limits.maxTools) {
          return false;
        }
        if (usedTokens + tokens > limits.maxTokens) {
          return false;
        }
      }
      activeTools += 1;
      usedTokens += tokens;
      return true;
    },
    release(def: ToolTokenEstimateInput): void {
      activeTools = Math.max(0, activeTools - 1);
      usedTokens = Math.max(0, usedTokens - estimateToolTokens(def));
    },
  };
}

/** Budget summary embedded in activate_tools / activate_domain responses. */
export interface ActivationBudgetSummary {
  usedTokens: number;
  maxTokens: number;
  activeTools: number;
  maxTools: number;
}

export function summarizeActivationBudget(
  tracker: ActivationBudgetTracker,
): ActivationBudgetSummary {
  return {
    usedTokens: tracker.usedTokens,
    maxTokens: tracker.maxTokens,
    activeTools: tracker.activeTools,
    maxTools: tracker.maxTools,
  };
}

/** Budget section appended to coverage_report responses. */
export interface ToolBudgetSnapshot {
  activeTools: number;
  estimatedTokens: number;
  budget: number;
  maxTools: number;
  headroom: number;
}

export async function getActivationBudgetSnapshot(
  ctx: MCPServerContext,
): Promise<ToolBudgetSnapshot> {
  const { usedTokens, activeTools } = await measureActivatedToolUsage(ctx);
  const { maxTokens, maxTools } = getActivationBudgetLimits(ctx);
  return {
    activeTools,
    estimatedTokens: usedTokens,
    budget: maxTokens,
    maxTools,
    headroom: Math.max(0, maxTokens - usedTokens),
  };
}

// ── domain description ──

/** Generate domain summary description. Uses metadata when not all domains are loaded. */
export function buildDomainDescription(ctx: MCPServerContext): string {
  const groups: Record<string, number> = { ...DOMAIN_TOOL_COUNT_MAP };
  for (const record of ctx.extensionToolsByName.values()) {
    groups[record.domain] = (groups[record.domain] ?? 0) + 1;
  }
  const loadedCount = Object.values(DOMAIN_TOOL_COUNT_MAP).reduce((sum, count) => sum + count, 0);
  const extensionCount = ctx.extensionToolsByName.size;
  const totalTools = loadedCount + extensionCount;
  const domainCount = Object.keys(groups).length;

  return (
    `Search ${totalTools} tools across ${domainCount} capability domains. ` +
    `This includes built-in tools plus any loaded plugin/workflow tools (${extensionCount} currently loaded). ` +
    `In search-tier sessions, call this before assuming a capability is unavailable. ` +
    `Use activate_tools for exact matches, activate_domain for an entire domain. ` +
    `The ranking combines token matching, fuzzy names, and profile context.`
  );
}
