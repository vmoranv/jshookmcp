interface CDPSessionLike {
  readonly detached?: boolean;
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
  detach(): Promise<void>;
}

interface CDPPageLike {
  createCDPSession(): Promise<CDPSessionLike>;
}

interface HeapProfilerStats {
  jsHeapSizeUsed: number;
  jsHeapSizeTotal: number;
  jsHeapSizeLimit: number;
}

interface HeapSnapshotChunkEvent {
  chunk: string;
}

export interface RemoteObjectVerification {
  verified: boolean;
  error?: string;
  type?: string | null;
  className?: string | null;
  description?: string | null;
}

export interface GlobalHeapHandleVerification {
  name: string;
  assigned: boolean;
  sameSession: RemoteObjectVerification;
  freshSession: RemoteObjectVerification;
  error?: string;
}

export interface AddInspectedHeapObjectResult {
  added: boolean;
  heapObjectId?: string;
  error?: string;
  verification?: RemoteObjectVerification;
  /** Present when globalName was supplied; proves the handle survives a new CDP session. */
  globalHandle?: GlobalHeapHandleVerification;
}

interface RuntimeGetPropertiesResponse {
  result?: unknown[];
  internalProperties?: unknown[];
  privateProperties?: unknown[];
  exceptionDetails?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function toNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function unwrapRuntimeValue(value: unknown): unknown {
  if (!isRecord(value)) {
    return value;
  }

  if ('value' in value) {
    return unwrapRuntimeValue(value['value']);
  }

  if ('result' in value) {
    return unwrapRuntimeValue(value['result']);
  }

  return value;
}

function parseHeapUsage(value: unknown): Partial<HeapProfilerStats> | null {
  const unwrapped = unwrapRuntimeValue(value);
  const normalized =
    typeof unwrapped === 'string'
      ? (() => {
          try {
            return JSON.parse(unwrapped) as unknown;
          } catch {
            return null;
          }
        })()
      : unwrapped;

  if (!isRecord(normalized)) {
    return null;
  }

  const jsHeapSizeUsed = toNumber(normalized['jsHeapSizeUsed']) ?? toNumber(normalized['usedSize']);
  const jsHeapSizeTotal =
    toNumber(normalized['jsHeapSizeTotal']) ?? toNumber(normalized['totalSize']);
  const jsHeapSizeLimit = toNumber(normalized['jsHeapSizeLimit']) ?? 0;

  if (jsHeapSizeUsed === null && jsHeapSizeTotal === null && jsHeapSizeLimit === 0) {
    return null;
  }

  const patch: Partial<HeapProfilerStats> = {};
  if (jsHeapSizeUsed !== null) {
    patch.jsHeapSizeUsed = jsHeapSizeUsed;
  }
  if (jsHeapSizeTotal !== null) {
    patch.jsHeapSizeTotal = jsHeapSizeTotal;
  }
  if (jsHeapSizeLimit > 0) {
    patch.jsHeapSizeLimit = jsHeapSizeLimit;
  }

  return patch;
}

function hasMeaningfulHeapUsage(stats: HeapProfilerStats): boolean {
  return stats.jsHeapSizeUsed > 0 || stats.jsHeapSizeTotal > 0 || stats.jsHeapSizeLimit > 0;
}

function mergeHeapUsage(
  base: HeapProfilerStats | null,
  patch: Partial<HeapProfilerStats> | null,
): HeapProfilerStats | null {
  if (!base && !patch) {
    return null;
  }

  const merged: HeapProfilerStats = {
    jsHeapSizeUsed: patch?.jsHeapSizeUsed ?? base?.jsHeapSizeUsed ?? 0,
    jsHeapSizeTotal: patch?.jsHeapSizeTotal ?? base?.jsHeapSizeTotal ?? 0,
    jsHeapSizeLimit: patch?.jsHeapSizeLimit ?? base?.jsHeapSizeLimit ?? 0,
  };

  return hasMeaningfulHeapUsage(merged) ? merged : null;
}

function parsePerformanceMetrics(value: unknown): Partial<HeapProfilerStats> | null {
  const unwrapped = unwrapRuntimeValue(value);
  if (!isRecord(unwrapped) || !Array.isArray(unwrapped['metrics'])) {
    return null;
  }

  const metrics = new Map<string, number>();
  for (const metric of unwrapped['metrics']) {
    if (!isRecord(metric)) {
      continue;
    }
    const name = typeof metric['name'] === 'string' ? metric['name'] : null;
    const metricValue = toNumber(metric['value']);
    if (!name || metricValue === null) {
      continue;
    }
    metrics.set(name, metricValue);
  }

  const jsHeapSizeUsed = metrics.get('JSHeapUsedSize') ?? 0;
  const jsHeapSizeTotal = metrics.get('JSHeapTotalSize') ?? 0;

  if (jsHeapSizeUsed === 0 && jsHeapSizeTotal === 0) {
    return null;
  }

  return {
    jsHeapSizeUsed,
    jsHeapSizeTotal,
  };
}

function isCDPPageLike(value: unknown): value is CDPPageLike {
  return isRecord(value) && typeof value['createCDPSession'] === 'function';
}

function isCDPSessionLike(value: unknown): value is CDPSessionLike {
  return (
    isRecord(value) && typeof value['send'] === 'function' && typeof value['detach'] === 'function'
  );
}

function readRemoteVerification(response: Record<string, unknown>): RemoteObjectVerification {
  const remote = isRecord(response['result']) ? response['result'] : null;
  const exception = isRecord(response['exceptionDetails'])
    ? String(response['exceptionDetails']['text'] ?? 'console reference failed')
    : null;
  return {
    verified: exception === null && remote !== null && remote['type'] !== 'undefined',
    ...(exception !== null ? { error: exception } : {}),
    ...(remote !== null
      ? {
          type: typeof remote['type'] === 'string' ? remote['type'] : null,
          className: typeof remote['className'] === 'string' ? remote['className'] : null,
          description: typeof remote['description'] === 'string' ? remote['description'] : null,
        }
      : {}),
  };
}

/**
 * CDP wrapper for V8 HeapProfiler operations.
 *
 * Provides heap snapshot capture, object inspection, and usage stats
 * via the Chrome DevTools Protocol HeapProfiler domain.
 */
export class V8InspectorClient {
  private readonly getPage?: () => Promise<unknown>;
  private session: CDPSessionLike | null = null;
  private sessionPage: unknown = null;
  private disconnectedListener: (() => void) | null = null;
  private heapProfilerEnabled = false;

