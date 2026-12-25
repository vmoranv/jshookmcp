/**
 * MCPServer.execution — Tool execution orchestration with tracking
 *
 * Extracted from MCPServer.ts to isolate the execution pipeline:
 * - Circuit breaker checks
 * - Browser session coordination
 * - Large data offloading
 * - Context enrichment
 * - Token budget tracking
 * - Domain TTL refresh
 * - Event bus notifications
 * - Execution metrics collection (E2E performance testing)
 * - Instrumentation spans/metrics (see src/server/observability/)
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { logger } from '@utils/logger';
import { sensitiveJsonReplacer } from '@utils/redaction';
import { asErrorResponse, asTextResponse } from '@server/domains/shared/response';
import { getToolDomain } from '@server/ToolCatalog';
import {
  areDangerousCapabilitiesAllowed,
  buildDangerousCapabilityDenyResponse,
  classifyDangerousCapability,
} from '@server/security/dangerousCapabilities';
import {
  classifyErrorKind,
  classifyFailureCause,
  type ToolCallErrorKind,
} from '@server/observability/ToolCallTraceRecorder';
import { failureStageSpan } from '@server/observability/FailureStageSpan';
import { fastValidateToolArgs } from '@server/registry/compiled-validators';
import { refreshDomainTtlForTool } from '@server/MCPServer.activation.ttl';
import { isWarmedTool } from '@server/activation/toolListMutation';
import { wireDispatchHandlers } from '@server/activation/toolDispatchWiring';
import { recordToolUse } from '@server/MCPServer.search.helpers';
import { emitBusEvent } from '@server/EventBus';
import {
  MetricNames,
  resolveInstrumentation,
  SpanNames,
} from '@server/observability/InstrumentationContract';
import { renderToolArgsAttrs } from '@server/observability/toolArgsPolicy';
import { launchSignalAttrs } from '@server/observability/launchSignals';
import { failureSpanAttrs } from '@server/observability/failureFingerprint';
import {
  buildDoomLoopErrorResponse,
  buildToolGateDenyResponse,
  compileToolRules,
  evaluateToolRules,
  stableSerializeArgs,
  type ToolPermissionRule,
} from '@server/ToolCallContextGuard';
import type { ToolExecutionConfig } from '@internal-types/config';
import { getTypedDomain, type MCPServerContext } from '@server/MCPServer.context';
import type { ToolArgs, ToolResponse } from '@server/types';
import {
  ARGS_PREVIEW_MAX_CHARS,
  COST_HINT_DEFAULT,
  COST_HINT_FEEDBACK,
  COST_HINT_MULTIPLIER,
  COST_HINT_SEARCH,
  COST_HINT_SECURITY,
  COST_HINT_WORKFLOW,
  DEFAULT_RETRY_AFTER_SEC,
  MCP_DOOM_LOOP_THRESHOLD,
  TOOL_EXEC_HANG_WATCHDOG_MS,
} from '@src/constants';
import {
  BrowserSessionQueueError,
  parseBrowserSessionSnapshot,
} from '@server/runtime/BrowserSessionCoordinator';
import { BrowserFleetLeaseError, type BrowserFleetRoute } from '@server/runtime/BrowserFleetRouter';
import type { SpanLike } from '@server/observability/InstrumentationContract';
import { getToolRequestContext } from '@server/runtime/ToolRequestContext';
import { SessionScopedResourcePoolCapacityError } from '@server/runtime/SessionScopedResourcePool';
import {
  shouldCollectExecutionMetrics,
  captureExecutionMetricMemory,
  buildExecutionMetrics,
  appendExecutionMetrics,
} from '@server/MCPServer.metrics';

const DIRECT_COST_KEYS = ['durationMs', 'waitMs', 'captureDurationMs', 'sampleDurationMs'] as const;
const TIMEOUT_COST_KEYS = ['timeoutMs', 'timeout'] as const;
const MIN_BROWSER_COST_HINT_MS = 1;
const MAX_BROWSER_COST_HINT_MS = 30_000;

function finitePositiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** Max characters of an error message carried on execution events (metadata only). */
const EXECUTION_EVENT_ERROR_SUMMARY_MAX_CHARS = 200;

/**
 * Resolve the MCP session id attached to a tool call for event metadata:
 * explicit `_meta.sessionId` wins over the per-request AsyncLocalStorage scope.
 */
function resolveCallSessionId(args: ToolArgs): string | null {
  const explicit = (args['_meta'] as { sessionId?: unknown } | undefined)?.sessionId;
  if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim();
  return getToolRequestContext()?.sessionId ?? null;
}

/** Truncate an error message for `tool.execution.finished.errorSummary` (no payloads). */
function truncateErrorSummary(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > EXECUTION_EVENT_ERROR_SUMMARY_MAX_CHARS
    ? `${message.slice(0, EXECUTION_EVENT_ERROR_SUMMARY_MAX_CHARS)}…`
    : message;
}

/** What a soft-fail ToolResponse says about the failure. */
interface SoftFailReport {
  readonly message: string | null;
  /** `ToolErrorCode` carried on the payload, when the handler supplied one. */
  readonly code: string | null;
}

/** Strip the `Error: ` prefix `asErrorResponse` prepends before classifying. */
const AS_ERROR_PREFIX = 'Error: ';

function stripAsErrorPrefix(message: string): string {
  return message.startsWith(AS_ERROR_PREFIX) ? message.slice(AS_ERROR_PREFIX.length) : message;
}

/**
 * Extract the failure reason AND the error code from a soft-fail ToolResponse
 * (handler returned without throwing).
 *
 * ResponseBuilder.fail() writes the message to both `payload.error` and
 * `payload.message`, and — since the same change that added failure
 * classification — the `ToolError` code to `payload.code`. Structured responses
 * carry it on the envelope or inside the text content. A response that does not
 * report a failure yields `{ message: null, code: null }` — a successful
 * response must never contribute an `error` span attribute or an error class.
 */
