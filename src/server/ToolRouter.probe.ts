/**
 * ToolRouter.probe - Runtime state probing and tool accessors.
 */
import type { Tool } from '@modelcontextprotocol/server';
import type { MCPServerContext } from '@server/MCPServer.context';
import { onRegistryInvalidate } from '@server/registry/state';
import { allTools, getToolDomain } from '@server/registry/views';
import { normalizeToolName } from '@server/MCPServer.search.validation';
import { getLoadedSearchCatalog } from '@server/registry/SearchCatalog';

// ── Routing State Type ──

export interface RoutingState {
  hasActivePage: boolean;
  networkEnabled: boolean;
  capturedRequestCount: number;
  /** Whether a live CDP session is attached to the browser or a managed target. */
  cdpSessionActive?: boolean;
}

// ── Lazy Tool Index ──

let allToolsByNameCache: Map<string, Tool> | null = null;

onRegistryInvalidate(() => {
  allToolsByNameCache = null;
});

function getAllToolsByName(): Map<string, Tool> {
  const loadedCatalog = getLoadedSearchCatalog();
  if (loadedCatalog) return loadedCatalog.toolByName as Map<string, Tool>;
  if (!allToolsByNameCache) allToolsByNameCache = new Map(allTools.map((t) => [t.name, t]));
  return allToolsByNameCache;
}

// ── Tool Accessors ──

export function getToolInputSchema(
  toolName: string,
  ctx: MCPServerContext,
): Tool['inputSchema'] | undefined {
  const canonicalName = normalizeToolName(toolName);

  const builtInTool = getAllToolsByName().get(canonicalName);
  if (builtInTool) {
    return builtInTool.inputSchema;
  }

  const extTool = ctx.extensionToolsByName.get(canonicalName);
  if (extTool) {
    return extTool.tool.inputSchema;
  }

  const metaTool = ctx.metaToolsByName.get(canonicalName);
  if (metaTool) {
    return metaTool.inputSchema;
  }

  return undefined;
}

export function getToolDescription(toolName: string, ctx: MCPServerContext): string {
  const canonicalName = normalizeToolName(toolName);

  const builtInTool = getAllToolsByName().get(canonicalName);
  if (builtInTool?.description) {
    return builtInTool.description.split('\n')[0] || 'No description available';
  }

  const extTool = ctx.extensionToolsByName.get(canonicalName);
  if (extTool?.tool?.description) {
    return extTool.tool.description.split('\n')[0] || 'No description available';
  }

  const metaTool = ctx.metaToolsByName.get(canonicalName);
  if (metaTool?.description) {
    return metaTool.description.split('\n')[0] || 'No description available';
  }

  return 'No description available';
}

export function isToolActive(toolName: string, ctx: MCPServerContext): boolean {
  const canonicalName = normalizeToolName(toolName);
  // Membership is checked against the three source collections directly: this
  // runs once per recommendation/route step, and rebuilding a Set over
  // `selectedTools` on every call dominated the cost of the whole probe.
  if (ctx.activatedToolNames.has(canonicalName)) return true;
  // Warmed handlers are callable through the proxy even though they are
  // absent from `tools/list`; "active" means reachable here.
  if (ctx.warmedToolNames?.has(canonicalName)) return true;
  return ctx.selectedTools.some((tool) => tool.name === canonicalName);
}

export function getAvailableToolNames(ctx: MCPServerContext): Set<string> {
  const builtInNames =
    getLoadedSearchCatalog()?.toolByName.keys() ?? allTools.map((tool) => tool.name);
  // Seed from the built-in names directly instead of spreading both iterables
  // into an intermediate array first — same insertion order, half the garbage.
  const available = new Set(builtInNames);
  for (const name of ctx.extensionToolsByName.keys()) available.add(name);
  return available;
}

export function getToolDomainFromContext(toolName: string, ctx: MCPServerContext): string | null {
  return (
    getLoadedSearchCatalog()?.domainByToolName.get(toolName) ??
    getToolDomain(toolName) ??
    ctx.extensionToolsByName.get(toolName)?.domain ??
    null
  );
}

// ── Runtime State Probing ──

export async function probeActivePage(ctx: MCPServerContext): Promise<boolean> {
  if (!ctx.pageController || typeof ctx.pageController.getPage !== 'function') return false;
  try {
    return Boolean(await ctx.pageController.getPage());
  } catch {
    return false;
  }
}

export function probeNetworkEnabled(ctx: MCPServerContext): boolean {
  if (!ctx.consoleMonitor) return false;
  try {
    if (typeof ctx.consoleMonitor.getNetworkStatus === 'function') {
      return Boolean(ctx.consoleMonitor.getNetworkStatus().enabled);
    }
    if (typeof ctx.consoleMonitor.isNetworkEnabled === 'function') {
      return Boolean(ctx.consoleMonitor.isNetworkEnabled());
    }
  } catch {
    /* probe failure → not enabled */
  }
  return false;
}

export function probeCapturedRequests(ctx: MCPServerContext): number {
  if (!ctx.consoleMonitor || typeof ctx.consoleMonitor.getNetworkRequests !== 'function') return 0;
  try {
    const requests = ctx.consoleMonitor.getNetworkRequests({ limit: 1 });
    return Array.isArray(requests) ? requests.length : 0;
  } catch {
    try {
      const requests = ctx.consoleMonitor.getNetworkRequests();
      return Array.isArray(requests) ? requests.length : 0;
    } catch {
      return 0;
    }
  }
}

/**
 * Probe for a live CDP connection without treating an available page as proof
 * of attachment. Network monitoring and managed target sessions expose the
 * same status flag, so either path can satisfy CDP-backed prerequisites.
 */
export function probeCdpSessionActive(ctx: MCPServerContext): boolean {
  if (ctx.consoleMonitor && typeof ctx.consoleMonitor.getNetworkStatus === 'function') {
    try {
      if (ctx.consoleMonitor.getNetworkStatus().cdpSessionActive) return true;
    } catch {
      /* probe failure → try the collector state below */
    }
  }

  const collector = ctx.collector;
  if (collector && typeof collector.getBrowserTargetSessionManager === 'function') {
    try {
      if (collector.getBrowserTargetSessionManager().getStatus().cdpSessionActive) return true;
    } catch {
      /* probe failure → try the attached target fallback below */
    }
  }

  if (collector && typeof collector.getAttachedTargetSession === 'function') {
    try {
      return collector.getAttachedTargetSession() !== null;
    } catch {
      /* probe failure → report no active CDP session */
    }
  }

  return false;
}

export async function getRoutingState(ctx: MCPServerContext): Promise<RoutingState> {
  return {
    hasActivePage: await probeActivePage(ctx),
    networkEnabled: probeNetworkEnabled(ctx),
    capturedRequestCount: probeCapturedRequests(ctx),
    cdpSessionActive: probeCdpSessionActive(ctx),
  };
}