  constructor(getPage?: () => Promise<unknown>) {
    this.getPage = getPage;
  }

  /**
   * Enable the HeapProfiler domain via CDP on the active page session.
   * Must be called before any heap profiling operations.
   */
  async enableHeapProfiler(): Promise<void> {
    const session = await this.createSession();
    if (!session) {
      throw new Error('V8InspectorClient: cannot create CDP session');
    }
    await session.send('HeapProfiler.enable');
    this.heapProfilerEnabled = true;
  }

  /**
   * Ensure an active CDP session exists for the current page and has
   * `HeapProfiler` enabled, rebuilding automatically after session disconnect
   * or page switch.
   *
   * @param errorLabel - Operation label used in thrown error messages.
   * @returns Ready `CDPSessionLike` with `HeapProfiler` enabled.
   */
  private async ensureHeapProfilerSession(errorLabel: string): Promise<CDPSessionLike> {
    const session = await this.createSession();
    if (!session) {
      throw new Error('V8InspectorClient: cannot create CDP session');
    }
    if (!this.heapProfilerEnabled) {
      await this.enableHeapProfiler();
    }
    if (!this.session) {
      throw new Error(`V8InspectorClient: session not available for ${errorLabel}`);
    }
    return this.session;
  }

  /**
   * Take a heap snapshot and collect all chunks via the HeapProfiler.addHeapSnapshotChunk event.
   *
   * @param onChunk - Callback invoked for each snapshot chunk received.
   * @returns Total size of the snapshot in bytes.
   */
  async takeHeapSnapshot(onChunk?: (chunk: string) => void): Promise<number> {
    const session = await this.ensureHeapProfilerSession('heap snapshot');

    return new Promise<number>((resolve, reject) => {
      const chunks: string[] = [];
      let totalSize = 0;

      const chunkHandler = (data: unknown) => {
        const chunk = (data as HeapSnapshotChunkEvent | null)?.chunk;
        if (typeof chunk === 'string') {
          chunks.push(chunk);
          totalSize += Buffer.byteLength(chunk, 'utf8');
          onChunk?.(chunk);
        }
      };

      session.on('HeapProfiler.addHeapSnapshotChunk', chunkHandler);

      session
        .send('HeapProfiler.takeHeapSnapshot', {
          reportProgress: false,
        })
        .then(() => {
          session.off('HeapProfiler.addHeapSnapshotChunk', chunkHandler);
          resolve(totalSize);
        })
        .catch((error: unknown) => {
          session.off('HeapProfiler.addHeapSnapshotChunk', chunkHandler);
          reject(error);
        });
    });
  }