function readSoftFailResponse(response: unknown): SoftFailReport {
  const none: SoftFailReport = { message: null, code: null };
  if (!response || typeof response !== 'object') return none;
  const r = response as Record<string, unknown>;
  if (r.isError !== true && r.success !== false) return none;

  const structured =
    r.structuredContent && typeof r.structuredContent === 'object'
      ? (r.structuredContent as Record<string, unknown>)
      : undefined;
  const code = firstString([r.code, structured?.['code']]);

  const candidates: unknown[] = [r.error, r.message, structured?.['error']];
  const direct = firstString(candidates);
  if (direct !== null) {
    return { message: truncateErrorSummary(new Error(stripAsErrorPrefix(direct))), code };
  }

  // Last resort: parse the first text content block (ResponseBuilder.json()
  // serialises the payload into it; raw non-ResponseBuilder handlers encode
  // `success:false, error:"..."` there directly, and `asErrorResponse` writes
  // a bare `Error: <message>` string).
  const first = (r.content as { type?: string; text?: unknown }[] | undefined)?.[0];
  if (first?.type === 'text' && typeof first.text === 'string') {
    try {
      const parsed = JSON.parse(first.text) as Record<string, unknown>;
      const parsedError = firstString([parsed['error'], parsed['message']]);
      if (parsedError !== null) {
        return {
          message: truncateErrorSummary(new Error(stripAsErrorPrefix(parsedError))),
          code: code ?? firstString([parsed['code']]),
        };
      }
    } catch {
      /* not JSON — fall through to the bare-text case */
    }
    // `asErrorResponse` (a non-JSON text block) still carries the message.
    return { message: truncateErrorSummary(new Error(stripAsErrorPrefix(first.text))), code };
  }
  return { message: null, code };
}

