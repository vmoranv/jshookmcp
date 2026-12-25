import { writeFile } from 'node:fs/promises';
import type { TraceDB } from '@modules/trace/TraceDB';
import type { NetworkTraceChunk, NetworkTraceResource } from '@modules/trace/TraceDB.types';
import {
  asFiniteNumber,
  asString,
  createNetworkTraceResource,
  DEFAULT_NETWORK_CAPTURE,
  extractRemoteAddress,
  extractRequestId,
  isObjectRecord,
  isResponseBodyPayload,
  type EventTiming,
} from '@modules/trace/TraceRecorder.internal';
import type {
  CDPSessionLike,
  TraceNetworkCaptureOptions,
} from '@modules/trace/TraceRecorder.types';
import { resolveArtifactPath } from '@utils/artifacts';

interface TraceNetworkCaptureDeps {
  getDb: () => TraceDB | null;
  getCdpSession: () => CDPSessionLike | null;
  trackOperation: (operation: Promise<void>) => void;
}

interface TraceNetworkCaptureCounts {
  networkRequestCount: number;
  networkChunkCount: number;
  networkBodyCount: number;
}

// Locally defined (matches NetworkMonitor's 500-entry cap) — the finished row
// stays readable in SQLite, only the in-memory mirror is bounded.
const MAX_TRACKED_RESOURCES = 500;
const MAX_TRACKED_REQUEST_KEYS = 4096;
const BASE64_PADDING_CHAR_CODE = 61; // '='

/**
 * Compute decoded byte length of a base64 string in O(1) without allocating a Buffer.
 *
 * @param base64 - Standard base64-encoded payload.
 * @returns Exact decoded byte count for RFC 4648 base64 payloads without whitespace.
 */
