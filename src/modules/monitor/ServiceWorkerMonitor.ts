/**
 * Service-worker / dedicated-worker targeting.
 *
 * A page target cannot make `Runtime.evaluate` calls against a worker's own
 * execution context, so worker inspection goes through flat CDP sessions
 * created with `Target.attachToTarget`. The monitor owns one browser-level
 * parent session per page, attaches once per worker, and keeps bounded
 * console/network buffers that outlive individual tool calls.
 */

import { ToolError } from '@errors/ToolError';
import type { CDPSessionLike } from '@modules/browser/CDPSessionLike';
import {
  attachToFlatTarget,
  detachFromFlatTarget,
  type FlatSessionParentLike,
} from '@modules/browser/flat-target-session';

/** Maximum entries retained per worker for console and network buffers. */
export const SERVICE_WORKER_BUFFER_LIMIT = 500;

/** Default page size for console/network reads. */
const SERVICE_WORKER_DEFAULT_LIMIT = 100;

const WORKER_TYPES: Readonly<Record<string, true>> = { service_worker: true, worker: true };

/** Page surface the monitor needs: the devtools page wrapper or a raw Puppeteer page. */
export interface ServiceWorkerPageLike {
  readonly raw?: unknown;
  browser?(): PuppeteerBrowserLike;
  once?(event: 'close', listener: () => void): unknown;
  off?(event: 'close', listener: () => void): unknown;
  removeListener?(event: 'close', listener: () => void): unknown;
}

export interface ServiceWorkerTargetInfo {
  /** Stable per-monitor handle (`sw-1`, `sw-2`, …). */
  id: string;
  /** CDP target id. */
  targetId: string;
  type: string;
  url: string;
  title: string;
}

export interface ServiceWorkerConsoleEntry {
  type: string;
  text: string;
  /** Milliseconds since the epoch. */
  timestamp: number;
  url?: string;
  lineNumber?: number;
}

export interface ServiceWorkerNetworkEntry {
  requestId: string;
  url: string;
  method: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  /** Milliseconds since the epoch. */
  startedAt: number;
  /** Milliseconds since the epoch, once the request finished. */
  finishedAt?: number;
  encodedDataLength?: number;
  failed?: string;
}

export interface ServiceWorkerConsoleOptions {
  readonly limit?: number;
  readonly types?: readonly string[];
}

export interface ServiceWorkerNetworkOptions {
  readonly limit?: number;
  readonly url?: string;
}

export interface ServiceWorkerEvaluateOptions {
  readonly timeoutMs?: number;
}

interface AttachedWorker {
  readonly session: CDPSessionLike;
  readonly listeners: Array<readonly [string, (payload: unknown) => void]>;
}

interface TargetRecord {
  info: ServiceWorkerTargetInfo;
  attached?: AttachedWorker;
}

interface PuppeteerTargetLike {
  createCDPSession(): Promise<CDPSessionLike>;
}

interface PuppeteerBrowserLike {
  target(): PuppeteerTargetLike;
}