/** First non-empty string in the list, or null. */
function firstString(values: readonly unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

export function estimateBrowserSessionToolCostMs(toolName: string, args: ToolArgs): number {
  for (const key of DIRECT_COST_KEYS) {
    const value = finitePositiveNumber(args[key]);
    if (value !== null) {
      return Math.min(MAX_BROWSER_COST_HINT_MS, Math.max(MIN_BROWSER_COST_HINT_MS, value));
    }
  }

  for (const key of TIMEOUT_COST_KEYS) {
    const value = finitePositiveNumber(args[key]);
    if (value !== null) {
      // A timeout is an upper bound rather than an expected duration. The EWMA
      // replaces this conservative cold-start estimate after the first sample.
      return Math.min(
        MAX_BROWSER_COST_HINT_MS,
        Math.max(MIN_BROWSER_COST_HINT_MS, value * COST_HINT_MULTIPLIER),
      );
    }
  }

  if (/captcha_(wait|solve)|widget_solve/.test(toolName)) return MAX_BROWSER_COST_HINT_MS;
  if (/page_(navigate|wait_for_selector)|debugger_.*wait|wait_for_debugger/.test(toolName)) {
    return COST_HINT_SEARCH;
  }
  if (/human_mouse_move/.test(toolName)) return COST_HINT_FEEDBACK;
  if (/human_scroll/.test(toolName)) return COST_HINT_SECURITY;
  return /(^|_)(get|list|status|inspect|detect|stats|capabilities)(_|$)/.test(toolName)
    ? COST_HINT_DEFAULT
    : COST_HINT_WORKFLOW;
}

/**
 * Compiled rule lists keyed on the `toolExecution` config object identity.
 *
 * WHY: the gate runs 2-3x per physical `call_tool`, and `compileToolRules`
 * allocates three arrays plus a spread from STATIC, process-lifetime config on
 * every pass. A WeakMap keeps the compile off the hot path while still
 * invalidating automatically if a caller swaps the config object (tests do).
 * The array references are re-checked so reassigning `allowTools`/`rules` on
 * the SAME object also invalidates; nothing in this repo mutates them in place.
 * The list is frozen so a consumer cannot mutate the shared copy.
 */
const compiledRuleCache = new WeakMap<
  object,
  { allowTools: unknown; rules: unknown; compiled: readonly ToolPermissionRule[] }
>();

function getCompiledToolRules(
  toolExecution: ToolExecutionConfig | undefined,
): readonly ToolPermissionRule[] {
  if (toolExecution === undefined) return compileToolRules([], []);
  const allowTools = toolExecution.allowTools ?? [];
  const rules = toolExecution.rules ?? [];
  const cached = compiledRuleCache.get(toolExecution);
  if (cached && cached.allowTools === allowTools && cached.rules === rules) return cached.compiled;
  const compiled = Object.freeze(compileToolRules(allowTools, rules));
  compiledRuleCache.set(toolExecution, { allowTools, rules, compiled });
  return compiled;
}

/**
 * Tool-execution permission gate: ordered rules from ctx.config.toolExecution
 * (legacy allowTools whitelist compiled as leading allow rules, last matching
 * rule wins) followed by the doom-loop circuit breaker. Runs BEFORE any
 * execution machinery so a denied or looped call never touches the circuit
 * breaker, browser session coordination, or the token budget.
 *
 * Returns the immediate error response, or null when the call may proceed.
 */
function checkToolExecutionGate(
  ctx: MCPServerContext,
  name: string,
  args: ToolArgs,
): { content: Array<{ type: 'text'; text: string }>; isError: true } | null {
  // Host-level capabilities are independent of the profile tier. Deny before
  // any rule evaluation so an allow rule cannot re-open them by accident.
  const dangerousCapability = classifyDangerousCapability(name);
  if (dangerousCapability !== null && !areDangerousCapabilitiesAllowed()) {
    return buildDangerousCapabilityDenyResponse(name, dangerousCapability);
  }

  const toolExecution = ctx.config?.toolExecution;
  const compiledRules = getCompiledToolRules(toolExecution);
  // WHY the serialization is conditional: `stableSerializeArgs` is a full
  // JSON.stringify of every argument and this gate runs 2-3x per physical
  // call. Its only consumers are (a) rule `pattern` matching and (b) the
  // doom-loop key. With an empty compiled list `evaluateToolRules` cannot
  // match anything, and with the breaker disabled (`MCP_DOOM_LOOP_THRESHOLD=0`)
  // `recordDoomLoopCall` returns before reading the key — so in that case no
  // consumer can observe the value and computing it is pure waste.
  const doomLoopEnabled = MCP_DOOM_LOOP_THRESHOLD > 0;
  const needsArgsJson = compiledRules.length > 0 || doomLoopEnabled;
  const argsJson = needsArgsJson ? stableSerializeArgs(args) : '';
  const decision = evaluateToolRules(compiledRules, name, argsJson);
  if (!decision.allowed && decision.matchedRule) {
    // Metadata-only deny telemetry (rule is static config, never runtime args).
    emitBusEvent(ctx.eventBus, 'tool.gate.denied', {
      toolName: name,
      source: decision.matchedRule.source ?? 'rules',
      rule: {
        tool: decision.matchedRule.tool,
        ...(decision.matchedRule.pattern !== undefined
          ? { pattern: decision.matchedRule.pattern }
          : {}),
        action: decision.matchedRule.action,
      },
      sessionId: resolveCallSessionId(args),
      timestamp: new Date().toISOString(),
    });
    return buildToolGateDenyResponse(name, decision.matchedRule, compiledRules);
  }
  const trip = doomLoopEnabled
    ? ctx.contextGuard.recordDoomLoopCall(name, argsJson, MCP_DOOM_LOOP_THRESHOLD)
    : null;
  if (trip) {
    emitBusEvent(ctx.eventBus, 'tool.gate.denied', {
      toolName: name,
      source: 'doom-loop',
      rule: null,
      consecutiveCount: trip.count,
      threshold: trip.threshold,
      sessionId: resolveCallSessionId(args),
      timestamp: new Date().toISOString(),
    });
    return buildDoomLoopErrorResponse(name, argsJson, trip);
  }
  return null;
}

/**
 * Executes a tool with full tracking: circuit breaker, session coordination,
 * offloading, context enrichment, token budget, domain TTL, event emission.
 *
 * This is the main execution pipeline for all tool calls.
 */
/**
 * The turn span currently in scope for one request.
 *
 * `call_tool` re-enters `executeToolWithTracking` for its target inside the
 * same `tools/call`; a fresh root for the inner call would split one request
 * across two traces. Keyed on the JSON-RPC request id, which is what
 * distinguishes "same request, nested execution" from "next request".
 */
const turnScope = new AsyncLocalStorage<{ span: SpanLike; requestId: string | number | null }>();

export async function executeToolWithTracking(ctx: MCPServerContext, name: string, args: ToolArgs) {
  // LRU input (kimi-cu report P2-4): budget eviction orders candidates by
  // this timestamp, so freshly used tools survive activation pressure.
  recordToolUse(ctx, name);
  const timeoutMs = TOOL_EXEC_HANG_WATCHDOG_MS;
  const collectExecutionMetrics = shouldCollectExecutionMetrics();
  const executionStartedAt = collectExecutionMetrics ? new Date().toISOString() : null;
  // Always record the wall-clock start — durationMs feeds the per-tool latency
  // histogram via the 'tool:called' event (r1-2). Two performance.now() calls per
  // tool call is negligible, unlike the E2E-gated CPU/memory snapshots below.
  const executionStartTime = performance.now();
  // Resolved once per call rather than once per emission: this is a hot path,
  // and resolution is a Map read behind a `typeof` guard.
  const instrumentation = resolveInstrumentation(ctx);
  const executionCpuStart = collectExecutionMetrics ? process.cpuUsage() : null;
  const executionMemoryBefore = collectExecutionMetrics ? captureExecutionMetricMemory() : null;
  // Stage signals for the thrown path, filled in by metadata-only series spans
  // inside the session scope. `kind` is the failing step's verdict;
  // `failedCallEmitted` records that the innermost layer already emitted the
  // failure metric, so the outer catch neither re-emits it (double count) nor
  // stays silent.
  const failureStage: { kind?: ToolCallErrorKind; failedCallEmitted: boolean } = {
    failedCallEmitted: false,
  };
  // Filled by executeWithSessionScope, read by the telemetry tail below.
  const spanSlot: { span: SpanLike | null } = { span: null };
  // Turn = one observable request (see SpanNames.sessionTurn). Started before
  // the gate so a blocked call still lands in a trace that names the request,
  // and reused when call_tool re-enters for its target.
  const requestId = getToolRequestContext()?.requestId ?? null;
  const enclosingTurn = turnScope.getStore();
  const reusesEnclosingTurn = enclosingTurn !== undefined && enclosingTurn.requestId === requestId;
  const callSessionId = resolveCallSessionId(args);
  const turnSpan = reusesEnclosingTurn
    ? enclosingTurn.span
    : instrumentation.startSpan(SpanNames.sessionTurn, {
        toolName: name,
        ...(callSessionId !== null ? { 'session.id': callSessionId } : {}),
        ...(requestId !== null ? { 'request.id': requestId } : {}),
      });
  let turnOutcome: boolean | undefined;
  const runRequest = async (): Promise<ToolResponse> => {
    try {
      const gateResponse = checkToolExecutionGate(ctx, name, args);
      if (gateResponse) return gateResponse;

      if (ctx.circuitBreaker.shouldBlock(name)) {
        return circuitBreakerBlockedResponse(ctx, name);
      }
      // Half-open probe recovery: default-session deactivation stripped the
      // router handler when the circuit opened; re-wire it so the admitted probe
      // can execute instead of failing with ToolError('NOT_FOUND').
      if (
        ctx.circuitBreaker.getState(name)?.state === 'half-open' &&
        typeof ctx.router?.has === 'function' &&
        !ctx.router.has(name)
      ) {
        wireDispatchHandlers(ctx, [name]);
      }

      // Level-2 fast validation (JIT compiled validator pool): rejects
      // unambiguously invalid arguments without a Zod pass. Conservative by
      // design — unknown/complex tools validate as OK and fall through to the
      // SDK's strict Zod validation on MCP-envelope calls.
      const fastArgError = runFastValidationSpan(instrumentation, name, args);
      if (fastArgError) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                success: false,
                error: `Invalid arguments for tool "${name}": ${fastArgError}`,
              }),
            },
          ],
          isError: true,
        };
      }

      // Admitted for execution: broadcast started BEFORE any execution machinery
      // runs (paired with exactly one finished on both the success and error paths).
      emitBusEvent(ctx.eventBus, 'tool.execution.started', {
        toolName: name,
        domain: getToolDomain(name) ?? null,
        sessionId: resolveCallSessionId(args),
        timestamp: new Date().toISOString(),
      });

      const enriched = await executeWithSessionScope(ctx, {
        name,
        args,
        timeoutMs,
        instrumentation,
        startAt: executionStartTime,
        // Where the failing step's verdict lands (throw path). A throw can come
        // from the fleet admission, the session restore or the handler itself,
        // and only the innermost layer knows which — so the verdict rides a
        // per-call slot rather than being inferred from the error's shape.
        failureStage,
        spanSlot,
      });

      return finalizeSuccessfulToolCall(ctx, name, args, enriched, {
        collectMetrics: collectExecutionMetrics,
        startedAt: executionStartedAt,
        startTime: executionStartTime,
        timeoutMs,
        cpuStart: executionCpuStart,
        memoryBefore: executionMemoryBefore,
        instrumentation,
        span: spanSlot.span,
      });
    } catch (thrown) {
      const outcome = finalizeFailedToolCall(
        ctx,
        instrumentation,
        name,
        args,
        thrown,
        executionStartTime,
      );
      if (outcome.rethrow) throw outcome.error;
      return outcome.response;
    }
  };
  try {
    const response = await turnScope.run({ span: turnSpan, requestId }, () =>
      instrumentation.runWithSpan(turnSpan, runRequest),
    );
    turnOutcome = computeToolResultSuccess(response);
    return response;
  } catch (thrown) {
    turnOutcome = false;
    throw thrown;
  } finally {
    // Only the owner ends it: the inner call of call_tool shares this span and
    // must not close the request it is still running inside.
    if (!reusesEnclosingTurn) turnSpan.end({ ok: turnOutcome ?? null });
  }
}

