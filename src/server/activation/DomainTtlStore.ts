/**
 * Domain-level activation TTL store.
 *
 * Provides per-domain expiry timers that automatically deactivate tools when a
 * domain has not been used for a configurable duration, emitting canonical
 * EventBus deactivation contracts.
 */
import { logger } from '@utils/logger';
import { emitBusEvent } from '@server/EventBus';
import { getToolDomain } from '@server/registry/views';
import type { MCPServerContext } from '@server/MCPServer.context';
import { getRuntimeState } from '@server/runtime/ServerRuntimeState';
import { deactivateToolCore } from '@server/tool-lifecycle';
import {
  dropWarmedTool,
  touchWarmedTool,
  withToolListCause,
} from '@server/activation/toolListMutation';
import { MS_PER_MINUTE } from '@src/constants';

export interface DomainTtlEntry {
  timer: ReturnType<typeof setTimeout>;
  ttlMs: number;
  toolNames: Set<string>;
  /**
   * Monotonic generation, bumped on every start/refresh of the entry.
   *
   * A TTL callback that is replaced (startDomainTtl for the same domain) or
   * reset (refreshDomainTtl) may already be queued in the macrotask queue —
   * clearTimeout() cannot retract it. The callback compares its captured
   * generation against the entry currently in the map and bails out when it is
   * stale, so an old expiry can never deactivate the tools of a newer activation.
   */
  generation: number;
}

/** Structured outcome of deactivating a domain on TTL expiry or auto-prune. */
export interface DomainDeactivationResult {
  /** True only when at least one registered or warm tool was actually deactivated. */
  deactivated: boolean;
  /** Number of registered tools removed from tools/list. */
  removedCount: number;
  /** Number of warm-only router handlers retired. */
  warmedRetired: number;
  /** Tool names that transitioned out of active/warm state. */
  toolNames: string[];
}

let domainTtlGeneration = 0;

/**
 * Start a TTL timer for a domain activation.
 * If ttlMinutes is 0 or negative, no timer is set (permanent activation).
 *
 * @param ctx Server context holding domain TTL entries.
 * @param domain Domain identifier whose tools should expire together.
 * @param ttlMinutes Expiry window in minutes; <= 0 disables expiry.
 * @param toolNames Tool names tracked under this domain activation.
 */
export function startDomainTtl(
  ctx: MCPServerContext,
  domain: string,
  ttlMinutes: number,
  toolNames: Iterable<string>,
): void {
  // Clear any existing timer for this domain
  clearDomainTtl(ctx, domain);

  if (ttlMinutes <= 0) return;

  const ttlMs = ttlMinutes * MS_PER_MINUTE;
  const names = new Set(toolNames);
  const entry: DomainTtlEntry = {
    timer: 0 as unknown as ReturnType<typeof setTimeout>,
    ttlMs,
    toolNames: names,
    generation: ++domainTtlGeneration,
  };

  const timer = setTimeout(() => {
    // Stale-callback guard: the entry was replaced or refreshed after this
    // timer was scheduled — do not deactivate the newer activation's tools.
    if (ctx.domainTtlEntries.get(domain)?.generation !== entry.generation) {
      return;
    }
    logger.info(
      `Domain "${domain}" TTL expired (${ttlMinutes}min) — auto-deactivating ${names.size} tools`,
    );
    void deactivateDomainOnExpiry(ctx, domain).catch((err) => {
      logger.error(`Failed to deactivate domain "${domain}" on TTL expiry:`, err);
    });
  }, ttlMs);
  entry.timer = timer;

  ctx.domainTtlEntries.set(domain, entry);
}

/**
 * Refresh (reset) the TTL timer for a domain, keeping it alive.
 * No-op if the domain has no active TTL entry.
 *
 * @param ctx Server context holding domain TTL entries.
 * @param domain Domain identifier to refresh.
 */
