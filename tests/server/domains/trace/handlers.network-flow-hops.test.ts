/**
 * Handler-level regression tests for `trace_get_network_flow` redirect hops.
 *
 * `TraceDB.getNetworkResourcesByRequestId` resolves every hop of a bare CDP
 * id; these tests pin the RESPONSE SHAPE the handler builds on top of it:
 * top-level fields stay hop 0, `hops` only appears for a real multi-hop id.
 */

import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TraceToolHandlers } from '@server/domains/trace/handlers';
import { TraceRecorder } from '@modules/trace/TraceRecorder';
import { TraceDB } from '@modules/trace/TraceDB';
import type { NetworkTraceResource } from '@modules/trace/TraceDB.types';
import type { MCPServerContext } from '@server/MCPServer.context';
import { TEST_URLS, withPath } from '@tests/shared/test-urls';

const parseToolResponse = <T>(response: unknown): T => {
  const r = response as { content?: Array<{ text?: string }> };
  return JSON.parse(r?.content?.[0]?.text ?? '{}') as T;
};

function createMockContext(): Partial<MCPServerContext> {
  return {
    eventBus: undefined,
    collector: undefined,
  };
}

function makeResource(requestId: string, status: number, path: string): NetworkTraceResource {
  return {
    requestId,
    url: withPath(TEST_URLS.root, path),
    method: 'GET',
    resourceType: 'Document',
    requestHeaders: '{}',
    requestPostData: null,
    status,
    statusText: String(status),
    responseHeaders: '{}',
    mimeType: 'text/html',
    protocol: 'h2',
    remoteAddress: '127.0.0.1:443',
    fromDiskCache: false,
    fromServiceWorker: false,
    startedWallTime: 1000,
    responseWallTime: 1100,
    finishedWallTime: 1200,
    startedMonotonicTime: 10,
    responseMonotonicTime: 20,
    finishedMonotonicTime: 30,
    encodedDataLength: 0,
    receivedDataLength: 0,
    receivedEncodedDataLength: 0,
    chunkCount: 0,
    streamingEnabled: false,
    streamingSupported: null,
    streamingError: null,
    bodyCaptureState: 'none',
    bodyInline: null,
    bodyArtifactPath: null,
    bodyBase64Encoded: false,
    bodySize: null,
    bodyTruncated: false,
    bodyError: null,
    failed: false,
    errorText: null,
  };
}

interface HopShape {
  requestId: string;
  request: { requestId: string; url: string; status: number };
  body: unknown;
  chunks: { total: number; returned: number; items: unknown[] } | null;
}

interface FlowShape {
  success?: boolean;
  requestId: string;
  request: { requestId: string; url: string; status: number };
  body: unknown;
  chunks: { total: number; returned: number } | null;
  events: Array<{ eventType: string; requestId: string | null }> | null;
  hopCount?: number;
  hops?: HopShape[];
  error?: string;
  code?: string;
}