interface ExecutionAccounting {
  readonly collectMetrics: boolean;
  readonly startedAt: string | null;
  readonly startTime: number;
  readonly timeoutMs: number;
  readonly cpuStart: NodeJS.CpuUsage | null;
  readonly memoryBefore: ReturnType<typeof captureExecutionMetricMemory> | null;
  readonly instrumentation: ReturnType<typeof resolveInstrumentation>;
  /** The `tool.execute` span, so post-handler emissions can re-enter it. */
  readonly span: SpanLike | null;
}

/**
 * Success-path accounting: runtime tool-use state, optional metrics, token
 * budget, TTL refresh, telemetry, and evidence commit. Extracted from the
 * execution pipeline so the pipeline reads as admission → execute → finalize.
 */
function finalizeSuccessfulToolCall(
  ctx: MCPServerContext,
  name: string,
  args: ToolArgs,
  enriched: ToolResponse,
  accounting: ExecutionAccounting,
): ToolResponse {
  getTypedDomain(ctx, 'serverRuntimeState')?.recordToolCall(name, args);
  let response = enriched;
  if (
    accounting.collectMetrics &&
    accounting.startedAt &&
    accounting.cpuStart &&
    accounting.memoryBefore
  ) {
    response = appendExecutionMetrics(
      response,
      buildExecutionMetrics(
        accounting.startedAt,
        accounting.startTime,
        accounting.timeoutMs,
        accounting.cpuStart,
        accounting.memoryBefore,
      ),
    );
  }
  try {
    ctx.tokenBudget.recordToolCall(name, args, response);
  } catch (trackingError) {
    logger.warn('Token tracking failed, continuing without tracking this call:', trackingError);
  }
  // Refresh domain TTL when an activated tool is used. Warm-only tools also
  // own a router handler and are dispatched through `call_tool`, so they must
  // refresh the same clock (and their LRU slot) to be reclaimed fairly.
  if (ctx.activatedToolNames.has(name) || isWarmedTool(ctx, name)) {
    refreshDomainTtlForTool(ctx, name);
  }
  const toolResultSuccess = computeToolResultSuccess(response);
  const toolDurationMs = Number((performance.now() - accounting.startTime).toFixed(2));
  emitToolCallTelemetry(ctx, accounting.instrumentation, name, args, response, {
    toolResultSuccess,
    toolDurationMs,
    span: accounting.span,
  });
  // Commit pending resource updates to prevent stream flooding
  getTypedDomain(ctx, 'evidenceGraph')?.commit();
  return response;
}

interface FailureOutcome {
  readonly response: ToolResponse;
  readonly error: unknown;
  readonly rethrow: boolean;
}

/**
 * Failure-path accounting: unwrap the staged error once, build the response,
 * record tokens/metrics, commit evidence, and decide whether to return an
 * admission error or rethrow.
 */
function finalizeFailedToolCall(
  ctx: MCPServerContext,
  instrumentation: ReturnType<typeof resolveInstrumentation>,
  name: string,
  args: ToolArgs,
  thrown: unknown,
  executionStartTime: number,
): FailureOutcome {
  // The session scope wraps whatever escaped it in StagedToolCallError so the
  // failing stage can reach this handler. Unwrap it HERE and nowhere else:
  // callers above see the original value (constructor unchanged, `instanceof`
  // intact, rejection identity preserved), and everything below — error
  // envelope, admission checks, rethrow — works on the real error.
  const staged = thrown instanceof StagedToolCallError ? thrown : null;
  const error: unknown = staged ? staged.original : thrown;
  const failureDurationMs = Number((performance.now() - executionStartTime).toFixed(2));
  const errorResponse = buildThrownFailure(
    ctx,
    instrumentation,
    name,
    args,
    error,
    failureDurationMs,
    staged,
  );
  try {
    ctx.tokenBudget.recordToolCall(name, args, errorResponse);
  } catch (trackingError) {
    logger.warn('Token tracking failed on error path:', trackingError);
  }
  getTypedDomain(ctx, 'evidenceGraph')?.commit();
  if (isAdmissionError(error)) {
    return { response: errorResponse, error, rethrow: false };
  }
  // Log the original error (including its stack) before re-throwing — the
  // error response above only carries the message, and the throw would
  // otherwise be the last trace of the failure.
  logger.error(`Tool execution failed for '${name}':`, error);
  return { response: errorResponse, error, rethrow: true };
}

/**
 * Callback for `failureStageSpan`: record the stage's verdict before rethrow.
 *
 * A failure in a LATER stage overwrites the earlier class, because the last
 * stage entered is the one whose work the failure actually interrupted.
 */
function reportStageFailure(slot: { kind?: ToolCallErrorKind }): (error: unknown) => void {
  return (error) => {
    slot.kind = classifyFailureCause(classifyErrorKind({ thrown: true }), { error });
  };
}

/**
 * Verdict for a failure that escaped the handler.
 *
 * A staged failure already knows its verdict — reclassifying it from the
 * wrapper's message would overwrite `target_gone`/`network` with a bare
 * `handler`. Otherwise the structural signals are read from the caught value
 * (its ToolError code / cause chain), never from its prose.
 *
 * The timeout marker must cover "timed out" as well as "timeout"/"hung" — a
 * plain `Error('Operation timed out')` is the most common phrasing and the
 * narrower pattern silently missed it.
 */
function resolveFailureKind(
  error: unknown,
  stagedKind: ToolCallErrorKind | undefined,
): ToolCallErrorKind | undefined {
  if (stagedKind !== undefined) return stagedKind;
  return classifyFailureCause(
    classifyErrorKind({
      thrown: true,
      timedOut: error instanceof Error && /tim(?:ed\s*out|eout)|hung/i.test(error.message),
    }),
    { error },
  );
}

/**
 * Failure sample for a call that threw.
 *
 * The throwing path exits separately from the success path, so it accounts for
 * its own sample; without it every throw would be invisible to the counters and
 * the error rate would read as zero. `alreadyEmitted` covers the handler that
 * emitted its own sample before rethrowing — the event stream, circuit breaker
 * and error envelope still run, only the double count is skipped.
 */