interface PuppeteerPageLike {
  browser?(): PuppeteerBrowserLike;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function readString(value: unknown, key: string): string | undefined {
  const candidate = asRecord(value)[key];
  return typeof candidate === 'string' ? candidate : undefined;
}

function readNumber(value: unknown, key: string): number | undefined {
  const candidate = asRecord(value)[key];
  return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** CDP timestamps arrive in seconds (Log/Network) or milliseconds (Runtime). */
function toEpochMillis(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return Date.now();
  return value < 1e12 ? value * 1000 : value;
}

function isUnavailable(error: unknown): boolean {
  return /session (?:closed|detached|not found)|target (?:closed|detached|not found)|not attached|no session|wasn't found|does not exist/i.test(
    errorMessage(error),
  );
}

function runtimeFailure(method: string, error: unknown): ToolError {
  return new ToolError('RUNTIME', `CDP ${method} failed: ${errorMessage(error)}`, {
    cause: error instanceof Error ? error : undefined,
    details: { method },
  });
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return SERVICE_WORKER_DEFAULT_LIMIT;
  return Math.min(SERVICE_WORKER_BUFFER_LIMIT, Math.max(1, Math.floor(limit)));
}

function remoteObjectText(arg: unknown): string {
  const record = asRecord(arg);
  if ('value' in record) {
    const value = record.value;
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }
  const description = readString(record, 'description');
  if (description !== undefined) return description;
  const unserializable = readString(record, 'unserializableValue');
  if (unserializable !== undefined) return unserializable;
  return readString(record, 'type') ?? 'unknown';
}

function exceptionDescription(result: unknown): string | undefined {
  const details = asRecord(asRecord(result).exceptionDetails);
  if (Object.keys(details).length === 0) return undefined;
  return (
    readString(asRecord(details.exception), 'description') ??
    readString(details, 'text') ??
    'JavaScript evaluation threw an exception.'
  );
}

function evaluateValue(response: unknown): unknown {
  const inner = asRecord(asRecord(response).result);
  if ('value' in inner) return inner.value;
  const unserializable = readString(inner, 'unserializableValue');
  if (unserializable !== undefined) return unserializable;
  return null;
}

interface CloseEmitterLike {
  once?(event: 'close', listener: () => void): unknown;
  off?(event: 'close', listener: () => void): unknown;
  removeListener?(event: 'close', listener: () => void): unknown;
}

const monitors = new WeakMap<object, ServiceWorkerMonitor>();

/**
 * Resolve the page EventEmitter surface that fires `'close'` on tab teardown.
 *
 * @param page - Page wrapper or raw Puppeteer page.
 * @returns Close emitter object, or `undefined` when unavailable.
 */
function resolveCloseEmitter(page: ServiceWorkerPageLike): CloseEmitterLike | undefined {
  const rawCandidate = page.raw;
  if (
    rawCandidate !== null &&
    typeof rawCandidate === 'object' &&
    typeof (rawCandidate as CloseEmitterLike).once === 'function'
  ) {
    return rawCandidate as CloseEmitterLike;
  }
  if (typeof page.once === 'function') {
    return page;
  }
  return undefined;
}

/**
 * Return the per-page monitor, creating it on first use.
 *
 * @param page - Target Puppeteer page or wrapper object.
 * @returns Active `ServiceWorkerMonitor` bound to `page`.
 */
export function getServiceWorkerMonitor(page: object): ServiceWorkerMonitor {
  const candidate = page as { raw?: unknown };
  const raw = candidate.raw;
  const key = raw !== null && typeof raw === 'object' ? raw : page;
  let monitor = monitors.get(key);
  if (monitor === undefined || monitor.isDisposed()) {
    monitor = new ServiceWorkerMonitor(page as ServiceWorkerPageLike, () => {
      if (monitors.get(key) === monitor) {
        monitors.delete(key);
      }
    });
    monitors.set(key, monitor);
  }
  return monitor;
}

/** Service workers and dedicated workers attached from one browser target. */
export class ServiceWorkerMonitor {
  private readonly records = new Map<string, TargetRecord>();
  private readonly idsByTarget = new Map<string, string>();
  private readonly consoleBuffers = new Map<string, ServiceWorkerConsoleEntry[]>();
  private readonly networkBuffers = new Map<string, ServiceWorkerNetworkEntry[]>();
  private readonly ensureInFlight = new Map<string, Promise<AttachedWorker>>();
  private readonly page: ServiceWorkerPageLike;
  private readonly closeEmitter: CloseEmitterLike | undefined;
  private readonly onPageCloseHandler: () => void;
  private readonly onDisposedCallback: (() => void) | undefined;
  private parentSession: FlatSessionParentLike | undefined;
  private parentPromise: Promise<FlatSessionParentLike> | undefined;
  private disposed = false;
  private nextId = 1;

  constructor(page: ServiceWorkerPageLike, onDisposed?: () => void) {
    this.page = page;
    this.onDisposedCallback = onDisposed;
    this.closeEmitter = resolveCloseEmitter(page);
    this.onPageCloseHandler = () => {
      void this.dispose();
    };
    this.closeEmitter?.once?.('close', this.onPageCloseHandler);
  }

  /**
   * Check whether this monitor has already been disposed.
   *
   * @returns `true` if `dispose()` has executed.
   */
  isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Unbind all worker CDP listeners, detach worker and parent CDP sessions,
   * and break closure reference cycles so closed pages can be garbage-collected.
   */
  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    if (this.closeEmitter) {
      try {
        if (typeof this.closeEmitter.off === 'function') {
          this.closeEmitter.off('close', this.onPageCloseHandler);
        } else if (typeof this.closeEmitter.removeListener === 'function') {
          this.closeEmitter.removeListener('close', this.onPageCloseHandler);
        }
      } catch {
        // Best-effort listener cleanup during teardown.
      }
    }