function getBase64DecodedByteLength(base64: string): number {
  const len = base64.length;
  if (len === 0) return 0;
  let padding = 0;
  if (base64.charCodeAt(len - 1) === BASE64_PADDING_CHAR_CODE) {
    padding = len >= 2 && base64.charCodeAt(len - 2) === BASE64_PADDING_CHAR_CODE ? 2 : 1;
  }
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

export class TraceNetworkCapture {
  private readonly deps: TraceNetworkCaptureDeps;
  private readonly resources = new Map<string, NetworkTraceResource>();
  /**
   * Request id → number of in-flight async captures (streaming enable /
   * response body). Those resources must stay in `resources` because the
   * async task reads the live object and re-syncs it when it finishes.
   * A refcount, not a Set: streaming and body capture can overlap for the
   * same request.
   */
  private readonly pendingCaptures = new Map<string, number>();
  /**
   * CDP request id → the internal key currently used for it in `resources`
   * plus the number of keys already derived for that id.
   *
   * CDP does NOT give one id per HTTP request. `Network.RequestId` docs:
   * "this does not identify individual HTTP requests that are part of a
   * network request." Redirects reuse the id (crbug 40279701), and Chromium
   * "may reuse the id for different requests as long as these are not
   * overlapping" — "you may get more than one event with the same id through
   * the time span of tracing session even for unrelated requests"
   * (crbug 40778475). Puppeteer's NetworkEventManager documents the same:
   * "(chains of) redirect requests have the same `requestId` as the original".
   *
   * `network_resources` is keyed on `request_id` alone, so reusing a key
   * would silently overwrite the previous request's row. Instead every new
   * HTTP request derives a fresh key (`<id>#<hop>`), the way Lighthouse
   * derives `${requestId}:redirect`. Keys are never reused, so a persisted
   * row is never clobbered. Only id strings + small ints live here.
   */
  private keysEvicted = false;
  private readonly requestKeys = new Map<string, { key: string; hop: number }>();
  private options: Required<TraceNetworkCaptureOptions> = { ...DEFAULT_NETWORK_CAPTURE };
  private counts: TraceNetworkCaptureCounts = {
    networkRequestCount: 0,
    networkChunkCount: 0,
    networkBodyCount: 0,
  };

  constructor(deps: TraceNetworkCaptureDeps) {
    this.deps = deps;
  }

  configure(options?: TraceNetworkCaptureOptions): Required<TraceNetworkCaptureOptions> {
    this.resources.clear();
    this.pendingCaptures.clear();
    this.requestKeys.clear();
    this.keysEvicted = false;
    this.counts = {
      networkRequestCount: 0,
      networkChunkCount: 0,
      networkBodyCount: 0,
    };
    this.options = {
      ...DEFAULT_NETWORK_CAPTURE,
      ...options,
    };
    return this.getOptions();
  }

  clear(): void {
    this.resources.clear();
    this.pendingCaptures.clear();
    this.requestKeys.clear();
    this.keysEvicted = false;
    this.counts = {
      networkRequestCount: 0,
      networkChunkCount: 0,
      networkBodyCount: 0,
    };
  }

  getOptions(): Required<TraceNetworkCaptureOptions> {
    return { ...this.options };
  }

  getCounts(): TraceNetworkCaptureCounts {
    return { ...this.counts };
  }

  handleEvent(eventName: string, params: unknown, timing: EventTiming): void {
    const requestId = extractRequestId(params);
    if (!requestId) return;

    switch (eventName) {
      case 'Network.requestWillBeSent':
        this.handleRequestWillBeSent(requestId, params, timing);
        return;
      case 'Network.requestServedFromCache':
        this.handleRequestServedFromCache(requestId);
        return;
      case 'Network.responseReceived':
        this.handleResponseReceived(requestId, params, timing);
        return;
      case 'Network.dataReceived':
        this.handleDataReceived(requestId, params, timing);
        return;
      case 'Network.loadingFinished':
        this.handleLoadingFinished(requestId, params, timing);
        return;
      case 'Network.loadingFailed':
        this.handleLoadingFailed(requestId, params, timing);
        return;
      default:
        return;
    }
  }

  /**
   * Handle `Network.requestWillBeSent`, finalizing and persisting any superseded redirect or reused-ID hop
   * so prior hop rows receive `redirectResponse` metadata and `finishedWallTime` for bounded eviction.
   *
   * @param requestId - Raw CDP network request identifier.
   * @param params - CDP `Network.requestWillBeSent` event payload.
   * @param timing - Extracted wall and monotonic timestamps.
   */
  private handleRequestWillBeSent(requestId: string, params: unknown, timing: EventTiming): void {
    const previousTracked = this.requestKeys.get(requestId);
    const redirectResponse =
      isObjectRecord(params) && isObjectRecord(params['redirectResponse'])
        ? params['redirectResponse']
        : null;
    if (previousTracked) {
      this.finalizePreviousHop(previousTracked.key, redirectResponse, timing);
    }

    const key = this.resolveKeyForNewRequest(requestId);
    const resource = this.getOrCreateResource(key, true);
    const request =
      isObjectRecord(params) && isObjectRecord(params['request']) ? params['request'] : null;

    resource.url = request ? asString(request['url']) : resource.url;
    resource.method = request ? asString(request['method']) : resource.method;
    resource.resourceType =
      isObjectRecord(params) && typeof params['type'] === 'string'
        ? (params['type'] as string)
        : resource.resourceType;
    resource.requestHeaders = request
      ? JSON.stringify(request['headers'] ?? {})
      : resource.requestHeaders;
    resource.requestPostData = request ? asString(request['postData']) : resource.requestPostData;
    resource.startedWallTime = timing.wallTime ?? resource.startedWallTime ?? timing.timestamp;
    resource.startedMonotonicTime = timing.monotonicTime ?? resource.startedMonotonicTime;

    this.syncResource(resource);
    this.evictIfOverCap();
  }

  /**
   * Write redirect response fields and completion timestamps onto a superseded hop before deriving `<id>#<hop>`.
   *
   * @param previousKey - Derived storage key of the prior hop.
   * @param redirectResponse - Optional CDP `redirectResponse` payload attached to the next hop.
   * @param timing - Wall and monotonic timing of the redirect transition.
   */
  private finalizePreviousHop(
    previousKey: string,
    redirectResponse: Record<string, unknown> | null,
    timing: EventTiming,
  ): void {
    const previousResource =
      this.resources.get(previousKey) ??
      (redirectResponse ? (this.deps.getDb()?.getNetworkResource(previousKey) ?? null) : null);
    // An already-finished request (which received loadingFinished/loadingFailed) is final
    // and must never have its recorded status clobbered when Chromium later reuses requestId.
    if (!previousResource || previousResource.finishedWallTime !== null) {
      return;
    }

    if (redirectResponse) {
      previousResource.url = previousResource.url ?? asString(redirectResponse['url']);
      previousResource.status =
        previousResource.status ?? asFiniteNumber(redirectResponse['status']);
      previousResource.statusText =
        previousResource.statusText ?? asString(redirectResponse['statusText']);
      if (previousResource.responseHeaders === '{}') {
        previousResource.responseHeaders = JSON.stringify(redirectResponse['headers'] ?? {});
      }
      previousResource.mimeType =
        previousResource.mimeType ?? asString(redirectResponse['mimeType']);
      previousResource.protocol =
        previousResource.protocol ?? asString(redirectResponse['protocol']);
      previousResource.remoteAddress =
        previousResource.remoteAddress ?? extractRemoteAddress(redirectResponse);
      previousResource.fromDiskCache =
        previousResource.fromDiskCache || Boolean(redirectResponse['fromDiskCache']);
      previousResource.fromServiceWorker =
        previousResource.fromServiceWorker || Boolean(redirectResponse['fromServiceWorker']);
      previousResource.responseWallTime =
        previousResource.responseWallTime ?? timing.wallTime ?? timing.timestamp;
      previousResource.responseMonotonicTime =
        previousResource.responseMonotonicTime ?? timing.monotonicTime;
    }

    previousResource.finishedWallTime = timing.wallTime ?? timing.timestamp;
    previousResource.finishedMonotonicTime =
      timing.monotonicTime ?? previousResource.finishedMonotonicTime;

    this.syncResource(previousResource);
  }

  private handleRequestServedFromCache(requestId: string): void {
    const { key, fresh } = this.resolveKey(requestId);
    const resource = this.getOrCreateResource(key, fresh);
    resource.fromDiskCache = true;
    this.syncResource(resource);
  }

  private handleResponseReceived(requestId: string, params: unknown, timing: EventTiming): void {
    const { key, fresh } = this.resolveKey(requestId);
    const resource = this.getOrCreateResource(key, fresh);
    const response =
      isObjectRecord(params) && isObjectRecord(params['response']) ? params['response'] : null;

    resource.url = response ? (asString(response['url']) ?? resource.url) : resource.url;
    resource.status = response ? asFiniteNumber(response['status']) : resource.status;
    resource.statusText = response ? asString(response['statusText']) : resource.statusText;
    resource.responseHeaders = response
      ? JSON.stringify(response['headers'] ?? {})
      : resource.responseHeaders;
    resource.mimeType = response ? asString(response['mimeType']) : resource.mimeType;
    resource.protocol = response ? asString(response['protocol']) : resource.protocol;
    resource.remoteAddress = response ? extractRemoteAddress(response) : resource.remoteAddress;
    resource.fromDiskCache = response ? Boolean(response['fromDiskCache']) : resource.fromDiskCache;
    resource.fromServiceWorker = response
      ? Boolean(response['fromServiceWorker'])
      : resource.fromServiceWorker;
    resource.responseWallTime = timing.wallTime ?? resource.responseWallTime ?? timing.timestamp;
    resource.responseMonotonicTime = timing.monotonicTime ?? resource.responseMonotonicTime;

    this.syncResource(resource);

    if (this.options.streamResponseChunks && resource.streamingSupported === null) {
      // Retain before tracking: eviction must not drop a resource an in-flight
      // async capture still reads and re-syncs.
      this.retainCapture(key);
      this.deps.trackOperation(
        this.enableStreamingForRequest(requestId, key).finally(() => this.releaseCapture(key)),
      );
    }
  }

  private handleDataReceived(requestId: string, params: unknown, timing: EventTiming): void {
    const { key, fresh } = this.resolveKey(requestId);
    const resource = this.getOrCreateResource(key, fresh);
    const payload = isObjectRecord(params) ? params : null;
    const dataLength = payload ? (asFiniteNumber(payload['dataLength']) ?? 0) : 0;
    const encodedDataLength = payload ? (asFiniteNumber(payload['encodedDataLength']) ?? 0) : 0;
    const rawChunk = payload ? asString(payload['data']) : null;

    resource.receivedDataLength += dataLength;
    resource.receivedEncodedDataLength += encodedDataLength;
    resource.chunkCount += 1;

    const allowChunkData = resource.receivedDataLength <= this.options.maxBodyBytes;
    const chunk: NetworkTraceChunk = {
      requestId: key,
      sequence: resource.chunkCount,
      timestamp: timing.timestamp,
      monotonicTime: timing.monotonicTime,
      dataLength,
      encodedDataLength,
      chunkData: allowChunkData ? rawChunk : null,
      chunkIsBase64: rawChunk !== null,
    };

    try {
      this.deps.getDb()?.insertNetworkChunk(chunk);
      this.counts.networkChunkCount++;
    } catch {
      // Swallow recording errors
    }

    // No syncResource here: a 50 MB download emits hundreds of dataReceived
    // events and a 36-column upsert per event is pure overhead. The counters
    // are already accumulated on `resource` in memory, and the next
    // responseReceived / loadingFinished / loadingFailed / async-capture
    // upsert writes the same final values.
  }

  private handleLoadingFinished(requestId: string, params: unknown, timing: EventTiming): void {
    const { key, fresh } = this.resolveKey(requestId);
    const resource = this.getOrCreateResource(key, fresh);
    resource.finishedWallTime = timing.wallTime ?? timing.timestamp;
    resource.finishedMonotonicTime = timing.monotonicTime ?? resource.finishedMonotonicTime;
    if (isObjectRecord(params)) {
      resource.encodedDataLength =
        asFiniteNumber(params['encodedDataLength']) ?? resource.encodedDataLength;
    }
    this.syncResource(resource);

    if (this.options.recordResponseBodies) {
      this.retainCapture(key);
      this.deps.trackOperation(
        this.captureResponseBody(requestId, key).finally(() => this.releaseCapture(key)),
      );
      return;
    }

    this.evictIfOverCap();
  }

  private handleLoadingFailed(requestId: string, params: unknown, timing: EventTiming): void {
    const { key, fresh } = this.resolveKey(requestId);
    const resource = this.getOrCreateResource(key, fresh);
    resource.finishedWallTime = timing.wallTime ?? timing.timestamp;
    resource.finishedMonotonicTime = timing.monotonicTime ?? resource.finishedMonotonicTime;
    resource.failed = true;
    resource.errorText = isObjectRecord(params) ? asString(params['errorText']) : null;
    this.syncResource(resource);
    this.evictIfOverCap();
  }

  /**
   * Bound the in-memory resource mirror. Every finished resource has already
   * been upserted into `network_resources`, and every trace reader
   * (trace_query / trace_export / trace_diff / PerfettoEncoder) reads it back
   * from SQLite, never from this Map — so dropping the mirror only frees RAM.
   * Resources with an in-flight async capture are kept: those tasks hold a
   * reference to the live object and re-sync it when they settle.
   */
  private evictIfOverCap(): void {
    while (this.resources.size > MAX_TRACKED_RESOURCES) {
      let evicted = false;
      for (const [key, resource] of this.resources) {
        if (this.pendingCaptures.has(key)) continue;
        if (resource.finishedWallTime === null) continue;
        this.resources.delete(key);
        evicted = true;
        break;
      }
      if (evicted) continue;

      // Fallback when more than MAX_TRACKED_RESOURCES unfinished requests accumulate
      // without terminal events: persist and evict the oldest non-pending entry.
      for (const [key, resource] of this.resources) {
        if (this.pendingCaptures.has(key)) continue;
        this.syncResource(resource);
        this.resources.delete(key);
        evicted = true;
        break;
      }
      if (!evicted) return;
    }
  }

  private async enableStreamingForRequest(requestId: string, key: string): Promise<void> {
    const cdpSession = this.deps.getCdpSession();
    const db = this.deps.getDb();
    if (!cdpSession || !db || !this.options.streamResponseChunks) return;

    const resource = this.resources.get(key);
    if (!resource || resource.streamingSupported !== null) {
      return;
    }

    try {
      const result = await cdpSession.send('Network.streamResourceContent', { requestId });
      resource.streamingEnabled = true;
      resource.streamingSupported = true;
      resource.streamingError = null;

      if (isObjectRecord(result)) {
        const bufferedData = asString(result['bufferedData']);
        if (bufferedData) {
          const dataLength = getBase64DecodedByteLength(bufferedData);
          const bufferedChunk: NetworkTraceChunk = {
            requestId: key,
            sequence: resource.chunkCount + 1,
            timestamp: Date.now(),
            monotonicTime: resource.responseMonotonicTime,
            dataLength,
            encodedDataLength: dataLength,
            chunkData:
              resource.receivedDataLength + dataLength <= this.options.maxBodyBytes
                ? bufferedData
                : null,
            chunkIsBase64: true,
          };
          resource.chunkCount += 1;
          resource.receivedDataLength += dataLength;
          resource.receivedEncodedDataLength += dataLength;
          db.insertNetworkChunk(bufferedChunk);
          this.counts.networkChunkCount++;
        }
      }
    } catch (error) {
      resource.streamingEnabled = false;
      resource.streamingSupported = false;
      resource.streamingError = error instanceof Error ? error.message : String(error);
    } finally {
      this.syncResource(resource);
    }
  }

  private async captureResponseBody(requestId: string, key: string): Promise<void> {
    const cdpSession = this.deps.getCdpSession();
    if (!cdpSession || !this.deps.getDb() || !this.options.recordResponseBodies) return;

    const resource = this.resources.get(key);
    if (!resource) return;

    try {
      const rawResult = await cdpSession.send('Network.getResponseBody', { requestId });
      if (!isResponseBodyPayload(rawResult)) {
        return;
      }

      resource.bodyBase64Encoded = rawResult.base64Encoded;
      resource.bodySize = rawResult.base64Encoded
        ? getBase64DecodedByteLength(rawResult.body)
        : Buffer.byteLength(rawResult.body, 'utf8');
      resource.bodyTruncated = resource.bodySize > this.options.maxBodyBytes;

      if (resource.bodyTruncated) {
        resource.bodyCaptureState = 'truncated';
        // Copy through Buffer to sever V8 SlicedString retention of multi-MB rawResult.body
        resource.bodyInline = Buffer.from(
          rawResult.body.slice(0, this.options.inlineBodyBytes),
          'utf-8',
        ).toString('utf-8');
        resource.bodyArtifactPath = null;
        resource.bodyError = `Body exceeded configured maxBodyBytes (${this.options.maxBodyBytes})`;
      } else if (resource.bodySize <= this.options.inlineBodyBytes) {
        resource.bodyCaptureState = 'inline';
        resource.bodyInline = rawResult.body;
        resource.bodyArtifactPath = null;
        resource.bodyError = null;
      } else {
        const ext = rawResult.base64Encoded ? 'b64' : 'txt';
        const { absolutePath } = await resolveArtifactPath({
          category: 'traces',
          toolName: 'trace_body',
          target: key.slice(0, 32),
          ext,
        });
        await writeFile(absolutePath, rawResult.body, 'utf8');
        resource.bodyCaptureState = 'artifact';
        resource.bodyInline = null;
        resource.bodyArtifactPath = absolutePath;
        resource.bodyError = null;
      }

      this.counts.networkBodyCount++;
    } catch (error) {
      resource.bodyCaptureState =
        resource.bodyCaptureState === 'none' ? 'error' : resource.bodyCaptureState;
      resource.bodyError = error instanceof Error ? error.message : String(error);
    } finally {
      this.syncResource(resource);
    }
  }

  private retainCapture(key: string): void {
    this.pendingCaptures.set(key, (this.pendingCaptures.get(key) ?? 0) + 1);
  }

  private releaseCapture(key: string): void {
    const remaining = (this.pendingCaptures.get(key) ?? 0) - 1;
    if (remaining > 0) {
      this.pendingCaptures.set(key, remaining);
      return;
    }
    this.pendingCaptures.delete(key);
    this.evictIfOverCap();
  }

  private resolveKey(requestId: string): { key: string; fresh: boolean } {
    const tracked = this.requestKeys.get(requestId);
    if (tracked) {
      // Refresh LRU position so active request IDs are retained over retired ones
      this.requestKeys.delete(requestId);
      this.requestKeys.set(requestId, tracked);
      return { key: tracked.key, fresh: false };
    }
    return { key: this.deriveNextKey(requestId), fresh: true };
  }

  /**
   * CDP emits exactly one `requestWillBeSent` per HTTP request; a second one
   * for the same id is the next redirect hop or an unrelated request that
   * Chromium reused the id for. Either way it is a new HTTP request and must
   * not inherit the previous row, so it always derives a fresh key (Lighthouse
   * does the same with `${requestId}:redirect`). The previous hop keeps its own
   * key and its own persisted row.
   */
  private resolveKeyForNewRequest(requestId: string): string {
    return this.deriveNextKey(requestId);
  }

  private deriveNextKey(requestId: string): string {
    const tracked = this.requestKeys.get(requestId);
    let hop = tracked ? tracked.hop + 1 : 0;
    // A retired ID may have fallen out of the LRU while its rows still exist.
    if (!tracked && this.keysEvicted) {
      const db = this.deps.getDb();
      while (true) {
        const candidate = hop === 0 ? requestId : `${requestId}#${hop}`;
        if (!this.resources.has(candidate) && !db?.getNetworkResource(candidate)) break;
        hop++;
      }
    }
    const key = hop === 0 ? requestId : `${requestId}#${hop}`;
    if (tracked) {
      this.requestKeys.delete(requestId);
    }
    this.requestKeys.set(requestId, { key, hop });
    this.evictRequestKeysIfOverCap();
    return key;
  }

  /**
   * Bound `requestKeys` to `MAX_TRACKED_REQUEST_KEYS` using FIFO/LRU eviction,
   * skipping entries whose derived key still has an active async body/stream capture.
   */
  private evictRequestKeysIfOverCap(): void {
    while (this.requestKeys.size > MAX_TRACKED_REQUEST_KEYS) {
      this.keysEvicted = true;
      let evicted = false;
      for (const [rawId, entry] of this.requestKeys) {
        if (this.pendingCaptures.has(entry.key)) continue;
        this.requestKeys.delete(rawId);
        evicted = true;
        break;
      }
      if (evicted) continue;

      const oldestKey = this.requestKeys.keys().next().value as string | undefined;
      if (oldestKey === undefined) return;
      this.requestKeys.delete(oldestKey);
    }
  }

  private getOrCreateResource(key: string, fresh: boolean): NetworkTraceResource {
    const existing = this.resources.get(key);
    if (existing) {
      return existing;
    }

    if (!fresh) {
      // Same HTTP request, evicted from the in-memory mirror. Restoring its own
      // row is safe precisely because the key is never reused for another
      // request — it keeps the stored counters and chunk sequence intact.
      const persisted = this.deps.getDb()?.getNetworkResource(key);
      if (persisted) {
        this.resources.set(key, persisted);
        return persisted;
      }
    }

    const created = createNetworkTraceResource(key);
    this.resources.set(key, created);
    this.counts.networkRequestCount++;
    return created;
  }

  private syncResource(resource: NetworkTraceResource): void {
    try {
      this.deps.getDb()?.upsertNetworkResource(resource);
    } catch {
      // Swallow recording errors
    }
  }
}