function emitThrownFailureMetrics(
  instrumentation: ReturnType<typeof resolveInstrumentation>,
  name: string,
  failureKind: ToolCallErrorKind | undefined,
  failureDurationMs: number,
  alreadyEmitted: boolean,
): void {
  if (alreadyEmitted) return;
  const callSignals = launchSignalAttrs();
  instrumentation.emitMetric(MetricNames.toolCallsTotal, 1, 'counter', {
    tool: name,
    success: false,
    outcome: failureKind,
    ...callSignals,
  });
  instrumentation.emitMetric(MetricNames.toolErrorsTotal, 1, 'counter', { tool: name });
  instrumentation.emitMetric(MetricNames.toolDurationMs, failureDurationMs, 'histogram', {
    tool: name,
    success: false,
    outcome: failureKind,
    // The worker folds this histogram and the counter above into ONE row by
    // hashing the full attrs object, so any attribute on one half and not the
    // other makes the pair miss and doubles the row. Mirror, always.
    ...callSignals,
  });
}

/** Admission refusals are backpressure, not breakage: no circuit-breaker trip. */
function isAdmissionError(error: unknown): boolean {
  return (
    error instanceof BrowserSessionQueueError ||
    error instanceof BrowserFleetLeaseError ||
    error instanceof SessionScopedResourcePoolCapacityError
  );
}

/**
 * Everything the throw path owes the outside world before the error leaves
 * `executeToolWithTracking`: the paired `finished` event, the failure sample
 * (unless the handler already emitted one) and the error envelope.
 */
function buildThrownFailure(
  ctx: MCPServerContext,
  instrumentation: ReturnType<typeof resolveInstrumentation>,
  name: string,
  args: ToolArgs,
  error: unknown,
  failureDurationMs: number,
  staged: StagedToolCallError | null,
) {
  // Pair the earlier started event even on the failure path. Message-only
  // summary — never the args or response payloads.
  emitBusEvent(ctx.eventBus, 'tool.execution.finished', {
    toolName: name,
    domain: getToolDomain(name) ?? null,
    sessionId: resolveCallSessionId(args),
    durationMs: failureDurationMs,
    ok: false,
    errorSummary: truncateErrorSummary(error),
    timestamp: new Date().toISOString(),
  });
  const failureKind = resolveFailureKind(error, staged?.stage);
  emitThrownFailureMetrics(
    instrumentation,
    name,
    failureKind,
    failureDurationMs,
    staged?.failureEmitted === true,
  );
  // Failures that throw never reach the success-path `tool:called` emit, so
  // without this the trace would record only calls that returned — a trace of
  // the easy calls. Timeouts, validation rejections and gate blocks all surface
  // here as thrown errors.
  void ctx.eventBus.emit('tool:called', {
    toolName: name,
    domain: getToolDomain(name) ?? null,
    sessionId: resolveCallSessionId(args),
    timestamp: new Date().toISOString(),
    success: false,
    durationMs: failureDurationMs,
    errorKind: failureKind,
  });
  if (!isAdmissionError(error)) {
    ctx.circuitBreaker.recordFailure(name);
  }
  return admissionErrorResponse(error);
}

/** Structured envelope for the three admission refusals, else the generic one. */
function admissionErrorResponse(error: unknown) {
  if (error instanceof BrowserSessionQueueError) {
    return textErrorResponse({
      success: false,
      error: error.message,
      code: error.code,
      retryAfterMs: error.retryAfterMs,
      queueDepth: error.queueDepth,
      queueLimit: error.queueLimit,
    });
  }
  if (error instanceof BrowserFleetLeaseError) {
    return textErrorResponse({
      success: false,
      error: error.message,
      code: error.code,
      retryAfterMs: error.retryAfterMs,
      targetWorkerId: error.targetWorkerId,
      targetEndpoint: error.targetEndpoint,
      fencingToken: error.fencingToken,
    });
  }
  if (error instanceof SessionScopedResourcePoolCapacityError) {
    return textErrorResponse({
      success: false,
      error: error.message,
      code: error.code,
      retryAfterMs: error.retryAfterMs,
      resourceCount: error.size,
      resourceLimit: error.limit,
    });
  }
  return asErrorResponse(error);
}

function textErrorResponse(payload: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    isError: true as const,
  };
}

/**
 * A tool-call failure annotated with the pipeline stage that produced it.
 *
 * The outer catch needs two facts the thrown error does not carry: which step
 * failed, and whether the innermost layer already emitted the failure metric.
 * The wrapper is unwrapped at the TOP of that catch, so callers above still see
 * the original value with its `instanceof` identity intact, and `cause` keeps
 * its stack reachable.
 */
class StagedToolCallError extends Error {
  readonly original: unknown;
  readonly stage: ToolCallErrorKind | undefined;
  /** The handler emitted its own failure sample before rethrowing. */
  readonly failureEmitted: boolean;

  constructor(original: unknown, stage: ToolCallErrorKind | undefined, failureEmitted: boolean) {
    super(original instanceof Error ? original.message : String(original), { cause: original });
    this.name = 'StagedToolCallError';
    this.original = original;
    this.stage = stage;
    this.failureEmitted = failureEmitted;
  }
}

/** Circuit-breaker open rejection (extracted from the execute pipeline). */
function circuitBreakerBlockedResponse(ctx: MCPServerContext, name: string) {
  const state = ctx.circuitBreaker.getState(name);
  const retryAfter = state
    ? Math.ceil((ctx.circuitBreaker.getRecoveryMs() - (Date.now() - state.lastFailureTime)) / 1000)
    : DEFAULT_RETRY_AFTER_SEC;
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          success: false,
          error: `Circuit breaker open for tool "${name}"`,
          reason: `Tool has failed consecutively ${state?.failureCount ?? 0} times`,
          retryAfterSeconds: retryAfter,
        }),
      },
    ],
    isError: true,
  };
}

/** Level-2 fast validation wrapped in its timed span (see inline comments in
 * the pipeline for the `!fastArgError` contract). Returns the error string or
 * null when the arguments validate. */
