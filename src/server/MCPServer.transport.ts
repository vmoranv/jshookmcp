import { appendFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, resolve as resolvePath } from 'node:path';
import type { Socket } from 'node:net';
import type { NodeMcpRequestHandler } from '@modelcontextprotocol/node';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import {
  BYOVD_ENABLED,
  HTTP_CAPACITY_RETRY_AFTER_MS,
  MCP_BROWSER_FLEET_LEASE_TTL_MS,
  MCP_BROWSER_FLEET_MAX_LOCAL_LEASES,
  MCP_HEALTH_VERBOSE,
  MCP_HTTP_FORCE_CLOSE_TIMEOUT_MS,
  MCP_HTTP_HEADERS_TIMEOUT_MS,
  MCP_HTTP_HOST,
  MCP_HTTP_KEEPALIVE_TIMEOUT_MS,
  MCP_HTTP_PORT,
  MCP_HTTP_REQUEST_TIMEOUT_MS,
  STDIO_SEND_TIMEOUT_MS,
} from '@src/constants';
import {
  checkAuth,
  checkOrigin,
  checkRateLimit,
  readBodyWithLimit,
  type HttpAuthRuntimeConfig,
  type HttpRateLimitRuntimeConfig,
} from '@server/http/HttpMiddleware';
import { createEventsEndpoint, type EventsEndpoint } from '@server/http/EventsEndpoint';
import { logger } from '@utils/logger';
import { ProcessRegistry } from '@utils/ProcessRegistry';
import { readEnvBoolean, readEnvString } from '@src/config/environment';
import type { EnvironmentSource } from '@src/config/environment';
import type { MCPServerContext } from '@server/MCPServer.context';
import { MultiplexedStreamableHttpTransport } from '@server/transport/MultiplexedStreamableHttpTransport';
import type { BrowserSessionCoordinator } from '@server/runtime/BrowserSessionCoordinator';
import type { BrowserFleetRouter } from '@server/runtime/BrowserFleetRouter';
import type { SessionScopedResourcePool } from '@server/runtime/SessionScopedResourcePool';
import type { ConsoleMonitor } from '@modules/monitor/ConsoleMonitor';

const httpEvents = new WeakMap<object, EventsEndpoint>();

export async function startStdioTransport(ctx: MCPServerContext): Promise<void> {
  const transport = new StdioServerTransport();

  // ── Guard: prevent transport.send() from hanging forever if stdout is broken ─────
  if (typeof transport.send === 'function') {
    const origSend = transport.send.bind(transport);
    transport.send = (message) => {
      return new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          logger.warn('transport.send() timed out — stdout broken, skipping write');
          resolve();
        }, STDIO_SEND_TIMEOUT_MS);
        origSend(message)
          .then(() => clearTimeout(timeout))
          .catch(() => clearTimeout(timeout))
          .finally(resolve);
      });
    };
  }

  // ── Delegate lifecycle to MCP SDK ──────────────────────────────────────────
  // StdioServerTransport internally handles stdin EOF and gracefully closes
  // the server. We only hook its close event to run our cleanup (no exit).
  // StdioServerTransport exposes `onclose` as a writable callback property (not an
  // EventEmitter with addEventListener), so the unicorn rule does not apply here.
  // eslint-disable-next-line unicorn/prefer-add-event-listener
  transport.onclose = () => {
    if (ctx.shutdownStarted) {
      return;
    }
    logger.info('stdio transport closed — running cleanup...');
    closeServer(ctx).catch((err) => logger.warn('cleanup after transport close failed:', err));
  };

  await ctx.server.connect(transport);

  // ── Zombie-process prevention ─────────────────────────────────────────────
  // StdioServerTransport does NOT listen to stdin 'end' (only 'data'/'error'),
  // so the SDK won't detect parent disconnect. We add it here — after connect()
  // so the handshake has a clean window. If stdin closes before this point,
  // index.ts's stdin handler (registered after server.start()) is the safeguard.
  let shuttingDown = false;
  const handleStdinEnd = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('stdin EOF — parent disconnected, shutting down...');
    closeServer(ctx)
      .catch((err) => logger.warn('stdin EOF cleanup failed:', err))
      .finally(() => process.exit(0));
  };
  process.stdin.on('end', handleStdinEnd);
  process.stdin.on('close', handleStdinEnd);

  logger.success('MCP stdio server started');
}