  /**
   * Retrieve a heap object by its object ID.
   *
   * @param objectId - Heap snapshot object identifier (e.g. "1:1234").
   * @returns The object's properties and metadata.
   */
  async getObjectByObjectId(objectId: string): Promise<Record<string, unknown> | null> {
    const session = await this.createSession();
    if (!session) {
      return null;
    }

    try {
      const response = await session.send<RuntimeGetPropertiesResponse>('Runtime.getProperties', {
        objectId,
        ownProperties: true,
        accessorPropertiesOnly: false,
        generatePreview: true,
      });
      if (Array.isArray(response.result)) {
        return {
          kind: 'runtime-object',
          properties: response.result,
          internalProperties: Array.isArray(response.internalProperties)
            ? response.internalProperties
            : [],
          privateProperties: Array.isArray(response.privateProperties)
            ? response.privateProperties
            : [],
          ...(response.exceptionDetails ? { exceptionDetails: response.exceptionDetails } : {}),
        };
      }
    } catch {
      // Fall through to graceful null below.
    }

    return this.getObjectByHeapObjectIdInSession(session, objectId);
  }

  private async getObjectByHeapObjectIdInSession(
    session: CDPSessionLike,
    heapObjectId: string,
  ): Promise<Record<string, unknown> | null> {
    try {
      return await session.send<Record<string, unknown>>('HeapProfiler.getObjectByHeapObjectId', {
        objectId: heapObjectId,
      });
    } catch {
      return null;
    }
  }

  /**
   * Get current V8 heap usage statistics.
   *
   * @returns Object with jsHeapSizeUsed, jsHeapSizeTotal, jsHeapSizeLimit.
   */
  async getHeapUsage(): Promise<HeapProfilerStats> {
    const session = await this.ensureHeapProfilerSession('heap usage');

    let heapUsage: HeapProfilerStats | null = null;

    try {
      const runtimeUsage = await session.send<Record<string, unknown>>('Runtime.getHeapUsage');
      heapUsage = mergeHeapUsage(heapUsage, parseHeapUsage(runtimeUsage));
    } catch {
      // Continue through compatibility fallbacks below.
    }

    try {
      const profilerUsage = await session.send<Record<string, unknown>>(
        'HeapProfiler.getHeapUsage',
      );
      heapUsage = mergeHeapUsage(heapUsage, parseHeapUsage(profilerUsage));
    } catch {
      // Continue through compatibility fallbacks below.
    }

    try {
      const metrics = await session.send<Record<string, unknown>>('Performance.getMetrics');
      heapUsage = mergeHeapUsage(heapUsage, parsePerformanceMetrics(metrics));
    } catch {
      // Continue through compatibility fallbacks below.
    }

    try {
      const response = await session.send<Record<string, unknown>>('Runtime.evaluate', {
        expression: `
          (() => {
            const m = performance.memory;
            return m
              ? {
                  jsHeapSizeUsed: m.usedJSHeapSize,
                  jsHeapSizeTotal: m.totalJSHeapSize,
                  jsHeapSizeLimit: m.jsHeapSizeLimit
                }
              : null;
          })()
        `,
        returnByValue: true,
      });
      heapUsage = mergeHeapUsage(heapUsage, parseHeapUsage(response));
    } catch {
      // intentional fallthrough
    }

    if (!heapUsage) {
      throw new Error('V8InspectorClient: heap usage metrics unavailable');
    }

    return heapUsage;
  }