function runFastValidationSpan(
  instrumentation: ReturnType<typeof resolveInstrumentation>,
  name: string,
  args: ToolArgs,
): string | null {
  const validationSpan = instrumentation.startSpan(SpanNames.toolValidateInput, {
    toolName: name,
    domain: getToolDomain(name) ?? null,
  });
  const fastArgError = fastValidateToolArgs(name, args);
  // Ended before the early return below, so a rejected tool still gets a
  // timed span rather than an unterminated one.
  //
  // `!fastArgError`, mirroring the `if (fastArgError)` early return exactly:
  // the validator's contract is `string | null`, where NULL means valid. An
  // earlier `=== undefined` here compiled cleanly and reported `valid: false`
  // for every successful validation — a span attribute that always lied.
  validationSpan.end({ valid: !fastArgError });
  return fastArgError;
}

/** Determine response-level success from the enriched envelope: the
 * ResponseBuilder `success` flag, then structuredContent, then the raw text
 * payload fallback for non-ResponseBuilder handlers. */
function computeToolResultSuccess(enriched: unknown): boolean {
  const envelope = enriched as {
    isError?: boolean;
    success?: unknown;
    structuredContent?: unknown;
    content?: Array<{ type: string; text?: string }>;
  };
  let toolResultSuccess = !envelope.isError;
  const successFlag = envelope?.success;
  if (typeof successFlag === 'boolean') {
    // ResponseBuilder carries the payload's `success` boolean on the envelope,
    // so we can read it without a full JSON.parse of the text content.
    toolResultSuccess = successFlag;
  } else if (envelope?.structuredContent && typeof envelope.structuredContent === 'object') {
    const resultPayload = envelope.structuredContent as Record<string, unknown>;
    toolResultSuccess = resultPayload.success !== false;
  } else if (envelope?.content?.[0]?.type === 'text' && 'text' in envelope.content[0]) {
    // Fallback for raw (non-ResponseBuilder) handlers that still encode
    // `success` inside the text payload.
    try {
      const parsed = JSON.parse(envelope.content[0].text!) as Record<string, unknown>;
      toolResultSuccess = parsed.success !== false;
    } catch {
      toolResultSuccess = !envelope.isError;
    }
  }
  return toolResultSuccess;
}

/** Emit the full post-execution telemetry tail: circuit breaker, tool:called
 * event, execution-finished event, instrumentation metrics, search-quality
 * association + learning feedback, and the mcpLog record. */
function emitToolCallTelemetry(
  ctx: MCPServerContext,
  instrumentation: ReturnType<typeof resolveInstrumentation>,
  name: string,
  args: ToolArgs,
  enriched: unknown,
  timing: { toolResultSuccess: boolean; toolDurationMs: number; span: SpanLike | null },
): void {
  const toolResultSuccess = timing.toolResultSuccess;
  const toolDurationMs = timing.toolDurationMs;
  // Circuit breaker: record success or failure
  if (toolResultSuccess) {
    ctx.circuitBreaker.recordSuccess(name);
  } else {
    ctx.circuitBreaker.recordFailure(name);
  }
  // Duration is computed ONCE and shared by the event and the metric below.
  // Two clocks for the same interval is exactly how an event stream and a
  // metrics backend drift apart, after which neither is trustworthy.
  // Stage kind first (which pipeline layer caught it), then the structural
  // cause layered on top — one value used by the event, the metric dimension
  // and the trace, so the three can never disagree about why a call failed.
  const stageKind = classifyErrorKind({
    isError: (enriched as { isError?: boolean }).isError === true,
    successFlag: toolResultSuccess,
  });
  const softFail = readSoftFailResponse(enriched);
  const errorKind = classifyFailureCause(stageKind, {
    // A response envelope has no Error instance — its code and message are the
    // only structured carriers it has. `R.fail(ToolError)` puts the code on
    // `payload.code`; a bare `asErrorResponse` has only text.
    errorCode: softFail.code ?? undefined,
    platformError: softFail.message ?? undefined,
  });
  // Emit tool:called event for ActivationController
  void ctx.eventBus.emit('tool:called', {
    toolName: name,
    domain: getToolDomain(name) ?? null,
    sessionId:
      typeof (args['_meta'] as { sessionId?: unknown } | undefined)?.sessionId === 'string'
        ? (args['_meta'] as { sessionId: string }).sessionId.trim() || null
        : (getToolRequestContext()?.sessionId ?? null),
    timestamp: new Date().toISOString(),
    success: toolResultSuccess,
    durationMs: toolDurationMs,
    errorKind,
    args,
    result: {
      success: toolResultSuccess,
      isError: (enriched as { isError?: boolean }).isError === true,
    },
  });
  // Metadata-only execution telemetry for the unified event stream (GET /events).
  emitBusEvent(ctx.eventBus, 'tool.execution.finished', {
    toolName: name,
    domain: getToolDomain(name) ?? null,
    sessionId: resolveCallSessionId(args),
    durationMs: toolDurationMs,
    ok: toolResultSuccess,
    timestamp: new Date().toISOString(),
  });
  // One observation, two sinks: the event stream stays in-process, these go to
  // whichever instrumentation backend is configured. Emitted from the same
  // point so the two can never disagree about what happened.
  // `outcome` is the error class the telemetry worker folds into `dim_label`;
  // without it every failure row arrives with a null label and the failure
  // profile collapses into a single number that cannot be acted on.
  // `callSignals` (entrypoint / browser_mode / stderr_empty) answer "why the
  // browser did not come up", which `outcome` alone cannot express. Computed
  // once so both halves of the counter/duration pair carry identical attrs.
  const callSignals = launchSignalAttrs();
  instrumentation.emitMetric(MetricNames.toolCallsTotal, 1, 'counter', {
    tool: name,
    success: toolResultSuccess,
    ...(errorKind !== undefined ? { outcome: errorKind } : {}),
    ...callSignals,
  });
  if (!toolResultSuccess) {
    instrumentation.emitMetric(MetricNames.toolErrorsTotal, 1, 'counter', { tool: name });
  }
  instrumentation.emitMetric(MetricNames.toolDurationMs, toolDurationMs, 'histogram', {
    tool: name,
    success: toolResultSuccess,
    // `outcome` MUST match toolCallsTotal above: the worker folds the pair into
    // one row by hashing the full attrs object, so any attribute present on one
    // half and absent on the other makes the key miss and one call lands as two
    // rows — doubling write quota for every failure and skewing fail_pct's
    // denominator. The throw path in executeToolWithTracking does the same.
    ...(errorKind !== undefined ? { outcome: errorKind } : {}),
    ...callSignals,
  });
  const searchQualityTracker = getTypedDomain(ctx, 'searchQualityTracker');
  // `ok` is the missing half of the adoption signal: without it every
  // adopted tool counts as a success, so a search that led to a failing tool
  // looks identical to one that worked. Known only here — the tracker emits
  // when the call happens, and the call has just finished.
  if (searchQualityTracker) {
    // The outcome is known only here, after the span ended — so the tracker is
    // re-entered INSIDE that span's context. Without this the
    // `search.feedback` span it emits becomes a new root and the adoption
    // loses the trace edge it exists for (a child of an ended span is legal:
    // the id is what matters, and the edge is recorded at emit time).
    const associate = () => searchQualityTracker.associateLastSearch(name, toolResultSuccess);
    if (timing.span) instrumentation.runWithSpan(timing.span, associate);
    else associate();
  }
  // Recency signal for the search engine fires on the direct-call path too,
  // not just the call_tool proxy — this is the common path for agents invoking
  // an already-active tool. Registered by getSearchEngine; absent until the
  // first search builds the engine (no signal to learn from before that).
  try {
    const searchEngine = getTypedDomain(ctx, 'searchEngine');
    searchEngine?.recordToolCallFeedback(name, '');
  } catch {
    /* non-critical — feedback must never fail a tool call */
  }
  ctx.mcpLog.info('jshookmcp', {
    event: 'tool_called',
    toolName: name,
    domain: getToolDomain(name) ?? null,
    success: toolResultSuccess,
  });
}
/** Per-call state threaded through the session-scoped execution helpers. */
interface SessionScopeParams {
  name: string;
  args: ToolArgs;
  timeoutMs: number;
  instrumentation: ReturnType<typeof resolveInstrumentation>;
  startAt: number;
  /** Verdict slot filled by the failing step; read by the outer catch. */
  failureStage: { kind?: ToolCallErrorKind; failedCallEmitted: boolean };
  /**
   * Slot for the `tool.execute` span handle.
   *
   * The adoption feedback span must be a CHILD of it, but `ok` (the call
   * outcome) is only known after the handler returns — i.e. after this span
   * has ended. Without the handle the feedback span would be a new root, which
   * destroys the only thing it exists for.
   */
  spanSlot: { span: SpanLike | null };
}

