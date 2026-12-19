import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
} from '@modelcontextprotocol/server';
import type {
  Transport,
  TransportSendOptions,
  JSONRPCMessage,
  MessageExtraInfo,
  RequestId,
} from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { logger } from '@utils/logger';
import { HTTP_CAPACITY_RETRY_AFTER_MS, MCP_HTTP_JSON_RESPONSE } from '@src/constants';
import { readEnvInteger } from '@src/config/environment';

// Notifications (e.g. logging messages) are broadcast to every HTTP session.
// Skip sessions idle past this threshold to bound the O(log × sessions)
// amplification under load instead of fanning out to the full session table.
const DEFAULT_BROADCAST_IDLE_TTL_MS = 5 * 60 * 1000;

/**
 * Per-session in-flight request cap. `inFlight` previously only counted — never
 * bounded — so a single session could pile up unbounded concurrent requests and
 * exhaust the process (a1-06). Overridable via MCP_HTTP_MAX_INFLIGHT.
 */
const DEFAULT_MAX_INFLIGHT = 64;

/**
 * Per-session cap on concurrent SSE GET streams (the server→client event
 * channel). A client holds one GET open while awaiting notifications, so these
 * are long-lived. Counting them against `maxInFlight` would let 64 idle GETs
 * self-DoS a session (every subsequent POST gets 503), so they are bounded
 * separately at a small limit — this also prevents a hostile client from
 * holding open unbounded half-open streams. Overridable via MCP_HTTP_MAX_SSE_INFLIGHT.
 */
const DEFAULT_MAX_SSE_INFLIGHT = 8;

/**
 * Per-session cap on retained request routes. A route is released when its
 * response is sent, so a request whose reply is never emitted (client abort,
 * SDK-dropped response, notification-only path) would otherwise keep its route
 * resident for the whole session — and a session with `inFlight > 0` never
 * expires. Mirrors `ToolCircuitBreaker`'s bounded-map pattern: at capacity the
 * oldest insertion is evicted from every route map together. Evicting a route
 * only means its late reply is dropped with a warning instead of misrouted.
 * Overridable via MCP_HTTP_MAX_ROUTES_PER_SESSION.
 */
const DEFAULT_MAX_ROUTES_PER_SESSION = 256;

interface SessionRecord {
  sessionId: string;
  transport: NodeStreamableHTTPServerTransport;
  lastTouchedAt: number;
  inFlight: number;
  sseInFlight: number;
}

interface RequestRouteRecord {
  sessionId: string;
  originalId: RequestId;
  transport: NodeStreamableHTTPServerTransport;
}

export interface MultiplexedStreamableHttpTransportOptions {
  onSessionClosed?: (sessionId: string) => void;
  onSessionOpened?: (sessionId: string) => void | Promise<void>;
  maxSessions?: number;
  maxInFlight?: number;
  maxSseInFlight?: number;
  capacityRetryAfterMs?: number;
  sessionIdleTtlMs?: number;
  broadcastIdleTtlMs?: number;
  now?: () => number;
}