export function refreshDomainTtl(ctx: MCPServerContext, domain: string): void {
  const existing = ctx.domainTtlEntries.get(domain);
  if (!existing) return;

  clearTimeout(existing.timer);
  const ttlMinutes = existing.ttlMs / MS_PER_MINUTE;

  // Replace the entry with a fresh object carrying a bumped generation. A
  // pre-refresh expiry callback that is already queued captured the OLD entry
  // object, whose generation is now stale — it will bail out instead of
  // deactivating the refreshed activation's tools (see DomainTtlEntry.generation).
  const entry: DomainTtlEntry = {
    timer: 0 as unknown as ReturnType<typeof setTimeout>,
    ttlMs: existing.ttlMs,
    toolNames: existing.toolNames,
    generation: ++domainTtlGeneration,
  };

  const timer = setTimeout(() => {
    if (ctx.domainTtlEntries.get(domain)?.generation !== entry.generation) {
      return;
    }
    logger.info(`Domain "${domain}" TTL expired (${ttlMinutes}min) — auto-deactivating`);
    void deactivateDomainOnExpiry(ctx, domain).catch((err) => {
      logger.error(`Failed to deactivate domain "${domain}" on TTL expiry:`, err);
    });
  }, entry.ttlMs);
  entry.timer = timer;

  ctx.domainTtlEntries.set(domain, entry);
}

/**
 * Refresh TTL for the domain that owns a given tool name.
 * Used in executeToolWithTracking to keep domains alive on usage.
 *
 * @param ctx Server context holding tool and TTL state.
 * @param toolName Executed tool name.
 */
export function refreshDomainTtlForTool(ctx: MCPServerContext, toolName: string): void {
  // A dispatched warm tool is the newest warm entry, whether or not its domain
  // carries a TTL timer.
  touchWarmedTool(ctx, toolName);
  // Check built-in domain
  let domain = getToolDomain(toolName);
  if (!domain) {
    // Check extension tools
    const extRecord = ctx.extensionToolsByName.get(toolName);
    if (extRecord) domain = extRecord.domain;
  }
  if (domain && ctx.domainTtlEntries.has(domain)) {
    refreshDomainTtl(ctx, domain);
  }
}

/**
 * Clear a domain's TTL timer without deactivating its tools.
 *
 * @param ctx Server context holding domain TTL entries.
 * @param domain Domain identifier to clear.
 */
export function clearDomainTtl(ctx: MCPServerContext, domain: string): void {
  const entry = ctx.domainTtlEntries.get(domain);
  if (entry) {
    clearTimeout(entry.timer);
    ctx.domainTtlEntries.delete(domain);
  }
  getRuntimeState(ctx)?.clearPendingDomainActivation(domain);
}

/**
 * Deactivate all tools belonging to a domain on TTL expiry or auto-prune.
 * Removes tools from activated sets, SDK registrations, router handlers, and
 * the warm dispatch cache, and emits canonical EventBus deactivation events.
 *
 * @param ctx Server context owning active tools, router, and event bus.
 * @param domain Domain identifier to deactivate.
 * @returns Structured deactivation summary indicating whether any tool changed state.
 */