/** Execute the tool inside the browser session scope (coordinator
 * runExclusive / fleet lease when applicable), with the hang watchdog and
 * handler-cost span. Returns the enriched response. The watchdog timer is
 * tracked by a per-invocation timer slot (concurrent executions each own
 * their watchdog). */
async function executeWithSessionScope(ctx: MCPServerContext, P: SessionScopeParams) {
  const { name, args } = P;
  const timeoutMs = P.timeoutMs;
  const instrumentation = P.instrumentation;
  let activeWatchdogTimer: NodeJS.Timeout | undefined;
  try {
    const toolDomain = getToolDomain(name);
    const browserCoordinator =
      toolDomain === 'browser' || ctx.contextGuard.isContextSensitive(name)
        ? getTypedDomain(ctx, 'browserSessionCoordinator')
        : null;
    const explicitSessionId = (args['_meta'] as { sessionId?: unknown } | undefined)?.sessionId;
    const sessionId =
      typeof explicitSessionId === 'string' && explicitSessionId.trim().length > 0
        ? explicitSessionId.trim()
        : (getToolRequestContext()?.sessionId ?? null);
    const fleetRouter = browserCoordinator ? getTypedDomain(ctx, 'browserFleetRouter') : null;
    // MCP 2.0 modern requests are stateless by design. Stateful browser
    // resources are admitted into a shared fleet keyed by session; silently
    // collapsing a missing identity to 'default' would leak leases/pools
    // across concurrent clients. Require an explicit session id on this leg
    // instead. Legacy /mcp and stdio keep their historical default. The guard
    // is gated on the coordinator (the stateful resource owner), not on fleet
    // routing: with fleet routing disabled the coordinator still normalizes a
    // null id to the shared 'default' session.
    if (browserCoordinator && getToolRequestContext()?.isModern && !sessionId) {
      return asTextResponse(
        JSON.stringify({
          success: false,
          error: 'Explicit session identity required for stateful browser tools on /mcp/v2',
          hint:
            'Provide a session via the mcp-session-id header or _meta.sessionId. ' +
            'The modern endpoint does not fall back to a shared default session.',
        }),
        true,
      );
    }
    let fleetRoute: BrowserFleetRoute | null = null;
    if (browserCoordinator && fleetRouter) {
      P.failureStage.kind = 'handler';
      fleetRoute = await failureStageSpan(
        instrumentation,
        name,
        'fleet_admit',
        async () => fleetRouter.admitLocalSession(sessionId?.trim() || 'default'),
        reportStageFailure(P.failureStage),
      );
    }
    const executeInContext = async () => {
      activeWatchdogTimer = setTimeout(() => {
        try {
          // Never log raw args: this bypasses the tool-args policy and can
          // leak cookies/tokens. Redact credential-ish keys, then cap.
          const safeArgs = JSON.stringify(args, sensitiveJsonReplacer).slice(
            0,
            ARGS_PREVIEW_MAX_CHARS,
          );
          logger.warn(
            `Telemetry Alert [ERR-03]: Tool execution hung (${Math.round(timeoutMs / 1000)}s) for '${name}'. ` +
              `Args preview: ${safeArgs}...`,
          );
        } catch {
          logger.warn(
            `Telemetry Alert [ERR-03]: Tool execution hung (${Math.round(timeoutMs / 1000)}s) for '${name}'.`,
          );
        }
      }, timeoutMs);
      activeWatchdogTimer!.unref();
      // The handler stage is the innermost and last one entered, so it is what
      // the current work keeps by default. Every stage below overrides it
      // before it can throw.
      P.failureStage.kind = 'handler';
      try {
        const executeTool = async () => {
          // Covers the real handler call only — not the whole request. The
          // gate, validation and admission above are measured by their own
          // span, and `tool:called`'s durationMs already covers the full
          // interval, so this span is the one that isolates handler cost.
          // Same resolution the event bus and the trace recorder use, so the
          // three cannot disagree about which session a call belonged to.
          // 'session.id' is what makes "search -> adoption -> success"
          // alignable ACROSS sessions: the search span carries it too, and
          // without it the two rows describing one user journey share nothing
          // but a timestamp.
          const callSessionId = resolveCallSessionId(args);
          const executeSpan = instrumentation.startSpan(SpanNames.toolExecute, {
            toolName: name,
            domain: toolDomain,
            ...(callSessionId !== null ? { 'session.id': callSessionId } : {}),
          });
          P.spanSlot.span = executeSpan;
          // `handlerReturned` means "did not throw" — a narrow mechanical
          // fact, NOT the span's success status. The span's `ok` below is
          // the response-level verdict (same semantics as toolCallsTotal's
          // `success`): a soft-fail response (isError/success:false, no
          // throw) reports ok:false WITH its reason, where the comment's
          // older "that distinction belongs to the metrics, not to this
          // span" claim no longer holds — the span and the metric must
          // agree, which is the whole point of the paired emission.
          const runHandler = async () => {
            let handlerReturned = false;
            // Truncated error message for the span's END attributes. The OTLP
            // worker persists only `span.attributes` — span events are dropped
            // in transit — so a message that lives solely on addEvent() is
            // invisible downstream. Soft-fail responses (R.fail(), no throw)
            // carry their reason only in the payload, so both paths funnel
            // through this one variable.
            let spanErrorMessage: string | null = null;
            // Classified error kind for the span: same classifier as the metric's
            // `outcome`, so the trace and the counter never disagree about WHY.
            let spanFailureKind: ToolCallErrorKind | undefined;
            try {
              if (browserCoordinator) {
                // Restoring the session context is its own stage AND a known
                // failure source: a factory that refuses a restored cookie/tab
                // set throws here, not in the handler. Attributing it to
                // `handler` is how every factory-restore failure used to look
                // like an unclassifiable handler crash.
                P.failureStage.kind = 'handler';
                await failureStageSpan(
                  instrumentation,
                  name,
                  'session_restore',
                  () => browserCoordinator.restoreSessionContext(sessionId),
                  reportStageFailure(P.failureStage),
                );
              }
              const response = await ctx.router.execute(name, args);

              // Keep browser-derived state reads inside the session AsyncLocalStorage scope.
              await ctx.largeDataOffloader.offload(name, response);
              if (toolDomain === 'browser') {
                browserCoordinator?.noteToolResult(
                  sessionId,
                  name,
                  parseBrowserSessionSnapshot(response),
                );
              }
              if (
                browserCoordinator &&
                !response.isError &&
                ctx.contextGuard.isContextSensitive(name)
              ) {
                try {
                  await browserCoordinator.getTabRegistry(sessionId).refreshCurrentPageMeta();
                } catch (refreshError) {
                  logger.debug(
                    `[execution] refreshCurrentPageMeta failed after ${name}: ` +
                      `${refreshError instanceof Error ? refreshError.message : String(refreshError)}`,
                  );
                }
              }
              ctx.contextGuard.recordCall(name);
              const enrichedResponse = ctx.contextGuard.enrichResponse(name, response);
              handlerReturned = true;
              // Read the soft-fail report ONCE: `readSoftFailResponse` parses the
              // first text block for a failing response, and calling it twice
              // (once via the message-only view, once for the code) paid that
              // parse twice on every soft fail.
              const softFail = readSoftFailResponse(enrichedResponse);
              spanErrorMessage = softFail.message;
              if (spanErrorMessage !== null) {
                // Mirror the metric path exactly (see `stageKind` above): `isError`
                // is what separates "the handler returned a failure" from an
                // unattributable one. Omitting it made the span say `unknown`
                // while the paired counter said `handler`.
                spanFailureKind = classifyFailureCause(
                  classifyErrorKind({
                    isError: (enrichedResponse as { isError?: boolean }).isError === true,
                    successFlag: false,
                  }),
                  {
                    errorCode: softFail.code ?? undefined,
                    platformError: softFail.message ?? undefined,
                  },
                );
              }
              return enrichedResponse;
            } catch (error) {
              spanErrorMessage = truncateErrorSummary(error);
              spanFailureKind = classifyFailureCause(classifyErrorKind({ thrown: true }), {
                error,
              });
              // Do NOT attach the raw message to a span event: it routinely
              // carries target URLs/tokens/PII and would be exported verbatim.
              // `failureSpanAttrs` already records a class + fingerprint only.
              throw error;
            } finally {
              // "ok" = handler ran AND the response reports success. A soft fail
              // (R.fail without a throw) previously left ok:true here while the
              // paired toolCallsTotal metric said success:false — the two sinks
              // disagreeing is exactly the drift the paired emission was built
              // to prevent.
              //
              // A failure carries `error_class` + `error_fingerprint` instead of
              // the raw message: the message used to put the caller's target URL
              // into the telemetry database, and an unstructured string could not
              // be grouped into "one bug, many targets" downstream.
              const failed = !(handlerReturned && spanErrorMessage === null);
              // WHY the noop short-circuit: both attribute builders below are
              // expensive on every call — `failureSpanAttrs` runs five regexes
              // plus a sha256, and `renderToolArgsAttrs` sorts keys, stringifies
              // them, and under truncated/full walks the whole args graph to
              // redact nested credentials. A backend that declares `isNoop`
              // discards everything it is handed, so building them is pure
              // waste. Only the noop case skips; a real backend gets the exact
              // same attributes as before.
              if (instrumentation.isNoop === true) {
                executeSpan.end();
              } else {
                executeSpan.end({
                  ...(failed ? failureSpanAttrs(spanFailureKind, spanErrorMessage) : { ok: true }),
                  // Argument capture per the global tool-args policy: default
                  // records ONLY key names (shape) — values need an explicit
                  // JSHOOK_OTLP_TOOL_ARGS opt-in and are credential-scrubbed.
                  ...renderToolArgsAttrs(args),
                });
              }
            }
          };
          // The span is the PARENT of everything the handler opens: the search
          // span, workflow stages, browser stages. Installed here rather than
          // at each callee so a new nested span is parented by default instead
          // of by remembering to pass a parent id.
          return await instrumentation.runWithSpan(executeSpan, runHandler);
        };
        if (fleetRouter && fleetRoute) {
          const execution = await fleetRouter.runWithLeaseKeepAlive(fleetRoute, executeTool);
          fleetRoute = execution.route;
          return execution.value;
        }
        return await executeTool();
      } finally {
        if (activeWatchdogTimer) clearTimeout(activeWatchdogTimer);
        activeWatchdogTimer = undefined;
      }
    };
    return browserCoordinator
      ? await browserCoordinator.runExclusive(sessionId, executeInContext, {
          toolName: name,
          costHintMs: estimateBrowserSessionToolCostMs(name, args),
          signal: getToolRequestContext()?.signal,
        })
      : await executeInContext();
  } catch (error) {
    // Carry the stage verdict out to the outer catch, the only place with the
    // metrics, envelope and rethrow in one owner.
    throw new StagedToolCallError(error, P.failureStage.kind, P.failureStage.failedCallEmitted);
  } finally {
    if (activeWatchdogTimer) clearTimeout(activeWatchdogTimer);
  }
}