function getSessionHeader(req: IncomingMessage): string | null {
  const raw = req.headers['mcp-session-id'];
  if (Array.isArray(raw)) {
    return typeof raw[0] === 'string' && raw[0].trim().length > 0 ? raw[0].trim() : null;
  }
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

function keyForRequestId(id: RequestId): string {
  return typeof id === 'string' ? `s:${id}` : `n:${String(id)}`;
}

export class MultiplexedStreamableHttpTransport implements Transport {
  private readonly options: MultiplexedStreamableHttpTransportOptions;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => void;
  sessionId?: string;

  private started = false;
  /** Raised by close(); late admissions must not resurrect a closed transport. */
  private closed = false;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly requestRoutes = new Map<string, RequestRouteRecord>();
  private readonly sessionOriginalToInternal = new Map<string, Map<string, string>>();
  /**
   * Insertion-ordered route keys per session. Keeps route bookkeeping
   * O(per-session): dropSession() no longer scans the whole route table, and
   * the per-session cap can evict oldest-first without touching other sessions.
   */
  private readonly sessionRouteKeys = new Map<string, Set<string>>();
  private readonly maxInFlight: number;
  private readonly maxSseInFlight: number;
  private readonly maxRoutesPerSession: number;
  private pendingSessionAdmissions = 0;
  private requestSequence = 0;

  constructor(options: MultiplexedStreamableHttpTransportOptions = {}) {
    this.options = options;
    this.maxInFlight =
      options.maxInFlight ??
      readEnvInteger('MCP_HTTP_MAX_INFLIGHT', DEFAULT_MAX_INFLIGHT, { min: 1 });
    this.maxSseInFlight =
      options.maxSseInFlight ??
      readEnvInteger('MCP_HTTP_MAX_SSE_INFLIGHT', DEFAULT_MAX_SSE_INFLIGHT, { min: 1 });
    this.maxRoutesPerSession = readEnvInteger(
      'MCP_HTTP_MAX_ROUTES_PER_SESSION',
      DEFAULT_MAX_ROUTES_PER_SESSION,
      { min: 1 },
    );
  }

  async start(): Promise<void> {
    if (this.started) {
      throw new Error('MultiplexedStreamableHttpTransport already started');
    }
    this.started = true;
  }

  async close(): Promise<void> {
    this.closed = true;
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    this.requestRoutes.clear();
    this.sessionOriginalToInternal.clear();
    this.sessionRouteKeys.clear();
    for (const session of sessions) this.notifySessionClosed(session.sessionId);
    await Promise.allSettled(sessions.map((session) => session.transport.close()));
    this.onclose?.();
  }

  async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    const routeKey = this.resolveRouteKey(message, options);
    if (routeKey) {
      const route = this.requestRoutes.get(routeKey);
      if (!route) {
        // A route key was resolvable but the route is gone (session dropped or
        // request finished). Falling through would broadcast a request-scoped
        // reply to an unrelated session — leak/corruption. Drop with a warning.
        logger.warn(
          `[http] Dropping outbound message for unknown route "${routeKey}" ` +
            '(session dropped or request already completed)',
        );
        return;
      }
      const translatedMessage =
        isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)
          ? { ...message, id: route.originalId }
          : message;
      const translatedOptions =
        options?.relatedRequestId !== undefined
          ? { ...options, relatedRequestId: route.originalId }
          : options;
      try {
        await route.transport.send(translatedMessage, translatedOptions);
      } finally {
        // Release even when the send rejects (disconnected client/closed
        // stream) so the route table cannot grow for the session lifetime.
        if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
          this.releaseRequestRoute(routeKey, route);
        }
      }
      return;
    }

    // Size check only: the spread existed purely to read `.length`, and
    // notifications re-copied the whole table again in getActiveBroadcastSessions.
    const sessionCount = this.sessions.size;
    if (sessionCount === 0) {
      return;
    }

    if (isJSONRPCNotification(message)) {
      const activeSessions = this.getActiveBroadcastSessions();
      if (activeSessions.length > 0) {
        await Promise.allSettled(
          activeSessions.map((session) => session.transport.send(message, options)),
        );
      }
      return;
    }

    if (sessionCount === 1) {
      const only = this.sessions.values().next().value;
      if (!only) return;
      await only.transport.send(message, options);
      return;
    }

    throw new Error('Ambiguous HTTP session for outbound request/response routing.');
  }

  async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void> {
    const sessionId = getSessionHeader(req);
    if (sessionId) {
      await this.handleExistingSession(sessionId, req, res, parsedBody);
      return;
    }
    await this.handleNewSession(req, res, parsedBody);
  }

  /** Route a request that carries a known session id (404/expiry/capacity
   * handling included). */
  private async handleExistingSession(
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void> {
    const existing = this.sessions.get(sessionId);
    if (!existing) {
      this.writeJsonRpcError(res, 404, `Unknown MCP session: ${sessionId}`, -32000);
      return;
    }

    const now = this.getNow();
    const idleTtlMs = this.options.sessionIdleTtlMs ?? Number.POSITIVE_INFINITY;
    if (
      existing.inFlight === 0 &&
      existing.sseInFlight === 0 &&
      now - existing.lastTouchedAt >= idleTtlMs
    ) {
      this.dropSession(sessionId);
      await existing.transport.close().catch(() => undefined);
      this.writeJsonRpcError(res, 404, `Expired MCP session: ${sessionId}`, -32000, {
        code: 'MCP_SESSION_EXPIRED',
      });
      return;
    }

    // SSE GET streams are long-lived and must not count against the POST
    // in-flight cap (they would self-DoS the session); they get their own
    // small limit instead.
    const isGet = (req.method ?? '').toUpperCase() === 'GET';
    if (!this.admitSessionRequest(existing, isGet, res, sessionId)) return;

    existing.lastTouchedAt = now;
    try {
      await existing.transport.handleRequest(req, res, parsedBody);
    } finally {
      if (isGet) {
        existing.sseInFlight = Math.max(0, existing.sseInFlight - 1);
      } else {
        existing.inFlight = Math.max(0, existing.inFlight - 1);
      }
      existing.lastTouchedAt = this.getNow();
    }
  }

  /** Reserve an in-flight slot (SSE vs POST caps). Returns false when the
   * request was rejected and the 503 response already written. */
  private admitSessionRequest(
    session: SessionRecord,
    isGet: boolean,
    res: ServerResponse,
    sessionId: string,
  ): boolean {
    const retryAfterMs = this.options.capacityRetryAfterMs ?? HTTP_CAPACITY_RETRY_AFTER_MS;
    if (isGet) {
      const maxSseInFlight = this.maxSseInFlight;
      if (session.sseInFlight >= maxSseInFlight) {
        this.writeCapacityError(res, retryAfterMs, 'MCP session SSE stream capacity reached', {
          code: 'MCP_SESSION_SSE_CAPACITY',
          retryAfterMs,
          sseInFlight: session.sseInFlight,
          sseInFlightLimit: maxSseInFlight,
          sessionId,
        });
        return false;
      }
      session.sseInFlight += 1;
      return true;
    }

    const maxInFlight = this.maxInFlight;
    if (session.inFlight >= maxInFlight) {
      this.writeCapacityError(res, retryAfterMs, 'MCP session in-flight capacity reached', {
        code: 'MCP_SESSION_INFLIGHT_CAPACITY',
        retryAfterMs,
        inFlight: session.inFlight,
        inFlightLimit: maxInFlight,
        sessionId,
      });
      return false;
    }
    session.inFlight += 1;
    return true;
  }

  /** Write a 503 capacity rejection with a Retry-After header. The message
   * lives on `error.message` only; `data` carries the structured details. */
  private writeCapacityError(
    res: ServerResponse,
    retryAfterMs: number,
    message: string,
    data: Record<string, unknown>,
  ): void {
    res.writeHead(503, {
      'Content-Type': 'application/json',
      'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
    });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32001, message, data },
        id: null,
      }),
    );
  }

  /** Write a JSON-RPC error body (used for unknown/expired sessions). */
  private writeJsonRpcError(
    res: ServerResponse,
    status: number,
    message: string,
    code: number,
    data?: Record<string, unknown>,
  ): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code, message, ...(data ? { data } : {}) },
        id: null,
      }),
    );
  }

  /** Admit and register a brand-new session, enforcing the session cap. */
  private async handleNewSession(
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void> {
    const maxSessions = this.options.maxSessions ?? Number.MAX_SAFE_INTEGER;
    if (this.getSessionAdmissionUsage() >= maxSessions) await this.evictExpiredSessions();
    if (this.getSessionAdmissionUsage() >= maxSessions) {
      const retryAfterMs = this.options.capacityRetryAfterMs ?? HTTP_CAPACITY_RETRY_AFTER_MS;
      this.writeCapacityError(res, retryAfterMs, 'MCP session capacity reached', {
        code: 'MCP_SESSION_CAPACITY',
        retryAfterMs,
        sessionCount: this.getSessionAdmissionUsage(),
        sessionLimit: maxSessions,
        pendingAdmissions: this.pendingSessionAdmissions,
      });
      return;
    }

    const candidateSessionId = randomUUID();
    this.pendingSessionAdmissions += 1;
    let admissionClaimed = false;
    let registered = false;
    let transport: NodeStreamableHTTPServerTransport | null = null;
    try {
      try {
        if (this.options.onSessionOpened) {
          await this.options.onSessionOpened(candidateSessionId);
          admissionClaimed = true;
        }
      } catch (error) {
        logger.warn(
          `[http] MCP session admission hook failed for ${candidateSessionId}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        this.writeSessionAdmissionError(res, error);
        return;
      }

      transport = this.createInnerTransport(candidateSessionId);
      try {
        await transport.handleRequest(req, res, parsedBody);
      } catch (error) {
        await transport.close().catch(() => undefined);
        throw error;
      }

      if (transport.sessionId) {
        if (transport.sessionId !== candidateSessionId) {
          await transport.close().catch(() => undefined);
          throw new Error(
            `Inner HTTP transport changed its reserved session id from ` +
              `${candidateSessionId} to ${transport.sessionId}`,
          );
        }
        // close() may have run while we awaited onSessionOpened/handleRequest.
        // Registering now would insert a transport into a cleared map that can
        // never be closed again (onclose already fired).
        if (this.closed) {
          await transport.close().catch(() => undefined);
          return;
        }
        if (!this.sessions.has(candidateSessionId)) {
          this.sessions.set(candidateSessionId, {
            sessionId: candidateSessionId,
            transport,
            lastTouchedAt: this.getNow(),
            inFlight: 0,
            sseInFlight: 0,
          });
          registered = true;
        }
      } else {
        await transport.close().catch(() => undefined);
      }
    } finally {
      this.pendingSessionAdmissions = Math.max(0, this.pendingSessionAdmissions - 1);
      // Release the admission claim (fleet lease) on EVERY failure path —
      // including createInnerTransport() throwing above, where the old code
      // skipped the notification and leaked the lease.
      if (!registered && admissionClaimed) {
        this.notifySessionClosed(candidateSessionId);
      }
      if (!registered && transport?.sessionId === candidateSessionId) {
        await transport.close().catch(() => undefined);
      }
    }
  }

  getStats(): {
    sessions: number;
    sessionLimit: number;
    sessionIdleTtlMs: number | null;
    inFlight: number;
    pendingAdmissions: number;
  } {
    let inFlight = 0;
    for (const session of this.sessions.values()) inFlight += session.inFlight;
    return {
      sessions: this.sessions.size,
      sessionLimit: this.options.maxSessions ?? Number.MAX_SAFE_INTEGER,
      sessionIdleTtlMs: this.options.sessionIdleTtlMs ?? null,
      inFlight,
      pendingAdmissions: this.pendingSessionAdmissions,
    };
  }

  private createInnerTransport(sessionId: string): NodeStreamableHTTPServerTransport {
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: () => sessionId,
      // MCP_HTTP_JSON_RESPONSE switches the SDK into "JSON response" mode
      // (application/json body instead of an SSE stream). Two documented
      // trade-offs (see the constant's JSDoc in @src/constants/server.ts):
      //   1. In-tool-call elicitation/sampling requests (sent with a
      //      relatedRequestId) are silently dropped by the SDK in this mode, so
      //      ElicitationBridge / LLMSamplingBridge delegation breaks. We do NOT
      //      degrade those messages back to SSE here: the drop happens inside
      //      the SDK's inner transport (out of reach of this multiplexer), and
      //      stripping their relatedRequestId would change routing semantics in
      //      multi-session deployments. The flag therefore defaults OFF.
      //   2. No streaming first byte: the response is buffered until all
      //      replies are ready, so long tasks lose progressive output.
      enableJsonResponse: MCP_HTTP_JSON_RESPONSE,
    });

    // eslint-disable-next-line unicorn/prefer-add-event-listener
    transport.onmessage = (message, extra) => {
      const currentSessionId = transport.sessionId;
      const rewritten = currentSessionId
        ? this.rewriteInboundMessage(currentSessionId, transport, message)
        : message;

      this.onmessage?.(rewritten as typeof message, {
        ...extra,
      });
    };

    // eslint-disable-next-line unicorn/prefer-add-event-listener
    transport.onerror = (error) => {
      this.onerror?.(error);
    };

    // eslint-disable-next-line unicorn/prefer-add-event-listener
    transport.onclose = () => {
      if (transport.sessionId) {
        this.dropSession(transport.sessionId);
      }
    };

    return transport;
  }

  private rewriteInboundMessage(
    sessionId: string,
    transport: NodeStreamableHTTPServerTransport,
    message: JSONRPCMessage,
  ): JSONRPCMessage {
    if (isJSONRPCRequest(message)) {
      const internalId = `http:${sessionId}:${++this.requestSequence}`;
      this.requestRoutes.set(internalId, {
        sessionId,
        originalId: message.id,
        transport,
      });
      let perSession = this.sessionOriginalToInternal.get(sessionId);
      if (!perSession) {
        perSession = new Map<string, string>();
        this.sessionOriginalToInternal.set(sessionId, perSession);
      }
      perSession.set(keyForRequestId(message.id), internalId);
      let routeKeys = this.sessionRouteKeys.get(sessionId);
      if (!routeKeys) {
        routeKeys = new Set<string>();
        this.sessionRouteKeys.set(sessionId, routeKeys);
      }
      routeKeys.add(internalId);
      this.evictOldestRoutesIfFull(routeKeys);
      const params =
        typeof message.params === 'object' && message.params !== null
          ? (message.params as Record<string, unknown>)
          : {};
      const meta =
        typeof params['_meta'] === 'object' && params['_meta'] !== null
          ? (params['_meta'] as Record<string, unknown>)
          : {};
      return {
        ...message,
        id: internalId,
        params: {
          ...params,
          _meta: {
            ...meta,
            sessionId,
          },
        },
      };
    }

    if (isJSONRPCNotification(message) && message.method === 'notifications/cancelled') {
      const params =
        typeof message.params === 'object' && message.params !== null
          ? (message.params as Record<string, unknown>)
          : null;
      const requestId = params?.['requestId'];
      if (typeof requestId === 'string' || typeof requestId === 'number') {
        const internalId = this.sessionOriginalToInternal
          .get(sessionId)
          ?.get(keyForRequestId(requestId as RequestId));
        if (internalId) {
          return {
            ...message,
            params: {
              ...params,
              requestId: internalId,
            },
          };
        }
      }
    }

    return message;
  }

  private resolveRouteKey(message: JSONRPCMessage, options?: TransportSendOptions): string | null {
    if (options?.relatedRequestId !== undefined) {
      return String(options.relatedRequestId);
    }
    if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
      return String(message.id);
    }
    return null;
  }

  private releaseRequestRoute(routeKey: string, route: RequestRouteRecord): void {
    this.requestRoutes.delete(routeKey);
    const routeKeys = this.sessionRouteKeys.get(route.sessionId);
    if (routeKeys) {
      routeKeys.delete(routeKey);
      if (routeKeys.size === 0) this.sessionRouteKeys.delete(route.sessionId);
    }
    const perSession = this.sessionOriginalToInternal.get(route.sessionId);
    if (!perSession) {
      return;
    }
    const originalKey = keyForRequestId(route.originalId);
    // A newer request reusing the same client id overwrote this mapping; only
    // clear it when it still points at the route being released, otherwise
    // releasing (or evicting) an older route would orphan the newer one.
    if (perSession.get(originalKey) === routeKey) perSession.delete(originalKey);
    if (perSession.size === 0) {
      this.sessionOriginalToInternal.delete(route.sessionId);
    }
  }

  /**
   * Bound a session's retained routes, evicting oldest-first from all three
   * route maps together so they can never disagree about live keys. A route
   * whose reply arrives after eviction is dropped with a warning by send()
   * instead of being misrouted to another session.
   */
  private evictOldestRoutesIfFull(routeKeys: Set<string>): void {
    while (routeKeys.size > this.maxRoutesPerSession) {
      const oldest = routeKeys.values().next().value;
      if (oldest === undefined) return;
      const route = this.requestRoutes.get(oldest);
      if (route) this.releaseRequestRoute(oldest, route);
      else routeKeys.delete(oldest);
    }
  }

  private dropSession(sessionId: string): void {
    const existed = this.sessions.delete(sessionId);
    this.sessionOriginalToInternal.delete(sessionId);
    // O(per-session) instead of a scan over every route in the process.
    const routeKeys = this.sessionRouteKeys.get(sessionId);
    if (routeKeys) {
      this.sessionRouteKeys.delete(sessionId);
      for (const routeKey of routeKeys) this.requestRoutes.delete(routeKey);
    }
    if (existed) this.notifySessionClosed(sessionId);
    logger.info(`[http] MCP session closed: ${sessionId}`);
  }

  private async evictExpiredSessions(): Promise<void> {
    const idleTtlMs = this.options.sessionIdleTtlMs ?? Number.POSITIVE_INFINITY;
    if (!Number.isFinite(idleTtlMs)) return;
    const cutoff = this.getNow() - idleTtlMs;
    const expired: SessionRecord[] = [];
    for (const session of this.sessions.values()) {
      if (session.inFlight === 0 && session.sseInFlight === 0 && session.lastTouchedAt <= cutoff) {
        expired.push(session);
      }
    }
    for (const session of expired) this.dropSession(session.sessionId);
    await Promise.allSettled(expired.map(async (session) => await session.transport.close()));
  }

  private getActiveBroadcastSessions(): SessionRecord[] {
    const ttlMs = this.options.broadcastIdleTtlMs ?? DEFAULT_BROADCAST_IDLE_TTL_MS;
    if (!Number.isFinite(ttlMs)) return [...this.sessions.values()];
    const cutoff = this.getNow() - ttlMs;
    // One pass over the map, building the result array once (the previous
    // spread-then-filter copied the whole session table twice per notification).
    const active: SessionRecord[] = [];
    for (const session of this.sessions.values()) {
      // A session with an in-flight POST may be long-running; lastTouchedAt
      // is only refreshed at request boundaries, so without this check it
      // would look idle and silently lose its notifications mid-request.
      if (session.inFlight > 0 || session.sseInFlight > 0 || session.lastTouchedAt > cutoff) {
        active.push(session);
      }
    }
    return active;
  }

  private getNow(): number {
    return this.options.now?.() ?? Date.now();
  }

  private getSessionAdmissionUsage(): number {
    return this.sessions.size + this.pendingSessionAdmissions;
  }

  private writeSessionAdmissionError(res: ServerResponse, error: unknown): void {
    const details =
      typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;
    const retryAfterMs =
      typeof details?.['retryAfterMs'] === 'number' &&
      Number.isFinite(details['retryAfterMs']) &&
      details['retryAfterMs'] >= 0
        ? details['retryAfterMs']
        : (this.options.capacityRetryAfterMs ?? HTTP_CAPACITY_RETRY_AFTER_MS);
    const errorCode =
      typeof details?.['code'] === 'string' ? details['code'] : 'MCP_SESSION_ADMISSION_FAILED';
    res.writeHead(503, {
      'Content-Type': 'application/json',
      'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
    });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        error: {
          code: -32002,
          message: error instanceof Error ? error.message : 'MCP session admission failed',
          data: {
            code: errorCode,
            retryAfterMs,
            ...(typeof details?.['targetWorkerId'] === 'string'
              ? { targetWorkerId: details['targetWorkerId'] }
              : {}),
            ...(typeof details?.['targetEndpoint'] === 'string'
              ? { targetEndpoint: details['targetEndpoint'] }
              : {}),
          },
        },
        id: null,
      }),
    );
  }

  private notifySessionClosed(sessionId: string): void {
    try {
      this.options.onSessionClosed?.(sessionId);
    } catch (error) {
      logger.warn(
        `[http] session cleanup failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