    const parent = this.parentSession;
    this.parentSession = undefined;
    this.parentPromise = undefined;
    this.ensureInFlight.clear();

    const attachedSessions: CDPSessionLike[] = [];
    for (const record of this.records.values()) {
      if (record.attached !== undefined) {
        this.unsubscribe(record.attached);
        attachedSessions.push(record.attached.session);
        record.attached = undefined;
      }
    }

    this.records.clear();
    this.idsByTarget.clear();
    this.consoleBuffers.clear();
    this.networkBuffers.clear();
    this.onDisposedCallback?.();

    for (const workerSession of attachedSessions) {
      if (parent !== undefined) {
        await detachFromFlatTarget(parent, workerSession).catch(() => undefined);
      } else if (typeof workerSession.detach === 'function') {
        await workerSession.detach().catch(() => undefined);
      }
    }

    const detachableParent = parent as
      | (FlatSessionParentLike & { detach?: () => Promise<void> })
      | undefined;
    if (detachableParent && typeof detachableParent.detach === 'function') {
      await detachableParent.detach().catch(() => undefined);
    }
  }

  /**
   * List service-worker targets (and dedicated workers when asked), assigning
   * stable ids. Repeated calls reuse the id already assigned to a target.
   */
  async list(includeWorkers = false): Promise<ServiceWorkerTargetInfo[]> {
    const parent = await this.parent();
    let response: unknown;
    try {
      response = await parent.send('Target.getTargets');
    } catch (error) {
      this.invalidateParentIfUnavailable(error);
      throw runtimeFailure('Target.getTargets', error);
    }

    const targets: ServiceWorkerTargetInfo[] = [];
    for (const candidate of asArray(asRecord(response).targetInfos)) {
      const type = readString(candidate, 'type') ?? '';
      if (WORKER_TYPES[type] !== true) continue;
      if (type === 'worker' && !includeWorkers) continue;
      const targetId = readString(candidate, 'targetId');
      if (targetId === undefined || targetId === '') continue;
      targets.push(
        this.recordFor(
          targetId,
          type,
          readString(candidate, 'url') ?? '',
          readString(candidate, 'title') ?? '',
        ).info,
      );
    }
    return targets;
  }

  /** Attach to the worker behind `id` and start capturing its events. */
  async attach(id: string): Promise<ServiceWorkerTargetInfo> {
    await this.ensure(id);
    const record = this.records.get(id);
    if (record === undefined) {
      throw new ToolError('NOT_FOUND', `Unknown service worker id "${id}".`);
    }
    return record.info;
  }

  /**
   * Ensure a single flat CDP session is attached to worker `id`, coalescing
   * concurrent callers through a per-worker single-flight promise.
   *
   * @param id - Monitor-assigned service worker identifier (`sw-1`, etc.).
   * @returns Active `AttachedWorker` record.
   */
  private async ensure(id: string): Promise<AttachedWorker> {
    if (this.disposed) {
      throw new ToolError('PREREQUISITE', 'ServiceWorkerMonitor has been disposed.');
    }
    const existing = this.ensureInFlight.get(id);
    if (existing !== undefined) {
      return existing;
    }
    const pending = this.ensureAttachedWorker(id).finally(() => {
      if (this.ensureInFlight.get(id) === pending) {
        this.ensureInFlight.delete(id);
      }
    });
    this.ensureInFlight.set(id, pending);
    return pending;
  }

  /**
   * Internal implementation of worker target resolution and flat-session attachment.
   *
   * @param id - Monitor-assigned service worker identifier.
   * @returns Active `AttachedWorker` record.
   */
  private async ensureAttachedWorker(id: string): Promise<AttachedWorker> {
    const record = this.records.get(id);
    if (record === undefined) {
      throw new ToolError(
        'NOT_FOUND',
        `Unknown service worker id "${id}"; call this tool with action "list" first.`,
        { details: { serviceWorkerId: id } },
      );
    }

    const target = await this.resolveTarget(id);
    if (record.attached !== undefined) return record.attached;

    const parent = await this.parent();
    let session: CDPSessionLike;
    try {
      session = await attachToFlatTarget(parent, target.targetId);
    } catch (error) {
      throw this.attachFailure(id, target.targetId, error);
    }

    const attached: AttachedWorker = { session, listeners: [] };
    this.subscribe(id, attached);
    try {
      await session.send('Runtime.enable');
      await session.send('Log.enable');
      await session.send('Network.enable');
      if (this.disposed) throw new Error('ServiceWorkerMonitor has been disposed.');
    } catch (error) {
      this.unsubscribe(attached);
      await detachFromFlatTarget(parent, session).catch(() => undefined);
      throw new ToolError(
        'PREREQUISITE',
        `Failed to start monitoring service worker ${id}: ${errorMessage(error)}`,
        { cause: error instanceof Error ? error : undefined, details: { serviceWorkerId: id } },
      );
    }
    record.attached = attached;
    return attached;
  }