export async function deactivateDomainOnExpiry(
  ctx: MCPServerContext,
  domain: string,
): Promise<DomainDeactivationResult> {
  const entry = ctx.domainTtlEntries.get(domain);
  if (!entry) {
    return { deactivated: false, removedCount: 0, warmedRetired: 0, toolNames: [] };
  }

  const toolNames = entry.toolNames;
  clearTimeout(entry.timer);
  ctx.domainTtlEntries.delete(domain);
  getRuntimeState(ctx)?.clearPendingDomainActivation(domain);

  let removedCount = 0;
  let warmedRetired = 0;
  const deactivatedTools: string[] = [];

  for (const name of toolNames) {
    // Warm-only entries are not in `activatedToolNames`, but they DO own a
    // router handler (that is what makes `call_tool` dispatchable). The timer
    // is their only reclamation path — skipping them leaked the handler and
    // kept the domain "enabled" forever.
    if (!ctx.activatedToolNames.has(name)) {
      try {
        if (dropWarmedTool(ctx, name)) {
          warmedRetired++;
          deactivatedTools.push(name);
        }
      } catch (error) {
        logger.warn(`Failed to retire warm tool "${name}" on domain TTL expiry:`, error);
      }
      continue;
    }

    // Per-tool error isolation: the TTL entry (and its timer) is already gone,
    // so a throw here would leave the remaining tools activated forever with
    // no retry path. Keep going and let the re-evaluation below re-report any
    // domain whose tools are still active.
    try {
      withToolListCause(ctx, 'prune', () =>
        deactivateToolCore(name, {
          activatedToolNames: ctx.activatedToolNames,
          activatedRegisteredTools: ctx.activatedRegisteredTools,
          router: ctx.router,
          extensionToolsByName: ctx.extensionToolsByName,
        }),
      );
    } catch (error) {
      logger.warn(`Failed to deactivate tool "${name}" on domain TTL expiry:`, error);
      continue;
    }

    removedCount++;
    deactivatedTools.push(name);
  }

  if (deactivatedTools.length > 0) {
    // Re-evaluate enabled domains
    ctx.enabledDomains.delete(domain);
    // Re-add domain if any tool from it is still reachable (base profile, other
    // activation, or a warm entry created after this TTL entry). Extension
    // tools are not in the built-in ToolCatalog, so resolve them through the
    // extension registry before concluding the domain is empty.
    const resolveDomain = (toolName: string): string | null =>
      getToolDomain(toolName) ?? ctx.extensionToolsByName.get(toolName)?.domain ?? null;
    for (const activeName of ctx.activatedToolNames) {
      if (resolveDomain(activeName) === domain) {
        ctx.enabledDomains.add(domain);
        break;
      }
    }
    for (const selectedTool of ctx.selectedTools) {
      const d = getToolDomain(selectedTool.name);
      if (d === domain) {
        ctx.enabledDomains.add(domain);
        break;
      }
    }
    for (const warmName of ctx.warmedToolNames ?? []) {
      if (resolveDomain(warmName) === domain) {
        ctx.enabledDomains.add(domain);
        break;
      }
    }

    // Only registered tools changed what the host sees; retiring warm handlers
    // must not invalidate the prompt-cache prefix.
    if (removedCount > 0) {
      try {
        await withToolListCause(ctx, 'prune', () => ctx.server.sendToolListChanged());
      } catch (e) {
        logger.warn('sendToolListChanged failed after domain TTL expiry:', e);
      }
    }

    const timestamp = new Date().toISOString();
    emitBusEvent(ctx.eventBus, 'tool.activation.changed', {
      action: 'deactivated',
      toolNames: deactivatedTools,
      timestamp,
    });
    for (const toolName of deactivatedTools) {
      emitBusEvent(ctx.eventBus, 'tool:deactivated', { toolName, domain, timestamp });
    }

    logger.info(
      `Domain "${domain}" deactivated: removed ${removedCount} tools, ` +
        `retired ${warmedRetired} warm handler(s)`,
    );
  }

  return {
    deactivated: deactivatedTools.length > 0,
    removedCount,
    warmedRetired,
    toolNames: deactivatedTools,
  };
}

/**
 * Stateful facade over domain TTL tracking bound to an MCPServerContext.
 */
export class DomainTtlStore {
  private readonly ctx: MCPServerContext;

  constructor(ctx: MCPServerContext) {
    this.ctx = ctx;
  }

  start(domain: string, ttlMinutes: number, toolNames: Iterable<string>): void {
    startDomainTtl(this.ctx, domain, ttlMinutes, toolNames);
  }

  refresh(domain: string): void {
    refreshDomainTtl(this.ctx, domain);
  }

  refreshForTool(toolName: string): void {
    refreshDomainTtlForTool(this.ctx, toolName);
  }

  clear(domain: string): void {
    clearDomainTtl(this.ctx, domain);
  }

  deactivateOnExpiry(domain: string): Promise<DomainDeactivationResult> {
    return deactivateDomainOnExpiry(this.ctx, domain);
  }
}
