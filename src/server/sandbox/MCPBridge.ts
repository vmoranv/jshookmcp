/**
 * MCPBridge — Allows sandboxed scripts to invoke host MCP tools.
 *
 * The bridge wraps `executeToolWithTracking` and is injected as the
 * `mcp` global inside QuickJS.  It validates tool names against the
 * registered tool set before dispatching, preventing arbitrary
 * function calls from the sandbox.
 */

import { randomUUID } from 'node:crypto';
import type { SandboxDomainPort } from '@server/domains/shared/ports';
import type { ToolResponse } from '@server/types';

// ── Types ──

export interface BridgeCallRequest {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface MCPBridgeOptions {
  allowedTools?: readonly string[] | null;
}

// ── MCPBridge ──

export class MCPBridge {
  private readonly ctx: SandboxDomainPort;
  private allowlist: Set<string> | null = null;
  private readonly pendingCalls: BridgeCallRequest[] = [];

  /**
   * Cached `Set` of registered tool names, plus the `selectedTools` array
   * identity and length it was built from.
   *
   * `assertCallable` runs on every guest `mcp.call` AND on every host-side
   * `bridge.call()`, and previously allocated a ~736-element name array plus a
   * linear `.includes()` scan each time. The Set makes both O(1) with no
   * allocation.
   *
   * SECURITY: the cache must never go stale, or a tool that should be denied
   * becomes callable (or vice versa). `onRegistryInvalidate` is deliberately
   * NOT used here: it fires only on *registry* mutations (`ensureDomainLoaded`),
   * never when `ctx.selectedTools` — the array this bridge actually reads — is
   * reassigned or mutated in place, and it has no unsubscribe, so a bridge per
   * sandbox execution would leak a listener per run. Instead the array identity
   * + length are re-checked on every call. In `src/`, `selectedTools` is
   * assigned exactly once (MCPServer constructor) and never pushed/spliced, so
   * both checks are stable; if a future mutation path mutates it in place at
   * constant length, this cache must gain an explicit invalidation call there.
   */
  private registeredNames: Set<string> | null = null;
  private registeredNamesSource: readonly { name: string }[] | null = null;
  private registeredNamesLength = -1;
  /** Same generation as `registeredNames`, in `selectedTools` order. */
  private registeredNameList: string[] = [];

  constructor(ctx: SandboxDomainPort, options: MCPBridgeOptions = {}) {
    this.ctx = ctx;
    if (options.allowedTools !== undefined) {
      this.setAllowlist(options.allowedTools);
    }
  }

  /**
   * Restrict callable tools to a specific set.
   * Pass `null` to allow all registered tools (default).
   */
  setAllowlist(toolNames: readonly string[] | ReadonlySet<string> | null): void {
    this.allowlist = toolNames ? new Set(toolNames) : null;
  }

  /**
   * Snapshot of the current allowlist (`null` means all registered tools).
   * Callers that temporarily override the allowlist use this to restore it.
   */
  getAllowlist(): ReadonlySet<string> | null {
    return this.allowlist;
  }

  /**
   * Rebuild the name caches when `ctx.selectedTools` is replaced or its length
   * changes; otherwise reuse the previous generation.
   */
  private refreshRegisteredNames(): void {
    const tools = this.ctx.selectedTools ?? [];
    if (
      this.registeredNames === null ||
      this.registeredNamesSource !== tools ||
      this.registeredNamesLength !== tools.length
    ) {
      const names = tools.map((t) => t.name);
      this.registeredNameList = names;
      this.registeredNames = new Set(names);
      this.registeredNamesSource = tools;
      this.registeredNamesLength = tools.length;
    }
  }

  /**
   * Validate that a tool exists and is callable under the current allowlist.
   */
  assertCallable(toolName: string): void {
    this.refreshRegisteredNames();
    if (!this.registeredNames!.has(toolName)) {
      throw new Error(`Tool "${toolName}" is not a registered MCP tool`);
    }

    if (this.allowlist && !this.allowlist.has(toolName)) {
      throw new Error(`Tool "${toolName}" is not in the sandbox allowlist`);
    }
  }

  // ── Pending Call Queue (for orchestration loop) ──

  /**
   * Enqueue a tool call request from the sandbox.
   * Returns a unique callId that the sandbox can use to look up the result.
   */
  enqueue(toolName: string, args: Record<string, unknown> = {}): string {
    this.assertCallable(toolName);

    const id = randomUUID().slice(0, 8);
    this.pendingCalls.push({ id, toolName, args });
    return id;
  }

  /**
   * Drain all pending call requests. Returns the queued calls and clears the queue.
   */
  drainPending(): BridgeCallRequest[] {
    const calls = [...this.pendingCalls];
    this.pendingCalls.length = 0;
    return calls;
  }

  /**
   * Check whether there are pending calls waiting to be resolved.
   */
  hasPending(): boolean {
    return this.pendingCalls.length > 0;
  }

  // ── Direct Call (existing API) ──

  /**
   * Call a registered MCP tool by name.
   *
   * @throws Error if tool does not exist or is not in the allowlist.
   */
  async call(toolName: string, args: Record<string, unknown> = {}): Promise<unknown> {
    this.assertCallable(toolName);

    const response: ToolResponse = await this.ctx.executeToolWithTracking(toolName, args);

    // Extract content from the MCP response wrapper
    if (response.content && Array.isArray(response.content)) {
      const textParts: string[] = [];
      for (const item of response.content) {
        if (item.type === 'text') {
          textParts.push(item.text);
        }
      }
      const combined = textParts.join('\n');

      // Try to parse as JSON for structured results
      try {
        return JSON.parse(combined);
      } catch {
        return combined;
      }
    }

    return response;
  }

  /**
   * Return the names of all tools callable from the sandbox.
   */
  listAvailableTools(): string[] {
    this.refreshRegisteredNames();
    // Copy: callers must not be able to mutate the cached name list.
    const allTools = [...this.registeredNameList];
    const allowlist = this.allowlist;
    if (allowlist) {
      return allTools.filter((n) => allowlist.has(n));
    }
    return allTools;
  }
}