  /** Detach from the worker, keeping its id and captured buffers. */
  async detach(id: string): Promise<boolean> {
    const record = this.records.get(id);
    if (record === undefined) {
      throw new ToolError('NOT_FOUND', `Unknown service worker id "${id}".`, {
        details: { serviceWorkerId: id },
      });
    }
    const attached = record.attached;
    if (attached === undefined) return false;

    record.attached = undefined;
    this.unsubscribe(attached);
    const parent = await this.parent().catch(() => undefined);
    if (parent !== undefined) {
      await detachFromFlatTarget(parent, attached.session).catch(() => undefined);
    }
    return true;
  }

  /** Read captured console output, optionally filtered by message type. */
  async console(
    id: string,
    options: ServiceWorkerConsoleOptions = {},
  ): Promise<ServiceWorkerConsoleEntry[]> {
    await this.ensure(id);
    const entries = this.consoleBuffers.get(id) ?? [];
    const types = options.types;
    const filtered =
      types === undefined || types.length === 0
        ? entries
        : entries.filter((entry) => types.includes(entry.type));
    return filtered.slice(-clampLimit(options.limit));
  }

  /** Read captured network activity, optionally filtered by URL substring. */
  async network(
    id: string,
    options: ServiceWorkerNetworkOptions = {},
  ): Promise<ServiceWorkerNetworkEntry[]> {
    await this.ensure(id);
    const entries = this.networkBuffers.get(id) ?? [];
    const needle = options.url?.trim().toLowerCase();
    const filtered =
      needle === undefined || needle === ''
        ? entries
        : entries.filter((entry) => entry.url.toLowerCase().includes(needle));
    return filtered.slice(-clampLimit(options.limit)).map((entry) => ({ ...entry }));
  }

