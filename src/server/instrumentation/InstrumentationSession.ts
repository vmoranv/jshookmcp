/**
 * InstrumentationSessionManager — unified session lifecycle for all instrumentation types.
 *
 * Manages sessions, operations, and artifacts. Each session groups related
 * hook / inject / intercept / trace operations and their captured data into
 * a single queryable, exportable container.
 */
import type {
  InstrumentationArtifact,
  InstrumentationArtifactData,
  InstrumentationOperation,
  InstrumentationSessionSnapshot,
  SessionInfo,
} from './types';
import { InstrumentationType } from './types';
import type { EvidenceGraphBridge } from './EvidenceGraphBridge';
import type { ToolResponse } from '@server/types';

let nextId = 0;
function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${(++nextId).toString(36)}`;
}

/** Hard cap on concurrently active instrumentation sessions. */
export const MAX_SESSIONS = 64;

/** Hard cap on retained read-only archives of destroyed sessions (LRU). */
export const MAX_ARCHIVED_SESSIONS = 8;

/** Hard cap on operations retained within a single instrumentation session. */
export const MAX_OPERATIONS_PER_SESSION = 512;

/** Hard cap on captured artifacts retained within a single instrumentation session. */
export const MAX_ARTIFACTS_PER_SESSION = 1024;

/** Maximum UTF-8 JSON byte size of a single operation configuration payload (256 KiB). */
export const MAX_OPERATION_PAYLOAD_BYTES = 256 * 1024;

/** Maximum UTF-8 JSON byte size of a single recorded artifact payload (512 KiB). */
export const MAX_ARTIFACT_PAYLOAD_BYTES = 512 * 1024;

/** Optional per-instance resource bounds for {@link InstrumentationSessionManager}. */
export interface InstrumentationSessionManagerOptions {
  /** Maximum active sessions allowed concurrently. */
  maxSessions?: number;
  /** Maximum operations retained per session. */
  maxOperationsPerSession?: number;
  /** Maximum artifacts retained per session. */
  maxArtifactsPerSession?: number;
  /** Maximum UTF-8 JSON size in bytes for a single operation `config`. */
  maxOperationPayloadBytes?: number;
  /** Maximum UTF-8 JSON size in bytes for a single artifact `data` payload. */
  maxArtifactPayloadBytes?: number;
}

interface HookPresetInvoker {
  handleHookPreset(args: Record<string, unknown>): Promise<ToolResponse>;
}

interface NetworkReplayInvoker {
  handleNetworkReplayRequest(args: Record<string, unknown>): Promise<ToolResponse>;
}

interface TrackedToolExecutionResult<TPayload extends Record<string, unknown>> {
  operation: InstrumentationOperation;
  artifacts: InstrumentationArtifact[];
  payload: TPayload;
}

interface TrackedToolExecutionSpec<TPayload extends Record<string, unknown>> {
  sessionId: string;
  type: InstrumentationType;
  target: string;
  config: Record<string, unknown>;
  invoke: () => Promise<ToolResponse>;
  isSuccessful?: (payload: TPayload) => boolean;
  buildArtifacts?: (payload: TPayload) => InstrumentationArtifactData[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseToolPayload<TPayload extends Record<string, unknown>>(
  response: ToolResponse,
): TPayload {
  const firstText = response.content.find(
    (item): item is { type: 'text'; text: string } =>
      item.type === 'text' && typeof item.text === 'string',
  );
  if (!firstText) {
    throw new Error('Expected JSON text payload from wrapped tool response');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(firstText.text);
  } catch (error) {
    throw new Error(
      /* istanbul ignore next */
      `Wrapped tool returned non-JSON text payload: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  if (!isRecord(parsed)) {
    throw new Error('Wrapped tool returned JSON that is not an object');
  }

  return parsed as TPayload;
}

function getStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/**
 * Validate that a payload can be JSON-serialized and does not exceed `maxBytes` UTF-8 bytes.
 *
 * @param payload - Arbitrary structured payload to measure.
 * @param maxBytes - Maximum allowed UTF-8 byte length.
 * @param label - Human-readable payload label for error messages.
 */
