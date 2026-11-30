/**
 * Cache-safe tool-list mutation policy.
 *
 * Provider prompt caches are prefix-based over `tools → system → messages`, so
 * any change to a tool definition invalidates the entire cached prefix. The
 * server therefore separates two things that used to be one:
 *
 *   - **dispatchability** — `ctx.router` knows a handler for the tool, so
 *     `call_tool({name, args})` can execute it. Costs memory only.
 *   - **exposure** — the definition is registered on the MCP server and appears
 *     in `tools/list`. Costs the host's whole prompt cache.
 *
 * Warming is always safe; exposing is gated by `MCP_TOOL_LIST_MUTATION_POLICY`
 * and, in `idle-only`, by whether the host cache was cold when this request
 * started (see `markInboundToolCall`).
 */
import type { MCPServerContext } from '@server/MCPServer.context';
import { getToolRequestContext } from '@server/runtime/ToolRequestContext';
import {
  MCP_TOOL_LIST_MUTATION_POLICY,
  SEARCH_WARM_SET_CAPACITY,
  TOOL_LIST_IDLE_WINDOW_MS,
  type ToolListMutationPolicy,
  type ToolListMutationReason,
} from '@src/constants';

/**
 * Warm recency, kept beside `warmedToolNames` (a Set for the public contract).
 * Insertion order is recency; `noteWarmedTool` inserts, `touchWarmedTool`
 * promotes, and overflow evicts the front.
 *
 * Keyed by the Set, not by the context: the HTTP v2 leg builds a fresh facade
 * per request while `warmedToolNames` stays process-wide, so a context-keyed
 * map would reset the LRU on every exchange and let the shared set (and the
 * router handlers it owns) grow without bound.
 */
const warmRecency = new WeakMap<Set<string>, Map<string, true>>();

function recencyFor(set: Set<string>): Map<string, true> {
  let recency = warmRecency.get(set);
  if (!recency) {
    recency = new Map();
    warmRecency.set(set, recency);
  }
  return recency;
}

export interface ToolListMutationDecision {
  readonly policy: ToolListMutationPolicy;
  /** Whether the host prompt cache was cold when the current request started. */
  readonly cacheCold: boolean;
  /** Whether activation may register definitions into `tools/list` now. */
  readonly allowRegistration: boolean;
}

/**
 * Advisory signal from the dispatch boundary.
 *
 * Captured once in the request's AsyncLocalStorage context. Separate requests
 * can overlap without sharing their cold verdict; nested `call_tool` dispatch
 * sees the same request context and does not move the idle clock a second time.
 */
export function markInboundToolCall(ctx: MCPServerContext): void {
  const request = getToolRequestContext();
  if (request?.toolListCacheCold !== undefined) return;
  const now = Date.now();
  const lastInbound = ctx.lastInboundAt ?? 0;
  const idleMs = lastInbound === 0 ? Number.POSITIVE_INFINITY : now - lastInbound;
  const cacheCold = idleMs > TOOL_LIST_IDLE_WINDOW_MS;
  ctx.cacheColdAtRequestStart = cacheCold;
  ctx.lastInboundAt = now;
  if (request) request.toolListCacheCold = cacheCold;
}

/**
 * Record that a tool is dispatchable without being exposed. Partial contexts
 * (tests, recovery hosts) may predate the field, hence the lazy init.
 *
 * The warm set is bounded (SEARCH_WARM_SET_CAPACITY). Eviction removes the
 * router handler, which is the memory a warm entry owns; a registered tool is
 * left alone — it lives in `tools/list` and its handler belongs to the registry.
 */
export function noteWarmedTool(ctx: MCPServerContext, name: string): void {
  const set = (ctx.warmedToolNames ??= new Set<string>());
  const recency = recencyFor(set);
  recency.delete(name);
  recency.set(name, true);
  if (set.has(name)) return;
  set.add(name);
  evictWarmOverflow(ctx, set, recency);
}

function evictWarmOverflow(
  ctx: MCPServerContext,
  set: Set<string>,
  recency: Map<string, true>,
): void {
  while (recency.size > SEARCH_WARM_SET_CAPACITY) {
    const oldest = recency.keys().next().value;
    if (oldest === undefined) return;
    recency.delete(oldest);
    set.delete(oldest);
    if (ctx.activatedToolNames?.has(oldest)) continue;
    ctx.router?.removeHandler(oldest);
  }
}

/** Promote a warm entry: it was just dispatched, so it is the newest again. */
export function touchWarmedTool(ctx: MCPServerContext, name: string): void {
  const set = ctx.warmedToolNames;
  if (!set?.has(name)) return;
  const recency = recencyFor(set);
  recency.delete(name);
  recency.set(name, true);
}

/**
 * Forget warm bookkeeping for `name` while leaving its router handler in
 * place. Used when a warmed tool is registered later: the SDK registration owns
 * the handler and `tools/list` now exposes it, so only the warm marker and its
 * LRU slot are stale.
 */
export function clearWarmedTool(ctx: MCPServerContext, name: string): boolean {
  const set = ctx.warmedToolNames;
  if (!set?.delete(name)) return false;
  warmRecency.get(set)?.delete(name);
  return true;
}

/**
 * Retire a warm entry: drop the bookkeeping AND the router handler that made
 * `call_tool` dispatchable. A registered tool's handler is left alone — it
 * belongs to the SDK registration, not to the warm cache.
 */
export function dropWarmedTool(ctx: MCPServerContext, name: string): boolean {
  if (!clearWarmedTool(ctx, name)) return false;
  if (!ctx.activatedToolNames?.has(name)) ctx.router?.removeHandler(name);
  return true;
}

export function isWarmedTool(ctx: MCPServerContext, name: string): boolean {
  return ctx.warmedToolNames?.has(name) ?? false;
}

export function decideToolListMutation(ctx: MCPServerContext): ToolListMutationDecision {
  const policy = MCP_TOOL_LIST_MUTATION_POLICY;
  // No inbound observation yet means no warm-prefix evidence; treat it as cold
  // so hosts that never call `markInboundToolCall` keep activating.
  const cacheCold =
    getToolRequestContext()?.toolListCacheCold ?? ctx.cacheColdAtRequestStart ?? true;
  const allowRegistration = policy === 'always' || (policy === 'idle-only' && cacheCold);
  return { policy, cacheCold, allowRegistration };
}

/**
 * Attribute the next tool-surface mutation to `reason`.
 *
 * Wrap only the SYNCHRONOUS SDK calls (`registerSingleTool`, `remove()`,
 * `sendToolListChanged`) — not the surrounding `await`. The notifier reads this
 * field while folding each notification into the batch ledger, so an async
 * wrapper would let a later, unrelated mutation inherit the cause.
 */
export function withToolListCause<T>(
  ctx: MCPServerContext,
  reason: ToolListMutationReason,
  mutate: () => T,
): T {
  const previous = ctx.toolListCause;
  ctx.toolListCause = reason;
  try {
    return mutate();
  } finally {
    ctx.toolListCause = previous;
  }
}
