import { ProtocolError, fromJsonSchema } from '@modelcontextprotocol/server';
import type { RegisteredTool, Tool } from '@modelcontextprotocol/server';
import { ZodError, z } from 'zod';
import { logger } from '@utils/logger';
import { ToolError } from '@errors/ToolError';
import { MetricNames, resolveInstrumentation } from '@utils/instrumentation';
import type { ToolArgs, ToolResponse } from '@server/types';
import { buildZodShape } from '@server/MCPServer.schema';
import { emitBusEvent } from '@server/EventBus';
import type { MCPServerContext } from '@server/MCPServer.context';
import { decideToolListMutation, markInboundToolCall } from '@server/activation/toolListMutation';
import { attachToolRequestMeta } from '@server/runtime/tool-request-meta';
import {
  getToolRequestContext,
  runWithToolRequestContext,
  type ToolRequestExtra,
} from '@server/runtime/ToolRequestContext';
import type { ToolListMutationPolicy, ToolListMutationReason } from '@src/constants';
import { asToolResponse } from '@server/domains/shared/response';
import { R } from '@server/domains/shared/ResponseBuilder';

/**
 * Convert a thrown handler error into a tool result.
 *
 * MCP separates two failure planes (Tools spec, "Error Handling"):
 *  - Protocol errors — unknown method, malformed request — stay JSON-RPC errors.
 *  - Tool execution errors — including invalid arguments — are returned as a
 *    result with `isError: true`, so the model can see the failure and
 *    self-correct. 2025-11-25 (SEP-1303) made the invalid-argument case
 *    explicit.
 *
 * Only `ProtocolError` is protocol-level here. Everything else is a failed
 * call and must not be dressed up as a protocol fault.
 */
function toToolErrorResponse(toolName: string, error: unknown): ToolResponse {
  if (error instanceof ProtocolError) {
    throw error;
  }

  if (error instanceof ZodError) {
    logger.error(`Tool validation failed: ${toolName}`, error);
    // Attach the code to a plain Error: `R.fail` only reads `.code`, and this
    // keeps the mapper independent of the ToolError constructor signature.
    const validationError = Object.assign(
      new Error(`Validation Error in ${toolName}: ${error.message}`),
      { code: 'VALIDATION' as const },
    );
    return R.fail(validationError).json();
  }

  if (error instanceof ToolError) {
    logger.error(`Tool execution failed [${error.code}]: ${toolName} - ${error.message}`);
    const builder = R.fail(error);
    if (error.details) builder.set('details', error.details);
    return builder.json();
  }

  logger.error(`Tool execution failed: ${toolName}`, error);
  const message = error instanceof Error ? error.message : String(error);
  const runtimeError = Object.assign(new Error(`Execution Failed in ${toolName}: ${message}`), {
    code: 'RUNTIME' as const,
  });
  return R.fail(runtimeError).json();
}

import type { BuiltTool } from '@server/registry/tool-builder';
import { MCP_COMPACT_SCHEMA } from '@src/constants';

type JsonSchemaObj = Record<string, unknown> & {
  properties?: Record<string, JsonSchemaObj>;
  items?: JsonSchemaObj;
  additionalProperties?: unknown;
};

interface CachedToolShape {
  readonly shape: Record<string, z.ZodTypeAny>;
  readonly hasProps: boolean;
}

const strippedSchemaCache = new WeakMap<JsonSchemaObj, JsonSchemaObj>();
const compiledShapeCache = new WeakMap<object, CachedToolShape>();
const compiledOutputSchemaCache = new WeakMap<object, ReturnType<typeof fromJsonSchema>>();

/**
 * Recursively strip `description` fields from a tool JSON Schema object,
 * memoized by object identity via `WeakMap` so repeated registrations do not
 * deep-clone static schemas.
 *
 * @param schema - JSON Schema object to strip.
 * @returns Stripped JSON Schema object (cached per input reference).
 */
export function stripParamDescriptions(schema: JsonSchemaObj): JsonSchemaObj {
  const cached = strippedSchemaCache.get(schema);
  if (cached !== undefined) {
    return cached;
  }

  const clone: JsonSchemaObj = { ...schema };
  if (clone.properties) {
    const props: Record<string, JsonSchemaObj> = {};
    for (const [key, val] of Object.entries(clone.properties)) {
      const { description: _d, ...rest } = val;
      props[key] = stripParamDescriptions(rest as JsonSchemaObj);
    }
    clone.properties = props;
  }
  if (clone.items && typeof clone.items === 'object') {
    const { description: _d, ...rest } = clone.items as JsonSchemaObj;
    clone.items = stripParamDescriptions(rest);
  }
  if (
    clone.additionalProperties &&
    typeof clone.additionalProperties === 'object' &&
    !Array.isArray(clone.additionalProperties)
  ) {
    clone.additionalProperties = stripParamDescriptions(
      clone.additionalProperties as JsonSchemaObj,
    );
  }
  strippedSchemaCache.set(schema, clone);
  return clone;
}