export async function startHttpTransport(ctx: MCPServerContext): Promise<void> {
  const serverConfig = ctx.config?.server;
  const httpConfig = serverConfig?.http;
  const port = serverConfig?.port ?? MCP_HTTP_PORT;
  const host = serverConfig?.host ?? MCP_HTTP_HOST;
  const authConfig = serverConfig
    ? {
        authToken: serverConfig.authToken,
        host: serverConfig.host,
        allowInsecure: serverConfig.allowInsecure,
      }
    : undefined;
  const rateLimitConfig = httpConfig
    ? {
        enabled: httpConfig.rateLimitEnabled,
        trustProxy: httpConfig.trustProxy,
        windowMs: httpConfig.rateLimitWindowMs,
        maxRequests: httpConfig.rateLimitMax,
      }
    : undefined;
  const getDomainInstance =
    typeof ctx.getDomainInstance === 'function' ? ctx.getDomainInstance.bind(ctx) : null;

  const transport = new MultiplexedStreamableHttpTransport({
    maxSessions: ctx.config?.mcp?.browserFleetMaxLocalLeases ?? MCP_BROWSER_FLEET_MAX_LOCAL_LEASES,
    maxInFlight: httpConfig?.maxInFlight,
    maxSseInFlight: httpConfig?.maxSseInFlight,
    capacityRetryAfterMs: HTTP_CAPACITY_RETRY_AFTER_MS,
    sessionIdleTtlMs: ctx.config?.mcp?.browserFleetLeaseTtlMs ?? MCP_BROWSER_FLEET_LEASE_TTL_MS,
    onSessionOpened: async (sessionId) => {
      const fleetRouter = getDomainInstance?.<BrowserFleetRouter>('browserFleetRouter');
      if (fleetRouter && typeof fleetRouter.claimLocalSession === 'function') {
        await fleetRouter.claimLocalSession(sessionId);
      }
    },
    onSessionClosed: (sessionId) => {
      const fleetRouter = getDomainInstance?.<BrowserFleetRouter>('browserFleetRouter');
      const releaseFleetLease =
        fleetRouter && typeof fleetRouter.releaseLocalSession === 'function'
          ? fleetRouter.releaseLocalSession(sessionId)
          : null;
      void releaseFleetLease?.catch((error: unknown) => {
        logger.warn(
          `[http] browser fleet lease cleanup failed for ${sessionId}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      });
      getDomainInstance?.<BrowserSessionCoordinator>('browserSessionCoordinator')?.dropSession(
        sessionId,
      );
      ctx.browserHandlers?.dropSessionState(sessionId);
      ctx.workflowHandlers?.dropSessionState(sessionId);
      ctx.v8InspectorHandlers?.dropSessionState(sessionId);
      ctx.graphqlHandlers?.dropSessionState(sessionId);
      ctx.collector?.dropSessionState(sessionId);
      void ctx.proxyHandlers?.dropSessionState(sessionId).catch((error: unknown) => {
        logger.warn(
          `[http] proxy lease cleanup failed for ${sessionId}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      });
      const poolKeys = [
        'sessionConsoleMonitorPool',
        'sessionScriptManagerPool',
        'sessionDebuggerManagerPool',
        'sessionRuntimeInspectorPool',
        'sessionTraceRecorderPool',
        'sessionAdvancedHandlersPool',
        'sessionStreamingHandlersPool',
        'sessionWorkflowHandlersPool',
        'sessionAiHookHandlersPool',
        'sessionHookPresetHandlersPool',
      ] as const;
      void Promise.allSettled(
        poolKeys.map(async (key) => {
          const pool = getDomainInstance?.<SessionScopedResourcePool<object>>(key);
          await pool?.dropSession(sessionId);
        }),
      ).then((results) => {
        for (let index = 0; index < results.length; index++) {
          const result = results[index];
          if (result?.status === 'rejected') {
            logger.warn(
              `[http] ${poolKeys[index]} cleanup failed for ${sessionId}: ` +
                `${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
            );
          }
        }
      });
    },
  });
  if (typeof ctx.setDomainInstance === 'function') {
    ctx.setDomainInstance('httpMultiplexTransport', transport);
  }

  await ctx.server.connect(transport);

  // Unified event stream (GET /events): SSE mirror of the server EventBus.
  // Auth is enforced per-request below with the exact chain used by POST /mcp
  // (origin check → Bearer auth → rate limit). Optional because partial test
  // contexts may not wire an event bus; the route then returns 503.
  const eventsEndpoint: EventsEndpoint | null = ctx.eventBus
    ? createEventsEndpoint(ctx.eventBus)
    : null;

  // MCP 2.0 modern leg. The factory creates a fresh SDK server for every
  // request while delegating execution to the shared runtime context. Keeping
  // this on /mcp/v2 makes the migration opt-in and leaves existing /mcp
  // sessionful clients untouched.
  const modernHandler: ModernHandlerState = {};

  ctx.httpServer = createServer((req, res) => {
    // `new URL` throws on malformed request targets (absolute-form junk, bare
    // `[` authority, etc.). This listener sits on the raw HTTP surface, so an
    // unguarded throw is an uncaught exception: one bad request kills the
    // server. Answer 400 instead.
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://localhost:${port}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad Request');
      return;
    }

    if (url.pathname === '/health' && req.method === 'GET') {
      handleHealthRoute(req, res, { ctx, authConfig });
      return;
    }

    if (url.pathname === '/mcp/v2') {
      handleModernMcpRoute(req, res, {
        ctx,
        authConfig,
        rateLimitConfig,
        maxBodyBytes: httpConfig?.maxBodyBytes,
        modernHandler,
      });
      return;
    }

    if (url.pathname === '/events') {
      handleEventsRoute(req, res, { eventsEndpoint, authConfig, rateLimitConfig });
      return;
    }

    if (url.pathname !== '/mcp') {
      writeNotFound(res);
      return;
    }

    handleLegacyMcpRoute(req, res, {
      transport,
      authConfig,
      rateLimitConfig,
      maxBodyBytes: httpConfig?.maxBodyBytes,
    });
  });

  const httpServer = ctx.httpServer;
  if (!httpServer) {
    throw new Error('HTTP server initialization failed');
  }

  // Timeout configuration to prevent slow-loris and connection exhaustion
  httpServer.requestTimeout = httpConfig?.requestTimeoutMs ?? MCP_HTTP_REQUEST_TIMEOUT_MS;
  httpServer.headersTimeout = httpConfig?.headersTimeoutMs ?? MCP_HTTP_HEADERS_TIMEOUT_MS;
  httpServer.keepAliveTimeout = httpConfig?.keepAliveTimeoutMs ?? MCP_HTTP_KEEPALIVE_TIMEOUT_MS;

  if (eventsEndpoint) httpEvents.set(httpServer, eventsEndpoint);
  httpServer.on('connection', (socket: Socket) => {
    ctx.httpSockets.add(socket);
    socket.on('close', () => ctx.httpSockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.listen(port, host, () => {
      logger.success(`MCP Streamable HTTP server listening on http://${host}:${port}/mcp`);
      resolve();
    });
    httpServer.on('error', reject);
  });
}

// ── HTTP route handlers ──

interface HttpAuthRouteDeps {
  readonly authConfig?: HttpAuthRuntimeConfig;
}

interface HttpRateLimitRouteDeps {
  readonly rateLimitConfig?: HttpRateLimitRuntimeConfig;
}

interface ModernHandlerState {
  promise?: Promise<ModernHttpHandler>;
}

interface ModernHttpHandler {
  node: NodeMcpRequestHandler;
  mcp: { close: () => Promise<void> };
}

interface HealthRouteDeps extends HttpAuthRouteDeps {
  readonly ctx: MCPServerContext;
}

interface ModernRouteDeps extends HttpAuthRouteDeps, HttpRateLimitRouteDeps {
  readonly ctx: MCPServerContext;
  readonly maxBodyBytes?: number;
  readonly modernHandler: ModernHandlerState;
}

interface EventsRouteDeps extends HttpAuthRouteDeps, HttpRateLimitRouteDeps {
  readonly eventsEndpoint: EventsEndpoint | null;
}

interface LegacyRouteDeps extends HttpAuthRouteDeps, HttpRateLimitRouteDeps {
  readonly transport: MultiplexedStreamableHttpTransport;
  readonly maxBodyBytes?: number;
}

function handleHealthRoute(
  req: Parameters<typeof checkOrigin>[0],
  res: Parameters<typeof checkOrigin>[1],
  deps: HealthRouteDeps,
): void {
  if (!checkOrigin(req, res, deps.authConfig)) return;
  const healthVerbose = deps.ctx.config?.server?.healthVerbose ?? MCP_HEALTH_VERBOSE;
  if (healthVerbose && !checkAuth(req, res, deps.authConfig)) return;
  handleHealthCheck(deps.ctx, res);
}

function handleModernMcpRoute(
  req: Parameters<typeof checkOrigin>[0],
  res: Parameters<typeof checkOrigin>[1],
  deps: ModernRouteDeps,
): void {
  if (!checkOrigin(req, res, deps.authConfig)) return;
  const authenticated = checkAuth(req, res, deps.authConfig);
  if (!authenticated) return;
  if (!checkRateLimit(req, res, authenticated, deps.rateLimitConfig)) return;

  const dispatch = (parsedBody?: unknown): void => {
    deps.modernHandler.promise ??= createModernHandler(deps.ctx);
    void deps.modernHandler.promise
      .then(({ node }) => node(req, res, parsedBody))
      .catch((error) => {
        deps.modernHandler.promise = undefined;
        logger.warn('[http/v2] failed to initialize MCP handler:', error);
      });
  };

  // Parse every POST through the bounded streaming reader. This enforces
  // maxBodyBytes for chunked requests as well as requests with a declared
  // Content-Length; the parsed JSON is passed to toNodeHandler so the
  // adapter does not need to consume the request stream a second time.
  if (req.method === 'POST') {
    const bodyPromise =
      deps.maxBodyBytes === undefined
        ? readBodyWithLimit(req, res)
        : readBodyWithLimit(req, res, deps.maxBodyBytes);
    bodyPromise.then(dispatch).catch(() => undefined);
    return;
  }

  dispatch();
}

async function createModernHandler(ctx: MCPServerContext): Promise<ModernHttpHandler> {
  const [
    { createMcpHandler },
    { toNodeHandler },
    { createModernMcpServer },
    { assertMcp2Contract },
  ] = await Promise.all([
    import('@modelcontextprotocol/server'),
    import('@modelcontextprotocol/node'),
    import('@server/MCPServer.modern'),
    import('@server/mcp2/contract'),
  ]);

  // Verify the pinned 2026-07-28 spec vocabulary still matches the installed
  // SDK before the modern leg serves its first request.
  assertMcp2Contract();
  const mcp = createMcpHandler((requestContext) => createModernMcpServer(ctx, requestContext), {
    legacy: 'reject',
    onerror: (error) => logger.warn('[http/v2] MCP handler error:', error),
  });
  ctx.setDomainInstance?.('modernHttpHandler', mcp);
  return { node: toNodeHandler(mcp), mcp };
}

function handleEventsRoute(
  req: Parameters<typeof checkOrigin>[0],
  res: Parameters<typeof checkOrigin>[1],
  deps: EventsRouteDeps,
): void {
  if (!deps.eventsEndpoint) {
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    res.end('Service Unavailable – event bus not initialized');
    return;
  }
  if (!checkOrigin(req, res, deps.authConfig)) return;
  const authenticated = checkAuth(req, res, deps.authConfig);
  if (!authenticated) return;
  if (!checkRateLimit(req, res, authenticated, deps.rateLimitConfig)) return;
  deps.eventsEndpoint.handleRequest(req, res);
}

function handleLegacyMcpRoute(
  req: Parameters<typeof checkOrigin>[0],
  res: Parameters<typeof checkOrigin>[1],
  deps: LegacyRouteDeps,
): void {
  if (!checkOrigin(req, res, deps.authConfig)) return;
  // Auth runs BEFORE rate limit so the verified result can be passed to the
  // rate limiter. This prevents attackers from spoofing Authorization headers
  // to obtain the higher (3x) rate limit without a valid token.
  const authenticated = checkAuth(req, res, deps.authConfig);
  if (!authenticated) return;
  if (!checkRateLimit(req, res, authenticated, deps.rateLimitConfig)) return;

  if (req.method === 'GET' || req.method === 'DELETE') {
    void deps.transport.handleRequest(req, res);
    return;
  }

  if (req.method === 'POST') {
    const bodyPromise =
      deps.maxBodyBytes === undefined
        ? readBodyWithLimit(req, res)
        : readBodyWithLimit(req, res, deps.maxBodyBytes);
    bodyPromise
      .then((body) => deps.transport.handleRequest(req, res, body))
      .catch(() => {
        /* already responded by middleware */
      });
    return;
  }

  res.writeHead(405, { 'Content-Type': 'text/plain' });
  res.end('Method Not Allowed');
}

function writeNotFound(res: Parameters<typeof checkOrigin>[1]): void {
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found – use POST /mcp, GET /events or GET /health');
}

// ── Health check ──

import type { ServerResponse as HttpServerResponse } from 'node:http';

function handleHealthCheck(ctx: MCPServerContext, res: HttpServerResponse): void {
  // Minimal output by default to avoid exposing internal state (domains, tool
  // counts, token budget). Verbose output is gated by checkAuth in the router
  // above; MCP_HEALTH_VERBOSE selects the payload, it does not grant access.
  const verbose = ctx.config?.server?.healthVerbose ?? MCP_HEALTH_VERBOSE;

  const body: Record<string, unknown> = {
    status: 'ok',
    uptime: process.uptime(),
  };

  if (verbose) {
    const budgetStats = ctx.tokenBudget.getStats();
    body.tier = ctx.baseTier;
    body.baseTier = ctx.baseTier;
    body.enabledDomains = [...ctx.enabledDomains];
    body.registeredTools = ctx.selectedTools.length;
    body.activatedTools = ctx.activatedToolNames.size;
    body.tokenBudget = {
      usagePercentage: budgetStats.usagePercentage,
      currentUsage: budgetStats.currentUsage,
      maxTokens: budgetStats.maxTokens,
    };
    const getDomainInstance =
      typeof ctx.getDomainInstance === 'function' ? ctx.getDomainInstance.bind(ctx) : null;
    const scheduler = getDomainInstance?.<BrowserSessionCoordinator>('browserSessionCoordinator');
    const fleet = getDomainInstance?.<BrowserFleetRouter>('browserFleetRouter');
    const httpTransport =
      getDomainInstance?.<MultiplexedStreamableHttpTransport>('httpMultiplexTransport');
    if (
      typeof scheduler?.getQueueStats === 'function' ||
      typeof fleet?.getStats === 'function' ||
      typeof httpTransport?.getStats === 'function'
    ) {
      body.browserRuntime = {
        scheduler:
          typeof scheduler?.getQueueStats === 'function' ? scheduler.getQueueStats() : null,
        fleet: typeof fleet?.getStats === 'function' ? fleet.getStats() : null,
        httpSessions:
          typeof httpTransport?.getStats === 'function' ? httpTransport.getStats() : null,
      };
    }
    // r1-1: event-loop lag (p50/p90/p99 + sample count), only present when a
    // sampler is wired (start() has run). Non-verbose responses stay minimal.
    const loopLag = ctx.loopLagSampler?.getSummary();
    if (loopLag) {
      body.loopLag = loopLag;
    }
    // r1-2: top-N slow tools by p99 (lazy ring-buffer histograms), only present
    // when a tracker is wired (start() has run). Non-verbose stays minimal.
    const toolLatency = ctx.toolLatencyTracker?.getSummary();
    if (toolLatency) {
      body.toolLatency = toolLatency;
    }
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

// ── Shutdown ──

export async function closeServer(ctx: MCPServerContext): Promise<void> {
  if (ctx.shutdownStarted) {
    return ctx.shutdownPromise ?? Promise.resolve();
  }

  ctx.shutdownStarted = true;
  ctx.shutdownPromise = (async () => {
    ctx.eventSubscriptionsStop?.();
    ctx.eventSubscriptionsStop = null;

    // Release the artifact retention sweep wired in MCPServer.start() — every
    // shutdown path funnels through closeServer, so the unref'd timer is
    // stopped here exactly once (idempotent stop; a later start re-arms it).
    ctx.artifactRetentionStop?.();
    ctx.artifactRetentionStop = null;

    // Stop the event-loop lag sampler (idempotent; a later start() re-arms it).
    ctx.loopLagStop?.();
    ctx.loopLagStop = null;
    ctx.loopLagSampler = null;

    // Stop the per-tool latency tracker (idempotent; a later start() re-arms it).
    ctx.toolLatencyStop?.();
    ctx.toolLatencyStop = null;
    ctx.toolLatencyTracker?.dispose();
    ctx.toolLatencyTracker = null;

    ctx.toolTraceStop?.();
    ctx.toolTraceStop = null;
    // Release the process-global logger listener installed by
    // initObservabilityForwarding(). Without this every embedded/test server
    // instance leaves a listener behind, duplicating log forwarding.
    ctx.logForwardStop?.();
    ctx.logForwardStop = null;
    // Start the trace flush now so it overlaps the cleanup below, but await it
    // (bounded) before closeServer resolves: the stdio shutdown path calls
    // process.exit(0) immediately afterwards, which would otherwise kill the
    // pending mkdir/appendFile writes. A failed or slow flush is logged and
    // never blocks shutdown — the trace is evidence, not a gate.
    const traceFlush = flushToolTracesOnShutdown(ctx);

    // Flush snapshots before any other cleanup
    const getInst =
      typeof ctx.getDomainInstance === 'function' ? ctx.getDomainInstance.bind(ctx) : null;

    // Flush OTLP instrumentation, MCP 2.0 HTTP handler, and dirty snapshots in
    // parallel when present. Keep the synchronous lead-in intact (no await when
    // none are present) so fake-timer httpServer force-close tests stay deterministic.
    const preClosePromise = startPreCloseTasks(getInst);
    if (preClosePromise) {
      await preClosePromise;
    }

    // Clear all domain TTL timers
    for (const [, entry] of ctx.domainTtlEntries) {
      clearTimeout(entry.timer);
    }
    ctx.domainTtlEntries.clear();

    try {
      ctx.detailedData.shutdown();
    } catch (error) {
      logger.warn('detailedData shutdown failed:', error);
    }

    const activationController = getInst
      ? getInst<{ dispose?: () => void }>('activationController')
      : ((ctx as MCPServerContext & { activationController?: { dispose?: () => void } })
          .activationController ?? undefined);
    if (activationController && typeof activationController.dispose === 'function') {
      try {
        activationController.dispose();
      } catch (error) {
        logger.warn('activationController cleanup failed:', error);
      }
    }

    if (ctx.httpServer) {
      const httpServer = ctx.httpServer;
      httpEvents.get(httpServer)?.closeAll();
      httpEvents.delete(httpServer);
      const closePromise = new Promise<void>((resolve) => httpServer.close(() => resolve()));
      const forceTimeout = setTimeout(() => {
        for (const socket of ctx.httpSockets) {
          socket.destroy();
        }
      }, ctx.config?.server?.http?.forceCloseTimeoutMs ?? MCP_HTTP_FORCE_CLOSE_TIMEOUT_MS);
      await closePromise;
      clearTimeout(forceTimeout);
      ctx.httpSockets.clear();
      ctx.httpServer = undefined;
    }

    // Drain background tasks: cancel working operations (running their cancel
    // handlers) so shutdown does not abandon in-flight work or leave orphaned
    // child processes behind. Optional-chained because closeServer must
    // tolerate partial contexts (tests, degraded mode). Deliberately placed
    // AFTER the httpServer force-close timer registration so the synchronous
    // lead-in of closeServer is unchanged (fake-timer tests rely on it).
    try {
      await ctx.taskManager?.shutdown();
    } catch (error) {
      logger.warn('taskManager shutdown failed:', error);
    }

    await closeDomainInstances(getInst, ctx);
    await unloadByovdOnShutdown();

    ctx.consoleMonitor = undefined;
    ctx.runtimeInspector = undefined;
    ctx.debuggerManager = undefined;
    ctx.scriptManager = undefined;

    if (ctx.collector) {
      try {
        await ctx.collector.close();
      } catch (error) {
        logger.warn('collector cleanup failed:', error);
      }
      ctx.collector = undefined;
    }

    // Release only the lazily-created deobfuscation / heap-parse worker pools
    // that were actually instantiated in this process. Checking ProcessRegistry
    // avoids dynamically importing 4 unloaded worker modules during shutdown.
    disposeActiveWorkerPools();

    // Await the trace flush started above (if any traces were recorded),
    // bounded so an unresponsive filesystem cannot stall shutdown.
    if (traceFlush) {
      let traceFlushTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        traceFlush,
        new Promise<void>((resolve) => {
          traceFlushTimer = setTimeout(resolve, TRACE_FLUSH_TIMEOUT_MS);
          traceFlushTimer.unref();
        }),
      ]);
      if (traceFlushTimer !== undefined) clearTimeout(traceFlushTimer);
    }

    await detachLogOnShutdown(ctx);

    try {
      await ctx.server.close();
    } catch (error) {
      logger.warn('MCP server close failed:', error);
    }
    try {
      await ProcessRegistry.terminateAll();
    } catch (error) {
      logger.warn('ProcessRegistry cleanup failed:', error);
    }

    logger.success('MCP server closed');
  })();

  return ctx.shutdownPromise;
}

/** Default trace directory, relative to the process cwd. */
const DEFAULT_TRACE_DIR = '.ccg/traces';

/** Detach flushes the serialized log queue under one shutdown deadline. */
async function detachLogOnShutdown(ctx: MCPServerContext): Promise<void> {
  try {
    await ctx.mcpLog?.detach();
  } catch (error) {
    logger.warn('MCP log flush on shutdown failed:', error);
  }
}

/** Upper bound on how long shutdown waits for the trace flush to land. */
const TRACE_FLUSH_TIMEOUT_MS = 2_000;

/**
 * Resolve where tool-call traces are flushed. Exported as a pure, injectable
 * helper so the production path is unit-testable WITHOUT inverting the
 * dependency direction (src must not import scripts). The script-side mirror
 * in `scripts/lib/trace-source.mjs` obeys the same contract.
 *
 *   - MCP_TRACE_DISABLE=1|true  -> null (no flush; used by unit tests so they
 *     never pollute a real agent's trace directory)
 *   - MCP_TRACE_DIR             -> resolved against cwd (relative) or as-is
 *   - default                  -> <cwd>/.ccg/traces (byte-identical to the
 *     pre-change `resolve(process.cwd(), '.ccg', 'traces')`)
 *
 * Normalized to forward slashes for deterministic cross-platform evidence
 * metadata. Uses the repo's standard env helpers (single source of truth for
 * trim/empty/boolean semantics).
 */
export function resolveTraceFlushDir(
  env?: EnvironmentSource,
  cwd: string = process.cwd(),
): string | null {
  // No `process.env` default here: the env helpers in @src/config/environment
  // resolve to process.env internally when `env` is omitted. Keeping raw
  // process.env access out of this file satisfies the env-boundary contract.
  if (readEnvBoolean('MCP_TRACE_DISABLE', false, { env })) return null;
  const rel = readEnvString('MCP_TRACE_DIR', DEFAULT_TRACE_DIR, { trim: true, env });
  const absolute = isAbsolute(rel) ? rel : resolvePath(cwd, rel);
  return absolute.replace(/\\/g, '/');
}

/**
 * Start independent pre-close flushes (OTLP instrumentation, MCP 2.0 HTTP
 * handler, runtime snapshot scheduler) concurrently. Returns `null` when none
 * of the optional instances are registered so callers can preserve a
 * synchronous lead-in before `httpServer.close()` timer registration.
 */
function startPreCloseTasks(
  getInst: (<T>(key: string) => T | undefined) | null,
): Promise<unknown> | null {
  if (!getInst) return null;
  const tasks: Array<Promise<void>> = [];

  const instrumentation =
    getInst<import('./observability/InstrumentationContract').InstrumentationContract>(
      'instrumentation',
    );
  if (instrumentation?.shutdown) {
    tasks.push(
      (async () => {
        try {
          await instrumentation.shutdown!();
        } catch (error) {
          logger.warn('OTLP instrumentation shutdown failed:', error);
        }
      })(),
    );
  }

  const modernHttpHandler = getInst<{ close: () => Promise<void> }>('modernHttpHandler');
  if (modernHttpHandler) {
    tasks.push(
      (async () => {
        try {
          await modernHttpHandler.close();
        } catch (error) {
          logger.warn('MCP 2.0 HTTP handler close failed:', error);
        }
      })(),
    );
  }

  const scheduler =
    getInst<import('@server/persistence/RuntimeSnapshotScheduler').RuntimeSnapshotScheduler>(
      'snapshotScheduler',
    );
  if (scheduler) {
    tasks.push(
      (async () => {
        try {
          await scheduler.flushAll();
          scheduler.dispose();
        } catch (error) {
          logger.warn('snapshot flush on shutdown failed:', error);
        }
      })(),
    );
  }

  return tasks.length > 0 ? Promise.all(tasks) : null;
}

/** Lazily-created singleton worker pools eligible for shutdown disposal. */
const SHUTDOWN_WORKER_POOLS: ReadonlyArray<{
  readonly name: string;
  readonly dispose: () => Promise<void>;
}> = [
  {
    name: 'webcrack',
    dispose: () =>
      import('@modules/deobfuscator/webcrack-worker').then((m) => m.disposeWebcrackPool()),
  },
  {
    name: 'jscrambler',
    dispose: () =>
      import('@modules/deobfuscator/jscrambler-worker').then((m) => m.disposeJscramblerPool()),
  },
  {
    name: 'decode-string-array',
    dispose: () =>
      import('@modules/deobfuscator/decode-string-array-worker').then((m) =>
        m.disposeDecodeStringArrayPool(),
      ),
  },
  {
    name: 'heap-parse',
    dispose: () =>
      import('@server/domains/v8-inspector/handlers/heap-parse-worker').then((m) =>
        m.disposeHeapParsePool(),
      ),
  },
];

/**
 * Dispose only worker pools currently tracked as instantiated in ProcessRegistry.
 * Skips dynamic imports for pools that were never created during the session.
 */
function disposeActiveWorkerPools(): void {
  if (typeof ProcessRegistry.hasNamedPool !== 'function') return;
  const active = SHUTDOWN_WORKER_POOLS.filter((pool) => ProcessRegistry.hasNamedPool(pool.name));
  if (active.length === 0) return;
  void Promise.allSettled(active.map((pool) => pool.dispose()));
}

/** P2: flush the tool-call trace before shutdown so a killed agent session
 * still leaves audit evidence behind. `.ccg/traces/` is gitignored — the
 * trace is machine-local evidence, never repository state. Flushing must
 * never block shutdown: a failed flush is logged and shutdown continues. */
function flushToolTracesOnShutdown(ctx: MCPServerContext): Promise<void> | null {
  // Snapshot the recorder synchronously: this helper awaits, and shutdown may
  // clear the field meanwhile. Re-reading it after an await can yield `null`
  // and throw a TypeError mid-flush.
  const recorder = ctx.toolTraceRecorder;
  if (!recorder) return null;
  const tracesDir = resolveTraceFlushDir();
  if (tracesDir === null) {
    // Explicitly disabled (unit tests): skip persistence, still release state.
    ctx.toolTraceRecorder = null;
    return null;
  }
  const nonEmptyTraces = recorder.snapshotAll().filter((trace) => trace.entries.length > 0);
  if (nonEmptyTraces.length === 0) {
    ctx.toolTraceRecorder = null;
    return null;
  }
  return (async () => {
    try {
      await mkdir(tracesDir, { recursive: true });
      await Promise.all(
        nonEmptyTraces.map((trace) => {
          const fileName = `${trace.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')}.jsonl`;
          return appendFile(
            resolvePath(tracesDir, fileName),
            recorder.toJSONL(trace.sessionId),
            'utf-8',
          );
        }),
      );
    } catch (error) {
      logger.warn('[ToolTraceRecorder] failed to flush traces:', error);
    }
    if (ctx.toolTraceRecorder === recorder) {
      ctx.toolTraceRecorder = null;
    }
  })();
}

async function unloadByovdOnShutdown(): Promise<void> {
  try {
    if (!BYOVD_ENABLED) return;
    // Direct import keeps callback recovery independent of domain activation.
    const { byovdManager } = await import('@native/byovd/ByovdManager');
    if (!byovdManager.isActive()) return;
    const result = await byovdManager.unloadDriver();
    if (!result.success) throw new Error(result.error ?? 'Failed to unload BYOVD driver');
  } catch (error) {
    logger.error('BYOVD cleanup failed; driver recovery may still be required:', error);
  }
}

/** Unified disposable cleanup: iterate all closable domain instances.
 * Each entry: [field name for logging, instance ref, close method name]. */
async function closeDomainInstances(
  getInst: (<T>(key: string) => T | undefined) | null,
  ctx: MCPServerContext,
): Promise<void> {
  const monitorPool = getInst?.<SessionScopedResourcePool<ConsoleMonitor>>(
    'sessionConsoleMonitorPool',
  );
  const scriptManagerPool = getInst?.<SessionScopedResourcePool<object>>(
    'sessionScriptManagerPool',
  );
  const debuggerManagerPool = getInst?.<SessionScopedResourcePool<object>>(
    'sessionDebuggerManagerPool',
  );
  const runtimeInspectorPool = getInst?.<SessionScopedResourcePool<object>>(
    'sessionRuntimeInspectorPool',
  );
  const closables: Array<[string, unknown, string]> = [
    [
      monitorPool ? 'sessionConsoleMonitorPool' : 'consoleMonitor',
      monitorPool ?? ctx.consoleMonitor,
      monitorPool ? 'close' : 'disable',
    ],
    [
      runtimeInspectorPool ? 'sessionRuntimeInspectorPool' : 'runtimeInspector',
      runtimeInspectorPool ?? ctx.runtimeInspector,
      'close',
    ],
    [
      debuggerManagerPool ? 'sessionDebuggerManagerPool' : 'debuggerManager',
      debuggerManagerPool ?? ctx.debuggerManager,
      'close',
    ],
    [
      scriptManagerPool ? 'sessionScriptManagerPool' : 'scriptManager',
      scriptManagerPool ?? ctx.scriptManager,
      'close',
    ],
    ['sessionTraceRecorderPool', getInst?.('sessionTraceRecorderPool'), 'close'],
    ['sessionAdvancedHandlersPool', getInst?.('sessionAdvancedHandlersPool'), 'close'],
    ['sessionStreamingHandlersPool', getInst?.('sessionStreamingHandlersPool'), 'close'],
    ['sessionWorkflowHandlersPool', getInst?.('sessionWorkflowHandlersPool'), 'close'],
    ['sessionAiHookHandlersPool', getInst?.('sessionAiHookHandlersPool'), 'close'],
    ['sessionHookPresetHandlersPool', getInst?.('sessionHookPresetHandlersPool'), 'close'],
    ['transformHandlers', ctx.transformHandlers, 'close'],
    ['proxyHandlers', ctx.proxyHandlers, 'close'],
    // Lazy domain — undefined when never activated (or in a partial context),
    // skipped by the guard below.
    ['nativeEmulatorHandlers', getInst?.('nativeEmulatorHandlers'), 'dispose'],
    // Stops the browser session sweep timer (idempotent). Wired here so
    // embedded/multi-instance deployments don't leak an interval on shutdown.
    ['browserSessionCoordinator', getInst?.('browserSessionCoordinator'), 'dispose'],
  ];

  for (const [name, instance, method] of closables) {
    if (!instance) continue;
    try {
      const closeFn = (instance as Record<string, unknown>)[method];
      if (typeof closeFn === 'function') {
        await (closeFn as () => Promise<void>).call(instance);
      }
    } catch (error) {
      logger.warn(`${name} cleanup failed:`, error);
    }
  }
}