  /** Evaluate an expression in the worker's global scope. */
  async evaluate(
    id: string,
    expression: string,
    options: ServiceWorkerEvaluateOptions = {},
  ): Promise<unknown> {
    const attached = await this.ensure(id);
    let response: unknown;
    try {
      response = await attached.session.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
      });
    } catch (error) {
      if (isUnavailable(error)) {
        await this.dropAttachment(id);
        throw new ToolError(
          'PREREQUISITE',
          `Service worker ${id} is no longer available; run action "list" again.`,
          { cause: error instanceof Error ? error : undefined, details: { serviceWorkerId: id } },
        );
      }
      throw runtimeFailure('Runtime.evaluate', error);
    }

    const exception = exceptionDescription(response);
    if (exception !== undefined) {
      throw new ToolError('RUNTIME', exception, {
        details: { method: 'Runtime.evaluate', serviceWorkerId: id },
      });
    }
    return evaluateValue(response);
  }

  private recordFor(targetId: string, type: string, url: string, title: string): TargetRecord {
    const existingId = this.idsByTarget.get(targetId);
    if (existingId !== undefined) {
      const existing = this.records.get(existingId);
      if (existing !== undefined) {
        existing.info = { ...existing.info, type, url, title };
        return existing;
      }
    }
    const id = `sw-${this.nextId++}`;
    const record: TargetRecord = { info: { id, targetId, type, url, title } };
    this.idsByTarget.set(targetId, id);
    this.records.set(id, record);
    return record;
  }

  /** Re-read the target list so a vanished worker fails with NOT_FOUND. */
  private async resolveTarget(id: string): Promise<ServiceWorkerTargetInfo> {
    const targets = await this.list(true);
    const match = targets.find((target) => target.id === id);
    if (match === undefined) {
      throw new ToolError(
        'NOT_FOUND',
        `Service worker ${id} is no longer available; run action "list" to refresh ids.`,
        { details: { serviceWorkerId: id } },
      );
    }
    return match;
  }

  private attachFailure(id: string, targetId: string, error: unknown): ToolError {
    const message = `Cannot attach to service worker ${id} (target ${targetId}): ${errorMessage(error)}`;
    const code = /not found|no target|does not exist|wasn't found|target closed/i.test(
      errorMessage(error),
    )
      ? 'NOT_FOUND'
      : 'PREREQUISITE';
    return new ToolError(code, message, {
      cause: error instanceof Error ? error : undefined,
      details: { serviceWorkerId: id, targetId },
    });
  }

  private async parent(): Promise<FlatSessionParentLike> {
    if (this.disposed)
      throw new ToolError('PREREQUISITE', 'ServiceWorkerMonitor has been disposed.');
    if (this.parentSession !== undefined) return this.parentSession;
    this.parentPromise ??= this.createParent();
    try {
      const parent = await this.parentPromise;
      this.parentSession = parent;
      return parent;
    } finally {
      this.parentPromise = undefined;
    }
  }

  private async createParent(): Promise<FlatSessionParentLike> {
    const raw = (this.page.raw ?? this.page) as PuppeteerPageLike | null | undefined;
    if (raw === undefined || raw === null || typeof raw.browser !== 'function') {
      throw new ToolError(
        'PREREQUISITE',
        'Service worker inspection needs the underlying Puppeteer page ' +
          '(page.browser().target().createCDPSession()).',
      );
    }

    let session: CDPSessionLike;
    try {
      const target = raw.browser().target();
      if (typeof target.createCDPSession !== 'function') {
        throw new Error('browser target does not expose createCDPSession');
      }
      session = await target.createCDPSession();
    } catch (error) {
      throw new ToolError(
        'PREREQUISITE',
        `Cannot open a browser-target CDP session: ${errorMessage(error)}`,
        { cause: error instanceof Error ? error : undefined },
      );
    }

    if (typeof session.send !== 'function' || typeof session.on !== 'function') {
      throw new ToolError(
        'PREREQUISITE',
        'Service worker inspection needs a CDP session with event subscription support.',
      );
    }
    if (this.disposed) {
      await session.detach?.().catch(() => undefined);
      throw new ToolError('PREREQUISITE', 'ServiceWorkerMonitor has been disposed.');
    }
    return session as FlatSessionParentLike;
  }

  private invalidateParentIfUnavailable(error: unknown): void {
    if (!isUnavailable(error)) return;
    this.parentSession = undefined;
    for (const record of this.records.values()) {
      if (record.attached !== undefined) {
        this.unsubscribe(record.attached);
        record.attached = undefined;
      }
    }
  }

  private async dropAttachment(id: string): Promise<void> {
    const record = this.records.get(id);
    const attached = record?.attached;
    if (record === undefined || attached === undefined) return;
    record.attached = undefined;
    this.unsubscribe(attached);
    const parent = await this.parent().catch(() => undefined);
    if (parent !== undefined) {
      await detachFromFlatTarget(parent, attached.session).catch(() => undefined);
    }
  }

  private subscribe(id: string, attached: AttachedWorker): void {
    const listen = (event: string, listener: (payload: unknown) => void): void => {
      attached.session.on(event, listener);
      attached.listeners.push([event, listener]);
    };

    listen('Runtime.consoleAPICalled', (payload) => this.captureConsoleApi(id, payload));
    listen('Runtime.exceptionThrown', (payload) => this.captureException(id, payload));
    listen('Log.entryAdded', (payload) => this.captureLogEntry(id, payload));
    listen('Network.requestWillBeSent', (payload) => this.captureRequest(id, payload));
    listen('Network.responseReceived', (payload) => this.captureResponse(id, payload));
    listen('Network.loadingFinished', (payload) => this.captureFinished(id, payload));
    listen('Network.loadingFailed', (payload) => this.captureFailed(id, payload));
  }

  private unsubscribe(attached: AttachedWorker): void {
    for (const [event, listener] of attached.listeners) {
      try {
        attached.session.off(event, listener);
      } catch {
        // The worker session is already gone; listener cleanup is best effort.
      }
    }
    attached.listeners.length = 0;
  }

  private consoleBuffer(id: string): ServiceWorkerConsoleEntry[] {
    let buffer = this.consoleBuffers.get(id);
    if (buffer === undefined) {
      buffer = [];
      this.consoleBuffers.set(id, buffer);
    }
    return buffer;
  }

  private networkBuffer(id: string): ServiceWorkerNetworkEntry[] {
    let buffer = this.networkBuffers.get(id);
    if (buffer === undefined) {
      buffer = [];
      this.networkBuffers.set(id, buffer);
    }
    return buffer;
  }

  private pushConsole(id: string, entry: ServiceWorkerConsoleEntry): void {
    const buffer = this.consoleBuffer(id);
    buffer.push(entry);
    while (buffer.length > SERVICE_WORKER_BUFFER_LIMIT) buffer.shift();
  }

  private captureConsoleApi(id: string, payload: unknown): void {
    const record = asRecord(payload);
    const frames = asArray(asRecord(record.stackTrace).callFrames);
    const top = frames[0];
    const text = asArray(record.args).map(remoteObjectText).join(' ');
    const url = readString(top, 'url');
    const lineNumber = readNumber(top, 'lineNumber');
    this.pushConsole(id, {
      type: readString(record, 'type') ?? 'log',
      text,
      timestamp: toEpochMillis(readNumber(record, 'timestamp')),
      ...(url !== undefined && url !== '' ? { url } : {}),
      ...(lineNumber !== undefined ? { lineNumber } : {}),
    });
  }

  private captureException(id: string, payload: unknown): void {
    const details = asRecord(asRecord(payload).exceptionDetails);
    const text =
      readString(asRecord(details.exception), 'description') ??
      readString(details, 'text') ??
      'Uncaught exception';
    const url = readString(details, 'url');
    const lineNumber = readNumber(details, 'lineNumber');
    this.pushConsole(id, {
      type: 'exception',
      text,
      timestamp: toEpochMillis(readNumber(payload, 'timestamp')),
      ...(url !== undefined && url !== '' ? { url } : {}),
      ...(lineNumber !== undefined ? { lineNumber } : {}),
    });
  }

  private captureLogEntry(id: string, payload: unknown): void {
    const entry = asRecord(asRecord(payload).entry);
    const url = readString(entry, 'url');
    const lineNumber = readNumber(entry, 'lineNumber');
    this.pushConsole(id, {
      type: readString(entry, 'level') ?? 'log',
      text: readString(entry, 'text') ?? '',
      timestamp: toEpochMillis(readNumber(entry, 'timestamp')),
      ...(url !== undefined && url !== '' ? { url } : {}),
      ...(lineNumber !== undefined ? { lineNumber } : {}),
    });
  }

  private captureRequest(id: string, payload: unknown): void {
    const record = asRecord(payload);
    const request = asRecord(record.request);
    const resourceType = readString(record, 'type');
    const buffer = this.networkBuffer(id);
    buffer.push({
      requestId: readString(record, 'requestId') ?? '',
      url: readString(request, 'url') ?? '',
      method: readString(request, 'method') ?? 'GET',
      startedAt: toEpochMillis(readNumber(record, 'wallTime')),
      ...(resourceType !== undefined ? { resourceType } : {}),
    });
    while (buffer.length > SERVICE_WORKER_BUFFER_LIMIT) buffer.shift();
  }

  private findRequest(id: string, requestId: string): ServiceWorkerNetworkEntry | undefined {
    const buffer = this.networkBuffer(id);
    for (let index = buffer.length - 1; index >= 0; index -= 1) {
      const entry = buffer[index];
      if (entry?.requestId === requestId) return entry;
    }
    return undefined;
  }

  private captureResponse(id: string, payload: unknown): void {
    const record = asRecord(payload);
    const response = asRecord(record.response);
    const requestId = readString(record, 'requestId') ?? '';
    const entry = this.findRequest(id, requestId);
    if (entry === undefined) return;
    entry.url = readString(response, 'url') ?? entry.url;
    entry.status = readNumber(response, 'status');
    entry.statusText = readString(response, 'statusText');
    entry.mimeType = readString(response, 'mimeType');
    entry.resourceType = readString(record, 'type') ?? entry.resourceType;
  }

  private captureFinished(id: string, payload: unknown): void {
    const record = asRecord(payload);
    const entry = this.findRequest(id, readString(record, 'requestId') ?? '');
    if (entry === undefined) return;
    entry.finishedAt = Date.now();
    entry.encodedDataLength = readNumber(record, 'encodedDataLength');
  }

  private captureFailed(id: string, payload: unknown): void {
    const record = asRecord(payload);
    const entry = this.findRequest(id, readString(record, 'requestId') ?? '');
    if (entry === undefined) return;
    entry.failed = readString(record, 'errorText') ?? 'Request failed';
    entry.finishedAt = Date.now();
  }
}