const EMPTY_TOOL_SHAPE: CachedToolShape = Object.freeze({
  shape: Object.freeze({}),
  hasProps: false,
});

function getCachedToolShape(rawSchema: unknown): CachedToolShape {
  if (!rawSchema || typeof rawSchema !== 'object') {
    return EMPTY_TOOL_SHAPE;
  }
  const cached = compiledShapeCache.get(rawSchema);
  if (cached !== undefined) {
    return cached;
  }
  const shape = buildZodShape(rawSchema as Record<string, unknown>);
  const entry: CachedToolShape = {
    shape,
    hasProps: Object.keys(shape).length > 0,
  };
  compiledShapeCache.set(rawSchema, entry);
  return entry;
}

function getCachedOutputSchema(outputSchema: object): ReturnType<typeof fromJsonSchema> {
  const cached = compiledOutputSchemaCache.get(outputSchema);
  if (cached !== undefined) {
    return cached;
  }
  const compiled = fromJsonSchema(outputSchema as Parameters<typeof fromJsonSchema>[0]);
  compiledOutputSchemaCache.set(outputSchema, compiled);
  return compiled;
}

/** Minimal surface of the SDK's inner `Server` that the cache installer reaches into. */
interface SdkServerInternals {
  _requestHandlers?: Map<string, (request: unknown, extra?: unknown) => unknown>;
  setRequestHandler(schema: unknown, handler: (request: unknown, extra?: unknown) => unknown): void;
}

/** Servers that already have a cached tools/list handler installed. */
const installedCachedListHandlers = new WeakSet<object>();

interface ToolListSnapshot {
  /** One serialized entry per tool, in registration order. */
  readonly entries: readonly string[];
  readonly names: readonly string[];
  readonly json: string;
}

/** Cap on tool names carried by the telemetry event (metadata-only payload). */
const TOOL_LIST_EVENT_NAME_LIMIT = 50;

function readToolNames(tools: readonly unknown[]): string[] {
  const names: string[] = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    const name = (tool as { name?: unknown }).name;
    if (typeof name === 'string') names.push(name);
  }
  return names;
}

function captureToolListSnapshot(tools: readonly unknown[]): ToolListSnapshot {
  const entries = tools.map((tool) => (tool === undefined ? 'null' : JSON.stringify(tool)));
  return {
    entries,
    names: readToolNames(tools),
    // Concatenating per-entry JSON equals JSON.stringify(tools) for plain
    // objects, and keeps the per-entry bytes available for prefix comparison.
    json: `[${entries.join(',')}]`,
  };
}

function estimatePayloadTokens(text: string): number {
  // Same ceil(length / 4) heuristic as estimateToolTokens: chars, not bytes.
  return Math.ceil(text.length / 4);
}

/**
 * Ledger for one tool-surface mutation batch: every SDK `sendToolListChanged`
 * call between two `tools/list` recomputations.
 *
 * The cache verdict is captured on the FIRST notification, because that is the
 * moment the host cache is actually destroyed; re-reading it at emission time
 * would describe whatever request happened to trigger the next list.
 */
interface ToolListMutationBatch {
  readonly firstMutationAt: string;
  lastMutationAt: string;
  notifications: number;
  readonly reasons: ToolListMutationReason[];
  readonly cacheCold: boolean;
  readonly mutationPolicy: ToolListMutationPolicy;
  readonly sessionId: string | null;
}

/** Primary cause of a multi-cause batch, most explicit first. */
const MUTATION_REASON_PRIORITY: readonly ToolListMutationReason[] = [
  'activate',
  'deactivate',
  'boost',
  'extension',
  'prune',
  'system',
];

function primaryMutationReason(reasons: readonly ToolListMutationReason[]): ToolListMutationReason {
  for (const candidate of MUTATION_REASON_PRIORITY) {
    if (reasons.includes(candidate)) return candidate;
  }
  return 'system';
}

/**
 * Report one tool-surface mutation batch.
 *
 * Called when the mutated list is actually re-served, because only there are
 * the new serialized bytes available: diffing at notification time would force
 * an extra ~55ms Zod→JSON Schema pass inside the caller's request.
 *
 * Two orthogonal facts replace the old `prefixStable`:
 *   - `toolsArrayUnchanged` — the payload did not move, so the host cache
 *     survived despite the notification.
 *   - `appendOnly` — old entries are a strict prefix of the new ones, the only
 *     shape that can reuse cached tool-definition bytes (and only if the host
 *     pinned its breakpoint at the old tail).
 *
 * The counter fires only for real rewrites, so
 * `sum(tool_list_mutations_total) == count(events where !toolsArrayUnchanged)`.
 */