  /**
   * Map a live Runtime objectId to its heap-snapshot object id.
   *
   * HeapProfiler.getHeapObjectId is the native V8 bridge between the Runtime
   * object graph and the snapshot graph; the reverse direction already exists
   * in getObjectByObjectId.
   */
  async getHeapObjectId(objectId: string): Promise<string | null> {
    const session = await this.createSession();
    if (!session) return null;
    const trackingStarted = await this.beginHeapTracking(session);
    try {
      return await this.mapHeapObjectId(session, objectId);
    } finally {
      await this.endHeapTracking(session, trackingStarted);
    }
  }

  /**
   * Evaluate an expression in the current page, then map the resulting Runtime
   * object to a heap-snapshot id in the same CDP session. Runtime object ids are
   * session-scoped in Chrome, so an id produced by a different MCP browser tool
   * cannot be passed to getHeapObjectId directly.
   *
   * @param expression - JavaScript expression evaluated in the target page.
   * @param inspect - Whether to also fetch heap object details via `getObjectByHeapObjectId`.
   * @returns Mapped Runtime and HeapSnapshot object identifiers, or `null` on failure.
   */
  async getHeapObjectIdFromExpression(
    expression: string,
    inspect = false,
  ): Promise<{
    runtimeObjectId: string;
    heapSnapshotObjectId: string;
    objectData?: Record<string, unknown>;
  } | null> {
    const session = await this.createSession();
    if (!session) return null;

    const trackingStarted = await this.beginHeapTracking(session);
    try {
      const runtimeObjectId = await this.evaluateObjectId(session, expression);
      if (!runtimeObjectId) return null;
      const heapSnapshotObjectId = await this.mapHeapObjectId(session, runtimeObjectId);
      if (!heapSnapshotObjectId) return null;
      const objectData = inspect
        ? await this.getObjectByHeapObjectIdInSession(session, heapSnapshotObjectId)
        : undefined;
      return {
        runtimeObjectId,
        heapSnapshotObjectId,
        ...(objectData ? { objectData } : {}),
      };
    } finally {
      await this.endHeapTracking(session, trackingStarted);
    }
  }

  /**
   * Enable `HeapProfiler` and start lightweight heap-object tracking without
   * tearing down the shared domain on completion.
   *
   * @param session - Active CDP session.
   * @returns `true` if `HeapProfiler.startTrackingHeapObjects` succeeded.
   */
  private async beginHeapTracking(session: CDPSessionLike): Promise<boolean> {
    try {
      if (!(session === this.session && this.heapProfilerEnabled)) {
        await session.send('HeapProfiler.enable');
        if (session === this.session) {
          this.heapProfilerEnabled = true;
        }
      }
      // Object ids are only populated while heap-object tracking is active or
      // immediately after a snapshot. Without this, getHeapObjectId returns 0
      // for live objects in a fresh CDP session.
      await session.send('HeapProfiler.startTrackingHeapObjects', { trackAllocations: false });
      return true;
    } catch {
      // Some CDP targets allow getHeapObjectId without an explicit enable.
      return false;
    }
  }

  /**
   * Stop heap-object tracking started by `beginHeapTracking` without disabling
   * the shared `HeapProfiler` domain on `this.session`.
   *
   * @param session - Active CDP session.
   * @param trackingStarted - Whether `startTrackingHeapObjects` succeeded.
   */
  private async endHeapTracking(session: CDPSessionLike, trackingStarted: boolean): Promise<void> {
    if (!trackingStarted) {
      return;
    }
    try {
      await session.send('HeapProfiler.stopTrackingHeapObjects', { reportProgress: false });
    } catch {
      // Best-effort tracking teardown while keeping HeapProfiler domain alive.
    }
  }