function assertPayloadBytesWithinLimit(payload: unknown, maxBytes: number, label: string): void {
  let serialized: unknown;
  try {
    serialized = JSON.stringify(payload);
  } catch (error) {
    throw new Error(
      `${label} is not JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const byteLength = typeof serialized === 'string' ? Buffer.byteLength(serialized, 'utf8') : 0;
  if (byteLength > maxBytes) {
    throw new Error(`${label} exceeds maximum payload size (${byteLength} > ${maxBytes} bytes)`);
  }
}

export class InstrumentationSessionManager {
  /** All sessions (including destroyed). */
  private readonly sessions = new Map<string, SessionInfo>();
  /** Session ID → operations. */
  private readonly operations = new Map<string, InstrumentationOperation[]>();
  /** Session ID → artifacts. */
  private readonly artifacts = new Map<string, InstrumentationArtifact[]>();
  /** Operation ID → owning session ID (reverse index). */
  private readonly operationIndex = new Map<string, string>();
  /** Read-only snapshots of the most recently destroyed sessions (LRU cap). */
  private readonly archivedSessions = new Map<string, InstrumentationSessionSnapshot>();
  /** Optional evidence graph bridge for auto-population (EVID-04). */
  private evidenceBridge?: EvidenceGraphBridge;
  private readonly maxSessions: number;
  private readonly maxOperationsPerSession: number;
  private readonly maxArtifactsPerSession: number;
  private readonly maxOperationPayloadBytes: number;
  private readonly maxArtifactPayloadBytes: number;

  /**
   * Create an instrumentation session manager with bounded per-session collections.
   *
   * @param options - Optional capacity and payload-size overrides.
   */
  constructor(options: InstrumentationSessionManagerOptions = {}) {
    this.maxSessions = Math.max(1, Math.trunc(options.maxSessions ?? MAX_SESSIONS) || 1);
    this.maxOperationsPerSession = Math.max(
      1,
      Math.trunc(options.maxOperationsPerSession ?? MAX_OPERATIONS_PER_SESSION) || 1,
    );
    this.maxArtifactsPerSession = Math.max(
      1,
      Math.trunc(options.maxArtifactsPerSession ?? MAX_ARTIFACTS_PER_SESSION) || 1,
    );
    this.maxOperationPayloadBytes = Math.max(
      1,
      Math.trunc(options.maxOperationPayloadBytes ?? MAX_OPERATION_PAYLOAD_BYTES) || 1,
    );
    this.maxArtifactPayloadBytes = Math.max(
      1,
      Math.trunc(options.maxArtifactPayloadBytes ?? MAX_ARTIFACT_PAYLOAD_BYTES) || 1,
    );
  }

  /** Set the evidence graph bridge for auto-populating evidence nodes. */
  setEvidenceBridge(bridge: EvidenceGraphBridge): void {
    this.evidenceBridge = bridge;
  }

  // ── Session lifecycle ──

  /**
   * Create a new active instrumentation session.
   *
   * @param name - Optional human-readable session name.
   * @returns Newly created session descriptor.
   */
  createSession(name?: string): SessionInfo {
    if (this.sessions.size >= this.maxSessions) {
      throw new Error(
        `Instrumentation session limit reached (${this.maxSessions}). Destroy existing sessions before creating new ones.`,
      );
    }
    const id = uid('sess');
    const info: SessionInfo = {
      id,
      name,
      createdAt: Date.now(),
      operationCount: 0,
      artifactCount: 0,
      status: 'active',
    };
    this.sessions.set(id, info);
    this.operations.set(id, []);
    this.artifacts.set(id, []);
    return info;
  }

  destroySession(sessionId: string): { archived: true; unexportedArtifactCount: number } {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }

    const ops = [...(this.operations.get(sessionId) ?? [])];
    const arts = [...(this.artifacts.get(sessionId) ?? [])];

    // Preserve a read-only archive before releasing the live records, so the
    // standard audit flow (destroy to stop recording → export to preserve) is
    // not severed. Bounded by MAX_ARCHIVED_SESSIONS with LRU eviction.
    this.archivedSessions.set(sessionId, {
      session: { ...session, status: 'destroyed' },
      stats: { operationCount: ops.length, artifactCount: arts.length },
      operations: ops,
      artifacts: arts,
    });
    this.evictOldestArchivedIfNeeded();

    // Release every live record owned by the session so destroy still frees
    // memory: the reverse index, then the three per-session collections.
    for (const op of ops) {
      this.operationIndex.delete(op.id);
    }
    this.operations.delete(sessionId);
    this.artifacts.delete(sessionId);
    this.sessions.delete(sessionId);

    return { archived: true, unexportedArtifactCount: arts.length };
  }

  listSessions(): SessionInfo[] {
    return [...this.sessions.values()].filter((s) => s.status === 'active');
  }

  getSession(sessionId: string): SessionInfo | undefined {
    return this.sessions.get(sessionId) ?? this.archivedSessions.get(sessionId)?.session;
  }

  // ── Operation management ──

  /**
   * Register a bounded instrumentation operation under an active session.
   *
   * Enforces `maxOperationPayloadBytes` on `config` and `maxOperationsPerSession`
   * on the session's operation list (evicting the oldest terminal operation when
   * possible, or throwing when all slots are occupied by active/paused operations).
   *
   * @param sessionId - Target session identifier.
   * @param type - Instrumentation category.
   * @param target - Target expression, URL pattern, or preset identifier.
   * @param config - Structured operation configuration.
   * @returns Registered operation record.
   */
  registerOperation(
    sessionId: string,
    type: InstrumentationType,
    target: string,
    config: Record<string, unknown>,
  ): InstrumentationOperation {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found`);
    if (session.status === 'destroyed') {
      throw new Error(`Session "${sessionId}" is destroyed — cannot register new operations`);
    }
    assertPayloadBytesWithinLimit(config, this.maxOperationPayloadBytes, 'Operation config');

    const ops = this.operations.get(sessionId);
    if (!ops) {
      throw new Error(`Session "${sessionId}" operations store missing`);
    }
    while (ops.length >= this.maxOperationsPerSession) {
      const settledIdx = ops.findIndex(
        (existing) =>
          existing.status === 'completed' ||
          existing.status === 'failed' ||
          existing.status === 'cancelled',
      );
      if (settledIdx === -1) {
        throw new Error(
          `Session "${sessionId}" operation limit reached (${this.maxOperationsPerSession}). Stop existing operations before registering new ones.`,
        );
      }
      const evicted = ops.splice(settledIdx, 1).at(0);
      if (evicted !== undefined) {
        this.operationIndex.delete(evicted.id);
      }
    }

    const id = uid('op');
    const op: InstrumentationOperation = {
      id,
      sessionId,
      type,
      target,
      config,
      createdAt: Date.now(),
      status: 'active',
    };

    ops.push(op);
    this.operationIndex.set(id, sessionId);
    session.operationCount = ops.length;

    // EVID-04: auto-populate evidence graph
    this.evidenceBridge?.onOperation(op);

    return op;
  }

  getSessionOperations(sessionId: string): InstrumentationOperation[] {
    /* istanbul ignore next */
    return this.operations.get(sessionId) ?? [];
  }

  getOperation(sessionId: string, operationId: string): InstrumentationOperation | undefined {
    return this.getSessionOperations(sessionId).find((operation) => operation.id === operationId);
  }

  stopOperation(sessionId: string, operationId: string): InstrumentationOperation {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found`);

    const operation = this.getOperation(sessionId, operationId);
    if (!operation) throw new Error(`Operation "${operationId}" not found`);

    if (operation.status === 'active' || operation.status === 'paused') {
      operation.status = 'cancelled';
    }
    return operation;
  }

  // ── Artifact recording ──

  /**
   * Record a captured artifact for an existing operation with payload and count bounds.
   *
   * Enforces `maxArtifactPayloadBytes` on `data` and ring-evicts the oldest
   * session artifacts when `maxArtifactsPerSession` is reached.
   *
   * @param operationId - Identifier of the operation producing the artifact.
   * @param data - Captured artifact data payload.
   * @returns Recorded artifact record.
   */
  recordArtifact(operationId: string, data: InstrumentationArtifactData): InstrumentationArtifact {
    const sessionId = this.operationIndex.get(operationId);
    if (!sessionId) throw new Error(`Operation "${operationId}" not found`);

    /* istanbul ignore next */
    const ops = this.operations.get(sessionId) ?? [];
    const op = ops.find((o) => o.id === operationId);
    if (!op) throw new Error(`Operation "${operationId}" metadata missing`);

    assertPayloadBytesWithinLimit(data, this.maxArtifactPayloadBytes, 'Artifact payload');

    const artifact: InstrumentationArtifact = {
      operationId,
      sessionId,
      type: op.type,
      timestamp: Date.now(),
      data,
    };

    const sessionArtifacts = this.artifacts.get(sessionId)!;
    if (sessionArtifacts.length >= this.maxArtifactsPerSession) {
      sessionArtifacts.splice(0, sessionArtifacts.length - this.maxArtifactsPerSession + 1);
    }
    sessionArtifacts.push(artifact);

    const session = this.sessions.get(sessionId)!;
    session.artifactCount = sessionArtifacts.length;

    // EVID-04: auto-populate evidence graph
    this.evidenceBridge?.onArtifact(artifact);

    return artifact;
  }

  getArtifacts(sessionId: string, type?: InstrumentationType): InstrumentationArtifact[] {
    /* istanbul ignore next */
    const all = this.artifacts.get(sessionId) ?? [];
    if (!type) return all;
    return all.filter((a) => a.type === type);
  }

  getSessionSnapshot(sessionId: string): InstrumentationSessionSnapshot | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) {
      // Fall back to the read-only archive so export/diff/merge/status can
      // still inspect a destroyed session.
      return this.archivedSessions.get(sessionId);
    }

    return {
      session,
      stats: this.getSessionStats(sessionId),
      operations: [...this.getSessionOperations(sessionId)],
      artifacts: [...this.getArtifacts(sessionId)],
    };
  }

  listSessionSnapshots(): InstrumentationSessionSnapshot[] {
    return this.listSessions().map((session) => ({
      session,
      stats: this.getSessionStats(session.id),
      operations: [...this.getSessionOperations(session.id)],
      artifacts: [...this.getArtifacts(session.id)],
    }));
  }

  async applyHookPreset(
    sessionId: string,
    presetInvoker: HookPresetInvoker,
    args: Record<string, unknown>,
  ): Promise<
    TrackedToolExecutionResult<{
      success?: boolean;
      injected?: unknown;
      failed?: unknown;
      method?: unknown;
      [key: string]: unknown;
    }>
  > {
    const presetNames = getStringArray(args['presets']);
    const singlePreset = typeof args['preset'] === 'string' ? args['preset'] : undefined;
    const target =
      singlePreset ?? (presetNames.length > 0 ? presetNames.join(', ') : 'hook_preset');

    return this.executeTrackedTool({
      sessionId,
      type: InstrumentationType.RUNTIME_HOOK,
      target,
      config: { ...args },
      invoke: () => presetInvoker.handleHookPreset(args),
      isSuccessful: (payload) => {
        const injected = getStringArray(payload.injected);
        return injected.length > 0;
      },
      buildArtifacts: (payload) => {
        const injected = getStringArray(payload.injected);
        const failed = Array.isArray(payload.failed)
          ? payload.failed.filter(
              (item): item is { preset: string; error: string } =>
                isRecord(item) &&
                typeof item['preset'] === 'string' &&
                typeof item['error'] === 'string',
            )
          : [];
        const method = payload.method === 'evaluateOnNewDocument' ? 'before-load' : 'runtime';
        return [
          {
            presetIds: injected,
            failedPresets: failed,
            injectionPoint: method,
            scriptContent: injected.join(', '),
            body: payload,
          },
        ];
      },
    });
  }

  async replayNetworkRequest(
    sessionId: string,
    replayInvoker: NetworkReplayInvoker,
    args: Record<string, unknown>,
  ): Promise<
    TrackedToolExecutionResult<{
      success?: boolean;
      dryRun?: unknown;
      preview?: unknown;
      status?: unknown;
      statusText?: unknown;
      headers?: unknown;
      body?: unknown;
      bodyTruncated?: unknown;
      requestId?: unknown;
      [key: string]: unknown;
    }>
  > {
    const requestId = typeof args['requestId'] === 'string' ? args['requestId'] : 'network_replay';
    const urlOverride = typeof args['urlOverride'] === 'string' ? args['urlOverride'] : undefined;

    return this.executeTrackedTool({
      sessionId,
      type: InstrumentationType.NETWORK_INTERCEPT,
      target: requestId,
      config: { ...args },
      invoke: () => replayInvoker.handleNetworkReplayRequest(args),
      buildArtifacts: (payload) => {
        if (payload.dryRun === true && isRecord(payload.preview)) {
          return [
            {
              requestId,
              url:
                typeof payload.preview['url'] === 'string' ? payload.preview['url'] : urlOverride,
              method:
                typeof payload.preview['method'] === 'string'
                  ? payload.preview['method']
                  : undefined,
              headers: isRecord(payload.preview['headers'])
                ? (payload.preview['headers'] as Record<string, string>)
                : undefined,
              body: payload.preview['body'],
              replayMode: 'dry-run',
            },
          ];
        }

        return [
          {
            requestId: typeof payload.requestId === 'string' ? payload.requestId : requestId,
            url: urlOverride,
            method:
              typeof args['methodOverride'] === 'string'
                ? (args['methodOverride'] as string)
                : undefined,
            headers: isRecord(payload.headers)
              ? (payload.headers as Record<string, string>)
              : undefined,
            body: payload.body,
            statusCode: typeof payload.status === 'number' ? payload.status : undefined,
            statusText: typeof payload.statusText === 'string' ? payload.statusText : undefined,
            bodyTruncated:
              typeof payload.bodyTruncated === 'boolean' ? payload.bodyTruncated : undefined,
            replayMode: 'live',
          },
        ];
      },
    });
  }

  // ── Stats ──

  getSessionStats(sessionId: string): { operationCount: number; artifactCount: number } {
    const session = this.getSession(sessionId);
    if (!session) return { operationCount: 0, artifactCount: 0 };
    return {
      operationCount: session.operationCount,
      artifactCount: session.artifactCount,
    };
  }

  /** Evict the oldest archived session when over the read-only archive cap. */
  private evictOldestArchivedIfNeeded(): void {
    while (this.archivedSessions.size > MAX_ARCHIVED_SESSIONS) {
      const oldestKey = this.archivedSessions.keys().next().value;
      if (oldestKey === undefined) break;
      this.archivedSessions.delete(oldestKey);
    }
  }

  private findOperation(operationId: string): InstrumentationOperation | undefined {
    const sessionId = this.operationIndex.get(operationId);
    if (!sessionId) {
      return undefined;
    }
    /* istanbul ignore next */
    return (this.operations.get(sessionId) ?? []).find((operation) => operation.id === operationId);
  }

  private setOperationStatus(
    operationId: string,
    status: InstrumentationOperation['status'],
  ): void {
    const operation = this.findOperation(operationId);
    if (operation) {
      operation.status = status;
    }
  }

  private async executeTrackedTool<TPayload extends Record<string, unknown>>(
    spec: TrackedToolExecutionSpec<TPayload>,
  ): Promise<TrackedToolExecutionResult<TPayload>> {
    const operation = this.registerOperation(spec.sessionId, spec.type, spec.target, spec.config);

    try {
      const payload = parseToolPayload<TPayload>(await spec.invoke());
      // `stopOperation` can run while `invoke()` is in flight and mark the
      // operation cancelled. Do not let the success path overwrite that verdict
      // (or record artifacts the caller already asked us to stop capturing).
      if (operation.status === 'cancelled') {
        return { operation, artifacts: [], payload };
      }
      const isSuccessful = spec.isSuccessful
        ? spec.isSuccessful(payload)
        : payload['success'] !== false;

      if (!isSuccessful) {
        this.setOperationStatus(operation.id, 'failed');
        return { operation, artifacts: [], payload };
      }

      /* istanbul ignore next */
      const artifacts = (spec.buildArtifacts?.(payload) ?? []).map((artifactData) =>
        this.recordArtifact(operation.id, artifactData),
      );
      this.setOperationStatus(operation.id, 'completed');
      return { operation, artifacts, payload };
    } catch (error) {
      this.setOperationStatus(operation.id, 'failed');
      throw error;
    }
  }
}