function emitToolListMutated(
  ctx: MCPServerContext,
  before: ToolListSnapshot,
  after: ToolListSnapshot,
  batch: ToolListMutationBatch,
): void {
  let commonPrefixTools = 0;
  const shared = Math.min(before.entries.length, after.entries.length);
  while (
    commonPrefixTools < shared &&
    before.entries[commonPrefixTools] === after.entries[commonPrefixTools]
  ) {
    commonPrefixTools += 1;
  }

  const beforeNames = new Set(before.names);
  const afterNames = new Set(after.names);
  const added = after.names.filter((name) => !beforeNames.has(name));
  const removed = before.names.filter((name) => !afterNames.has(name));
  const reordered =
    added.length === 0 &&
    removed.length === 0 &&
    before.names.some((name, index) => name !== after.names[index]);
  const truncated =
    added.length > TOOL_LIST_EVENT_NAME_LIMIT || removed.length > TOOL_LIST_EVENT_NAME_LIMIT;
  const tokensBefore = estimatePayloadTokens(before.json);
  const tokensAfter = estimatePayloadTokens(after.json);
  const toolsArrayUnchanged = before.json === after.json;
  const appendOnly =
    !toolsArrayUnchanged &&
    commonPrefixTools === before.entries.length &&
    before.entries.length < after.entries.length &&
    removed.length === 0;

  if (ctx.eventBus) {
    emitBusEvent(ctx.eventBus, 'tool.list_mutated', {
      reason: primaryMutationReason(batch.reasons),
      reasons: [...batch.reasons],
      cacheCold: batch.cacheCold,
      mutationPolicy: batch.mutationPolicy,
      notifications: batch.notifications,
      sessionId: batch.sessionId,
      firstMutationAt: batch.firstMutationAt,
      lastMutationAt: batch.lastMutationAt,
      emittedAt: new Date().toISOString(),
      toolsArrayUnchanged,
      appendOnly,
      commonPrefixTools,
      added: added.slice(0, TOOL_LIST_EVENT_NAME_LIMIT),
      removed: removed.slice(0, TOOL_LIST_EVENT_NAME_LIMIT),
      reordered,
      toolCountBefore: before.names.length,
      toolCountAfter: after.names.length,
      toolCountDelta: after.names.length - before.names.length,
      byteLengthBefore: Buffer.byteLength(before.json, 'utf8'),
      byteLengthAfter: Buffer.byteLength(after.json, 'utf8'),
      estimatedTokensBefore: tokensBefore,
      estimatedTokensAfter: tokensAfter,
      estimatedTokenDelta: tokensAfter - tokensBefore,
      truncated,
      timestamp: batch.firstMutationAt,
    });
  }

  if (!toolsArrayUnchanged) {
    resolveInstrumentation(ctx).emitMetric(MetricNames.toolListMutationsTotal, 1, 'counter', {
      reason: primaryMutationReason(batch.reasons),
      cache_cold: batch.cacheCold,
    });
  }
}

/**
 * Install a memoized tools/list handler that reuses the serialized tool list
 * until the tool set mutates.
 *
 * The MCP SDK's built-in tools/list handler re-serializes every registered
 * tool's Zod schema into JSON Schema on each call — ~370KB across 711 tools,
 * ~55ms CPU per list. The serialized result only changes when a tool is
 * registered / updated / removed, so caching it collapses repeat lists to a
 * single serialization.
 *
 * Invalidation signal: the SDK calls `sendToolListChanged()` on every
 * register/update/remove/enable/disable, so wrapping it captures every mutation
 * in one place without touching individual registration call sites.
 *
 * Idempotent per server; a no-op when the SDK handler is not yet registered
 * (it is installed lazily on first `registerTool`, so `registerSingleTool` calls
 * this after registration).
 */