  private async mapHeapObjectId(session: CDPSessionLike, objectId: string): Promise<string | null> {
    try {
      const response = await session.send<Record<string, unknown>>('HeapProfiler.getHeapObjectId', {
        objectId,
      });
      const heapObjectId = response.heapSnapshotObjectId;
      return typeof heapObjectId === 'string' && heapObjectId.length > 0 && heapObjectId !== '0'
        ? heapObjectId
        : null;
    } catch {
      return null;
    }
  }

  private async evaluateObjectId(
    session: CDPSessionLike,
    expression: string,
  ): Promise<string | null> {
    try {
      const response = await session.send<Record<string, unknown>>('Runtime.evaluate', {
        expression,
        returnByValue: false,
        awaitPromise: true,
      });
      if (isRecord(response['exceptionDetails'])) return null;
      const result = response['result'];
      if (!isRecord(result)) return null;
      const objectId = result['objectId'];
      return typeof objectId === 'string' && objectId.length > 0 ? objectId : null;
    } catch {
      return null;
    }
  }

  /**
   * Make a heap-snapshot object addressable from the console as `$0`.
   *
   * HeapProfiler.addInspectedHeapObject accepts the heap object id returned by
   * getHeapObjectId (not a Runtime objectId). The CDP command only acknowledges
   * registration, so this method also evaluates `$0` with the command-line
   * API in the same session; that proves the console reference resolves and
   * returns its RemoteObject description.
   */
  async addInspectedHeapObject(
    heapObjectId?: string,
    expression?: string,
    globalName?: string,
  ): Promise<AddInspectedHeapObjectResult> {
    const session = await this.createSession();
    if (!session) return { added: false, error: 'no CDP session' };

    const trackingStarted = await this.beginHeapTracking(session);
    try {
      const result = await this.addInspectedHeapObjectInSession(session, heapObjectId, expression);
      if (!result.added || globalName === undefined || globalName.length === 0) {
        return result;
      }

      const sameSession = await this.assignGlobalHandle(session, globalName);
      const freshSession = sameSession.verified
        ? await this.verifyGlobalHandleInFreshSession(globalName)
        : { verified: false, error: 'global assignment failed' };
      return {
        ...result,
        globalHandle: {
          name: globalName,
          assigned: sameSession.verified,
          sameSession,
          freshSession,
          ...(sameSession.error !== undefined ? { error: sameSession.error } : {}),
        },
      };
    } finally {
      await this.endHeapTracking(session, trackingStarted);
    }
  }

  private async addInspectedHeapObjectInSession(
    session: CDPSessionLike,
    heapObjectId?: string,
    expression?: string,
  ): Promise<AddInspectedHeapObjectResult> {
    let targetHeapObjectId = heapObjectId;
    if (expression !== undefined && expression.trim().length > 0) {
      const runtimeObjectId = await this.evaluateObjectId(session, expression);
      if (!runtimeObjectId) {
        return { added: false, error: 'expression did not evaluate to an object' };
      }
      const mapped = await this.mapHeapObjectId(session, runtimeObjectId);
      if (!mapped) {
        return { added: false, error: 'could not map the expression result to a heap object id' };
      }
      targetHeapObjectId = mapped;
    }

    if (!targetHeapObjectId) {
      return { added: false, error: 'heapObjectId or expression is required' };
    }

    try {
      await session.send('HeapProfiler.addInspectedHeapObject', {
        heapObjectId: targetHeapObjectId,
      });
    } catch (error) {
      return { added: false, error: error instanceof Error ? error.message : String(error) };
    }

    const verification = await this.evaluateRemoteObject(session, '$0', true);
    return {
      added: true,
      heapObjectId: targetHeapObjectId,
      verification,
    };
  }