describe('handleGetTraceNetworkFlow — redirect hops', () => {
  let dbPath = '';
  let db: TraceDB | null = null;

  beforeEach(() => {
    dbPath = join(
      tmpdir(),
      `test-flow-hops-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`,
    );
    db = new TraceDB({ dbPath });
  });

  afterEach(() => {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
      } catch {
        /* cleanup best-effort */
      }
    }
  });

  const createHandler = (): TraceToolHandlers => {
    const recorder = new TraceRecorder();
    return new TraceToolHandlers(recorder, createMockContext() as MCPServerContext);
  };

  it('returns every hop for a bare CDP requestId, top-level fields being hop 0', async () => {
    db!.upsertNetworkResource(makeResource('req-hop', 302, 'start'));
    db!.upsertNetworkResource(makeResource('req-hop#1', 302, 'middle'));
    db!.upsertNetworkResource(makeResource('req-hop#2', 200, 'final'));
    db!.flush();

    const handler = createHandler();
    const result = parseToolResponse<FlowShape>(
      await handler.handleGetTraceNetworkFlow({ requestId: 'req-hop', dbPath }),
    );

    // Top-level fields are hop 0 — the response stays anchored on the bare id.
    expect(result.requestId).toBe('req-hop');
    expect(result.request.requestId).toBe('req-hop');
    expect(result.request.status).toBe(302);
    expect(result.request.url).toBe(withPath(TEST_URLS.root, 'start'));

    expect(result.hopCount).toBe(3);
    expect(result.hops).toHaveLength(3);
    expect(result.hops?.map((hop) => hop.requestId)).toEqual(['req-hop', 'req-hop#1', 'req-hop#2']);
    // Distinct ids — no hop collapses onto another.
    expect(new Set(result.hops?.map((hop) => hop.requestId)).size).toBe(3);
    // Each hop carries its own request payload.
    expect(result.hops?.map((hop) => hop.request.status)).toEqual([302, 302, 200]);
    expect(result.hops?.map((hop) => hop.request.url)).toEqual([
      withPath(TEST_URLS.root, 'start'),
      withPath(TEST_URLS.root, 'middle'),
      withPath(TEST_URLS.root, 'final'),
    ]);
    // Hop 0 of `hops` mirrors the top-level request.
    expect(result.hops?.[0]?.request).toEqual(result.request);
    // Every hop exposes its own body/chunks slots (null here: no body captured).
    for (const hop of result.hops ?? []) {
      expect(hop).toHaveProperty('body');
      expect(hop).toHaveProperty('chunks');
    }
  });

  it('omits hops entirely for a single-hop id (backward compatible shape)', async () => {
    db!.upsertNetworkResource(makeResource('req-single', 200, 'only'));
    db!.flush();

    const handler = createHandler();
    const result = parseToolResponse<FlowShape>(
      await handler.handleGetTraceNetworkFlow({ requestId: 'req-single', dbPath }),
    );

    expect(result.requestId).toBe('req-single');
    expect(result.request.requestId).toBe('req-single');
    expect(result.request.status).toBe(200);
    expect('hops' in result).toBe(false);
    expect(result.hops).toBeUndefined();
    expect(result.hopCount).toBeUndefined();
  });

  it('keeps NOT_FOUND for an unknown requestId', async () => {
    db!.upsertNetworkResource(makeResource('req-known', 200, 'only'));
    db!.flush();

    const handler = createHandler();

    await expect(
      handler.handleGetTraceNetworkFlow({ requestId: 'req-unknown', dbPath }),
    ).rejects.toThrow(/No recorded network flow found for requestId: req-unknown/);

    // The tool wrapper surfaces the same failure as a structured NOT_FOUND.
    const wrapped = parseToolResponse<FlowShape>(
      await handler.handleGetTraceNetworkFlowTool({ requestId: 'req-unknown', dbPath }),
    );
    expect(wrapped.success).toBe(false);
    expect(wrapped.code).toBe('NOT_FOUND');
    expect(wrapped.error).toMatch(/req-unknown/);
  });

  it('covers every hop with one events query keyed on the raw CDP id', async () => {
    db!.upsertNetworkResource(makeResource('req-hop', 302, 'start'));
    db!.upsertNetworkResource(makeResource('req-hop#1', 302, 'middle'));
    db!.upsertNetworkResource(makeResource('req-hop#2', 200, 'final'));
    // `events.request_id` holds the raw CDP id for every hop.
    for (const [index, eventType] of [
      'Network.requestWillBeSent',
      'Network.responseReceived',
      'Network.loadingFinished',
    ].entries()) {
      db!.insertEvent({
        timestamp: 1000 + index,
        category: 'network',
        eventType,
        data: '{}',
        scriptId: null,
        lineNumber: null,
        requestId: 'req-hop',
        wallTime: 1000 + index,
        monotonicTime: index,
        sequence: index,
      });
    }
    // An unrelated request must not leak into the flow.
    db!.insertEvent({
      timestamp: 2000,
      category: 'network',
      eventType: 'Network.requestWillBeSent',
      data: '{}',
      scriptId: null,
      lineNumber: null,
      requestId: 'req-other',
      wallTime: 2000,
      monotonicTime: 99,
      sequence: 99,
    });
    db!.flush();

    const handler = createHandler();
    const result = parseToolResponse<FlowShape>(
      await handler.handleGetTraceNetworkFlow({ requestId: 'req-hop', dbPath }),
    );

    expect(result.hopCount).toBe(3);
    expect(result.events).toHaveLength(3);
    expect(result.events?.map((event) => event.eventType)).toEqual([
      'Network.requestWillBeSent',
      'Network.responseReceived',
      'Network.loadingFinished',
    ]);
    expect(new Set(result.events?.map((event) => event.requestId))).toEqual(new Set(['req-hop']));
  });
});