export function installCachedToolListHandler(ctx: MCPServerContext): void {
  const server = ctx.server;
  if (installedCachedListHandlers.has(server)) return;

  const inner = (server as unknown as { server: SdkServerInternals }).server;
  const original = inner?.['_requestHandlers']?.get('tools/list');
  if (typeof original !== 'function') return; // SDK internals changed — keep default.

  installedCachedListHandlers.add(server);

  let version = 0;
  let cached: { tools: unknown[] } | null = null;
  let cachedVersion = -1;
  let cachedSnapshot: ToolListSnapshot | null = null;
  let batch: ToolListMutationBatch | null = null;

  /**
   * Fold every SDK notification into one batch. Ledger work is O(1) and the
   * client notification is forwarded unchanged, so host visibility and
   * ordering are identical to the unwrapped notifier.
   */
  const originalSend = server.sendToolListChanged.bind(server);
  server.sendToolListChanged = () => {
    version += 1;
    const now = new Date().toISOString();
    const cause = ctx.toolListCause ?? 'system';
    if (batch === null) {
      const decision = decideToolListMutation(ctx);
      batch = {
        firstMutationAt: now,
        lastMutationAt: now,
        notifications: 0,
        reasons: [],
        cacheCold: decision.cacheCold,
        mutationPolicy: decision.policy,
        sessionId: getToolRequestContext()?.sessionId ?? null,
      };
    }
    batch.notifications += 1;
    batch.lastMutationAt = now;
    if (!batch.reasons.includes(cause)) batch.reasons.push(cause);
    originalSend();
  };

  inner.setRequestHandler('tools/list', async (request, ctxArg) => {
    if (cached === null || version !== cachedVersion) {
      // Claim the batch before awaiting: concurrent lists must not emit the
      // same mutations twice, and mutations that land during the await belong
      // to the next batch (hence `cachedVersion = target`, not `version`).
      const target = version;
      const pending = batch;
      batch = null;
      let result: { tools?: unknown[] } & Record<string, unknown>;
      try {
        // ctx is forwarded opaquely to the SDK's own tools/list handler — both
        // sides share the v2 ServerContext shape, so no property access here.
        result = (await original(request, ctxArg)) as typeof result;
      } catch (error) {
        // Keep the telemetry for the next successful list rather than dropping
        // mutations because this one failed.
        if (pending && batch === null) batch = pending;
        throw error;
      }
      // Preserve the rest of the SDK result (`nextCursor`, `_meta`, ...): only
      // the tool array is ours to normalize.
      const tools = result.tools;
      cached = { ...result, tools: Array.isArray(tools) ? tools : [] };
      cachedVersion = target;
      const nextSnapshot = captureToolListSnapshot(cached.tools);
      // The first list of a session is a baseline, not a mutation.
      if (cachedSnapshot && pending) {
        emitToolListMutated(ctx, cachedSnapshot, nextSnapshot, pending);
      }
      cachedSnapshot = nextSnapshot;
    }
    return cached;
  });
}

export function registerSingleTool(
  ctx: MCPServerContext,
  toolDef: Tool,
  options?: { isModern?: boolean },
): RegisteredTool {
  const builtTool = toolDef as BuiltTool;
  if (builtTool.autocompleteHandlers) {
    ctx.toolAutocompleteHandlers.set(toolDef.name, builtTool.autocompleteHandlers);
  }

  const rawSchema =
    MCP_COMPACT_SCHEMA && toolDef.inputSchema
      ? stripParamDescriptions(toolDef.inputSchema as JsonSchemaObj)
      : toolDef.inputSchema;
  const { shape, hasProps } = getCachedToolShape(rawSchema);
  const description = toolDef.description ?? toolDef.name;
  const registrationMetadata = {
    ...(toolDef.annotations ? { annotations: toolDef.annotations } : {}),
    ...(builtTool.outputSchema && typeof builtTool.outputSchema === 'object'
      ? { outputSchema: getCachedOutputSchema(builtTool.outputSchema) }
      : {}),
  };

  if (hasProps) {
    const registeredTool = ctx.server.registerTool(
      toolDef.name,
      {
        description,
        inputSchema: shape as unknown as Record<string, z.ZodType>,
        ...registrationMetadata,
      },
      // Param is named `extra` (not v2's `ctx`) on purpose: the surrounding
      // scope already binds `ctx` to the MCPServerContext. ToolRequestExtra is
      // a structural subset of the v2 ServerContext, so the shape is correct.
      async (args: ToolArgs, extra?: ToolRequestExtra) => {
        return runWithToolRequestContext(
          extra,
          async () => {
            markInboundToolCall(ctx);
            try {
              const augmentedArgs = attachToolRequestMeta(args, extra);
              // If taskStore is provided (SDK handles polling), we can use it internally if needed
              return asToolResponse(await ctx.executeToolWithTracking(toolDef.name, augmentedArgs));
            } catch (error) {
              return toToolErrorResponse(toolDef.name, error);
            }
          },
          options,
        );
      },
    );

    if (builtTool.execution) registeredTool.execution = builtTool.execution;

    installCachedToolListHandler(ctx);

    return registeredTool;
  }

  const registeredTool = ctx.server.registerTool(
    toolDef.name,
    { description, ...registrationMetadata },
    async (_args: unknown, extra?: ToolRequestExtra) => {
      return runWithToolRequestContext(
        extra,
        async () => {
          markInboundToolCall(ctx);
          try {
            const augmentedArgs = attachToolRequestMeta({}, extra);
            return asToolResponse(await ctx.executeToolWithTracking(toolDef.name, augmentedArgs));
          } catch (error) {
            return toToolErrorResponse(toolDef.name, error);
          }
        },
        options,
      );
    },
  );

  if (builtTool.execution) registeredTool.execution = builtTool.execution;

  installCachedToolListHandler(ctx);

  return registeredTool;
}