  private async evaluateRemoteObject(
    session: CDPSessionLike,
    expression: string,
    includeCommandLineAPI: boolean,
  ): Promise<RemoteObjectVerification> {
    try {
      const response = await session.send<Record<string, unknown>>('Runtime.evaluate', {
        expression,
        includeCommandLineAPI,
        returnByValue: false,
        generatePreview: true,
      });
      return readRemoteVerification(response);
    } catch (error) {
      return {
        verified: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Bind the current `$0` inspected object to `globalThis[globalName]` in the
   * profiling session. A global is visible from every later session on the
   * page, unlike `$0` which is command-line-API state of one CDP session.
   */
  private async assignGlobalHandle(
    session: CDPSessionLike,
    globalName: string,
  ): Promise<RemoteObjectVerification> {
    const literal = JSON.stringify(globalName);
    return this.evaluateRemoteObject(
      session,
      `globalThis[${literal}] = $0; globalThis[${literal}]`,
      true,
    );
  }

  /** Verify the global handle from a brand-new CDP session on the same page. */
  private async verifyGlobalHandleInFreshSession(
    globalName: string,
  ): Promise<RemoteObjectVerification> {
    if (!this.getPage) {
      return { verified: false, error: 'no page available for cross-session verification' };
    }
    let session: CDPSessionLike | null = null;
    try {
      const page = await this.getPage();
      if (!isCDPPageLike(page)) {
        return { verified: false, error: 'page does not support CDP sessions' };
      }
      const created = await page.createCDPSession();
      if (!isCDPSessionLike(created)) {
        return { verified: false, error: 'could not create a fresh CDP session' };
      }
      session = created;
      return await this.evaluateRemoteObject(
        session,
        `globalThis[${JSON.stringify(globalName)}]`,
        false,
      );
    } catch (error) {
      return {
        verified: false,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      await session?.detach().catch(() => undefined);
    }
  }

  /**
   * Run V8's native garbage collector through HeapProfiler.collectGarbage.
   * Useful before a baseline heap snapshot to remove floating garbage.
   */
  async collectGarbage(): Promise<boolean> {
    const session = await this.createSession();
    if (!session) return false;

    try {
      await session.send('HeapProfiler.enable');
      if (session === this.session) {
        this.heapProfilerEnabled = true;
      }
      await session.send('HeapProfiler.collectGarbage');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Detach the underlying CDP session and release resources.
   */
  async dispose(): Promise<void> {
    const current = this.session;
    const listener = this.disconnectedListener;
    this.session = null;
    this.sessionPage = null;
    this.disconnectedListener = null;
    this.heapProfilerEnabled = false;

    if (!current) {
      return;
    }
    if (listener && typeof current.off === 'function') {
      current.off('disconnected', listener);
    }
    await current.detach().catch(() => undefined);
  }

  /**
   * Obtain or rebuild the active CDP session for the current page, automatically
   * invalidating cached state on `'disconnected'` or when `getPage()` switches
   * to a different page instance.
   *
   * @returns Active `CDPSessionLike` or `null` when no CDP page is available.
   */
  private async createSession(): Promise<CDPSessionLike | null> {
    if (!this.getPage) {
      return this.session;
    }
    try {
      const page = await this.getPage();
      if (!isCDPPageLike(page)) {
        await this.dispose();
        return null;
      }
      if (this.session?.detached) await this.dispose();
      if (this.session && this.sessionPage === page) {
        return this.session;
      }
      if (this.session && this.sessionPage !== page) {
        await this.dispose();
      }
      const session = await page.createCDPSession();
      if (!isCDPSessionLike(session)) {
        return null;
      }
      const onDisconnected = (): void => {
        if (this.session === session) {
          if (typeof session.off === 'function') {
            session.off('disconnected', onDisconnected);
          }
          this.session = null;
          this.sessionPage = null;
          this.disconnectedListener = null;
          this.heapProfilerEnabled = false;
        }
      };
      if (typeof session.on === 'function') {
        session.on('disconnected', onDisconnected);
        this.disconnectedListener = onDisconnected;
      }
      this.session = session;
      this.sessionPage = page;
      this.heapProfilerEnabled = false;
      return session;
    } catch {
      await this.dispose();
      return null;
    }
  }
}
