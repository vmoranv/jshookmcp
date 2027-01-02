/**
 * Shared tool lifecycle helpers — single source of truth for activation /
 * deactivation sequences that were previously copy-pasted across 5 files.
 *
 * Centralising the core deactivation logic eliminates drift: a bug fixed in
 * one copy no longer silently persists in the other four.
 */

import { logger } from '@utils/logger';

/** Minimum surface needed by the extension tool registration helper. */
export interface ExtensionToolRegistrationDeps {
  activatedToolNames: Set<string>;
  activatedRegisteredTools: Map<string, unknown>;
  enabledDomains: Set<string>;
  registerSingleTool(tool: unknown): unknown;
  router: { addHandlers(handlers: Record<string, unknown>): void };
}

/** Minimum record shape needed to register an extension tool. */
export interface RegisterableExtensionToolRecord {
  name: string;
  domain: string;
  tool: unknown;
  handler?: unknown;
  registeredTool?: unknown;
  activatedAt?: string;
  activationSource?: 'reload' | 'activate_tools' | 'activate_domain';
}

/**
 * Core extension-tool registration sequence shared by ExtensionManager.tools
 * and DomainActivationService so activation does not depend on extensions.
 *
 * @param deps Server context subset owning tool registration and routing state.
 * @param record Extension tool record to register into the active tool set.
 * @param activationSource Origin of the activation for lifecycle telemetry.
 * @returns True when newly registered; false when already active.
 */
export function registerExtensionToolCore(
  deps: ExtensionToolRegistrationDeps,
  record: RegisterableExtensionToolRecord,
  activationSource: 'reload' | 'activate_tools' | 'activate_domain' = 'activate_tools',
): boolean {
  if (deps.activatedToolNames.has(record.name)) {
    deps.enabledDomains.add(record.domain);
    record.activationSource ??= activationSource;
    record.activatedAt ??= new Date().toISOString();
    return false;
  }

  const registeredTool = deps.registerSingleTool(record.tool);
  deps.activatedToolNames.add(record.name);
  deps.activatedRegisteredTools.set(record.name, registeredTool);
  record.registeredTool = registeredTool;
  record.activationSource = activationSource;
  record.activatedAt = new Date().toISOString();
  deps.enabledDomains.add(record.domain);

  if (record.handler) {
    deps.router.addHandlers({
      [record.name]: record.handler,
    });
  }

  return true;
}

/** Minimum surface needed by the deactivation helpers. */
export interface ToolDeactivationDeps {
  activatedToolNames: Set<string>;
  activatedRegisteredTools: Map<string, { remove(): void }>;
  router: { removeHandler(name: string): void };
  extensionToolsByName?: Map<
    string,
    {
      registeredTool?: unknown;
      activatedAt?: string;
      activationSource?: 'reload' | 'activate_tools' | 'activate_domain';
    }
  >;
}

/**
 * Core tool deactivation sequence shared by MCPServer,
 * MCPServer.activation.ttl, MCPServer.search.handlers.activate,
 * ExtensionManager.tools, and DynamicToolRegistry.
 *
 * Callers are responsible for:
 * - Pre-flight guards (circuit breaker, activation check)
 * - Extension-tool special handling (if any)
 * - sendToolListChanged() notification after deactivation
 */
export function deactivateToolCore(name: string, deps: ToolDeactivationDeps): void {
  // 1. Unregister the MCP tool
  const registeredTool = deps.activatedRegisteredTools.get(name);
  if (registeredTool) {
    try {
      registeredTool.remove();
    } catch (e) {
      logger.warn(`Failed to remove tool "${name}" during deactivation:`, e);
    }
  }

  // 2. Clean up handler and tracking state
  deps.router.removeHandler(name);
  deps.activatedToolNames.delete(name);
  deps.activatedRegisteredTools.delete(name);

  // 3. Clear extension tool registration AND activation state (if applicable).
  // Leaving `activatedAt` / `activationSource` behind would make a deactivated
  // tool still look reload-activated to `ExtensionManager.reload`'s
  // `autoActivatedTools` report (and to any TTL/LRU bookkeeping that reads the
  // same helper), so this is the single place that must reset all three.
  const extRecord = deps.extensionToolsByName?.get(name);
  if (extRecord) {
    extRecord.registeredTool = undefined;
    extRecord.activatedAt = undefined;
    extRecord.activationSource = undefined;
  }
}
