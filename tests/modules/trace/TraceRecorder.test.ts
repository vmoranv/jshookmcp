/**
 * TraceRecorder unit tests — event capture engine lifecycle.
 */

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rm, mkdtemp } from 'node:fs/promises';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventBus } from '@server/EventBus';
import type { ServerEventMap } from '@server/EventBus';
import { runWithToolRequestContext } from '@server/runtime/ToolRequestContext';
import { TraceDB } from '@modules/trace/TraceDB';
import { TEST_URLS, withPath } from '@tests/shared/test-urls';

let currentTestDir = '';

// Mock resolveArtifactPath BEFORE importing TraceRecorder
vi.mock('@utils/artifacts', () => {
  return {
    resolveArtifactPath: async () => {
      const path = join(
        currentTestDir || tmpdir(),
        `trace-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`,
      );
      return { absolutePath: path, displayPath: path };
    },
    getArtifactDir: () => currentTestDir || tmpdir(),
    getArtifactsRoot: () => currentTestDir || tmpdir(),
  };
});

const { TraceRecorder } = await import('@modules/trace/TraceRecorder');
type TraceRecorderInstance = InstanceType<typeof TraceRecorder>;
type CDPSessionLike = import('@modules/trace/TraceRecorder').CDPSessionLike;

function createMockCDPSession(): CDPSessionLike & {
  listeners: Map<string, Set<(params: any) => void>>;
} {
  const listeners = new Map<string, Set<(params: any) => void>>();
  return {
    listeners,
    on(event: string, handler: (params: any) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
    },
    off(event: string, handler: (params: any) => void) {
      listeners.get(event)?.delete(handler);
    },
    send: vi.fn().mockResolvedValue({}),
  };
}

describe('TraceRecorder', () => {
  let recorder: TraceRecorderInstance;
  let eventBus: EventBus<ServerEventMap>;

  beforeEach(async () => {
    currentTestDir = await mkdtemp(join(tmpdir(), 'trace-recorder-test-'));
    recorder = new TraceRecorder();
    eventBus = new EventBus<ServerEventMap>();
  });

  afterEach(async () => {
    if (recorder.getState() === 'recording') {
      try {
        await recorder.stop();
      } catch {
        /* ok */
      }
    }

    // Attempt rm after slight delay to ensure DB handles closed
    await new Promise((r) => setTimeout(r, 10));
    await rm(currentTestDir, { recursive: true, force: true });
    currentTestDir = '';
  });

  it('starts recording and returns session', async () => {
    const session = await recorder.start(eventBus, null);

    expect(recorder.getState()).toBe('recording');
    expect(session.sessionId).toBeTruthy();
    expect(session.dbPath).toContain('.db');
    expect(session.startedAt).toBeGreaterThan(0);
  });

  it('rejects double start', async () => {
    await recorder.start(eventBus, null);

    await expect(recorder.start(eventBus, null)).rejects.toThrow(/Recording already in progress/);
  });

  it('does not enable CDP domains when trace storage initialization fails', async () => {
    const mockCdp = createMockCDPSession();
    currentTestDir = join(currentTestDir, 'missing-parent');

    await expect(recorder.start(eventBus, mockCdp)).rejects.toThrow();

    expect(mockCdp.send).not.toHaveBeenCalled();
    expect(recorder.getState()).toBe('idle');
    expect(recorder.getDB()).toBeNull();
  });

  it('disables already-enabled domains when startup fails after partial enablement', async () => {
    const mockCdp = createMockCDPSession();
    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'Runtime.enable') {
        throw new Error('enable failed');
      }
      return {};
    });

    await expect(recorder.start(eventBus, mockCdp)).rejects.toThrow(/enable failed/);

    expect(mockCdp.send).toHaveBeenCalledWith('Debugger.enable');
    expect(mockCdp.send).toHaveBeenCalledWith('Runtime.enable');
    expect(mockCdp.send).toHaveBeenCalledWith('Debugger.disable');
    expect(mockCdp.listeners.size).toBe(0);
    expect(recorder.getState()).toBe('idle');
    expect(recorder.getDB()).toBeNull();
  });

  it('records EventBus events', async () => {
    await recorder.start(eventBus, null);

    // Emit a test event
    eventBus.emit('tool:called', { name: 'test_tool', args: {} } as never);
    // Small delay for async event handling
    await new Promise((r) => setTimeout(r, 50));

    const db = recorder.getDB();
    expect(db).not.toBeNull();
    db!.flush();

    const result = db!.query("SELECT * FROM events WHERE event_type = 'tool:called'");
    expect(result.rowCount).toBeGreaterThanOrEqual(1);
  });

  it('records EventBus events only for its MCP session across ten agents', async () => {
    await recorder.start(eventBus, null, { mcpSessionId: 'session-4' });

    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        runWithToolRequestContext({ sessionId: `session-${index}` }, async () => {
          await eventBus.emit('browser:navigated', {
            url: withPath(TEST_URLS.root, `session-${index}`),
            timestamp: new Date().toISOString(),
          });
        }),
      ),
    );

    const db = recorder.getDB()!;
    db.flush();

    const result = db.query(
      "SELECT data FROM events WHERE event_type = 'browser:navigated' ORDER BY sequence",
    );
    expect(result.rowCount).toBe(1);
    expect(JSON.parse(String(result.rows[0]![0]))).toMatchObject({
      url: withPath(TEST_URLS.root, 'session-4'),
      mcpSessionId: 'session-4',
    });
  });

  it('maps event categories correctly', async () => {
    await recorder.start(eventBus, null);

    // Emit events with different namespaces
    eventBus.emit('tool:called', { name: 'test', args: {} } as never);
    await new Promise((r) => setTimeout(r, 50));

    const db = recorder.getDB()!;
    db.flush();

    const result = db.query("SELECT category FROM events WHERE event_type = 'tool:called'");
    expect(result.rowCount).toBeGreaterThanOrEqual(1);
    // Category should be 'tool' (extracted from 'tool:called')
    expect(result.rows[0]![0]).toBe('tool');
  });

  it('records memory deltas', async () => {
    await recorder.start(eventBus, null);

    recorder.recordMemoryDelta({
      timestamp: Date.now(),
      address: '0x1000',
      oldValue: '0x00',
      newValue: '0xFF',
      size: 4,
      valueType: 'int32',
    });

    const db = recorder.getDB()!;
    db.flush();

    const result = db.query('SELECT * FROM memory_deltas');
    expect(result.rowCount).toBe(1);
  });

  it('silently ignores memory deltas when not recording', () => {
    // Should not throw
    expect(() => {
      recorder.recordMemoryDelta({
        timestamp: Date.now(),
        address: '0x1000',
        oldValue: '0x00',
        newValue: '0xFF',
        size: 4,
        valueType: 'int32',
      });
    }).not.toThrow();
  });

  it('stop unsubscribes from EventBus', async () => {
    await recorder.start(eventBus, null);

    await recorder.stop();

    // Events after stop should not be recorded — DB is closed
    expect(recorder.getState()).toBe('stopped');
    expect(recorder.getDB()).toBeNull();
  });

  it('stop returns final session with counts', async () => {
    await recorder.start(eventBus, null);

    // Record some data
    recorder.recordMemoryDelta({
      timestamp: Date.now(),
      address: '0x1000',
      oldValue: '0x00',
      newValue: '0xFF',
      size: 4,
      valueType: 'int32',
    });

    const finalSession = await recorder.stop();
    expect(finalSession.stoppedAt).toBeGreaterThan(0);
    expect(finalSession.memoryDeltaCount).toBe(1);
  });

  it('rejects stop when not recording', async () => {
    await expect(recorder.stop()).rejects.toThrow(/Cannot stop: not currently recording/);
  });

  it('getState returns correct state transitions', async () => {
    expect(recorder.getState()).toBe('idle');
    expect(recorder.getSession()).toBeNull();

    await recorder.start(eventBus, null);
    expect(recorder.getState()).toBe('recording');

    // Check getSession mapping
    const sessionSnap = recorder.getSession();
    expect(sessionSnap).not.toBeNull();
    expect(sessionSnap!.sessionId).toBeDefined();

    await recorder.stop();
    expect(recorder.getState()).toBe('stopped');
  });

  it('subscribes to CDP events and records them when emitted', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    expect(mockCdp.send).toHaveBeenCalledWith('Debugger.enable');
    expect(mockCdp.send).toHaveBeenCalledWith('Runtime.enable');
    expect(mockCdp.send).toHaveBeenCalledWith('Network.enable');
    expect(mockCdp.send).toHaveBeenCalledWith('Page.enable');

    // Verify CDP event listeners were registered
    expect(mockCdp.listeners.has('Debugger.paused')).toBe(true);
    expect(mockCdp.listeners.has('Network.requestWillBeSent')).toBe(true);

    // Simulate emitting a network request event
    const networkHandler = Array.from(mockCdp.listeners.get('Network.requestWillBeSent') || [])[0];
    if (networkHandler) {
      networkHandler({ requestId: '12345', timestamp: 1000.5 });
    }

    // Simulate emitting a Debugger.paused event with script info
    const pausedHandler = Array.from(mockCdp.listeners.get('Debugger.paused') || [])[0];
    if (pausedHandler) {
      pausedHandler({
        callFrames: [
          {
            location: { scriptId: '22', lineNumber: 42 },
          },
        ],
      });
    }

    // Simulate emitting an event with empty params
    if (networkHandler) {
      networkHandler(null);
    }

    await recorder.stop();

    expect(mockCdp.send).toHaveBeenCalledWith('Debugger.disable');
    expect(mockCdp.send).toHaveBeenCalledWith('Runtime.disable');
    expect(mockCdp.send).toHaveBeenCalledWith('Network.disable');
    expect(mockCdp.send).toHaveBeenCalledWith('Page.disable');

    // Verify listeners were cleaned up
    for (const [, handlers] of mockCdp.listeners) {
      expect(handlers.size).toBe(0);
    }

    // Reopen DB to check if events were recorded
    const sessionSnap = recorder.getSession();
    const db = new TraceDB({ dbPath: sessionSnap!.dbPath });

    try {
      // 3 events should have been created (network, paused, network with null params)
      const result = db.query(
        "SELECT script_id, line_number FROM events WHERE category != 'other'",
      );
      expect(result.rowCount).toBe(3);

      // Verify Debugger.paused parsing
      const pausedRow = result.rows.find((r: unknown[]) => r[0] === '22');
      expect(pausedRow).toBeDefined();
      expect(pausedRow![1]).toBe(42);
    } finally {
      db.close();
    }
  });

  it('records CPU profiler samples returned by Profiler.stop', async () => {
    const mockCdp = createMockCDPSession();
    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'Profiler.stop') {
        return {
          profile: {
            nodes: [
              {
                id: 1,
                callFrame: {
                  functionName: 'hotFn',
                  scriptId: 'script-1',
                  url: 'app.js',
                  lineNumber: 7,
                  columnNumber: 2,
                },
              },
            ],
            samples: [1, 1],
            timeDeltas: [1000, 2000],
          },
        };
      }
      return {};
    });

    await recorder.start(eventBus, mockCdp);
    await recorder.stop();

    const db = new TraceDB({ dbPath: recorder.getSession()!.dbPath });
    try {
      const samples = db.querySamplesByFunction('hotFn');
      expect(samples).toHaveLength(1);
      expect(samples[0]?.selfTime).toBe(3);
      expect(samples[0]?.scriptId).toBe('script-1');
    } finally {
      db.close();
    }
  });

  it('keeps recording when Profiler is unavailable', async () => {
    const mockCdp = createMockCDPSession();
    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'Profiler.enable') {
        throw new Error('Profiler unavailable');
      }
      return {};
    });

    const session = await recorder.start(eventBus, mockCdp);
    expect(session.sessionId).toBeTruthy();
    expect(recorder.getState()).toBe('recording');
    await recorder.stop();
  });

  it('stop surfaces CDP cleanup failures in the returned session', async () => {
    const mockCdp = createMockCDPSession();
    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'Runtime.disable') {
        throw new Error('disable failed');
      }
      return {};
    });

    await recorder.start(eventBus, mockCdp);

    const finalSession = await recorder.stop();
    expect(finalSession.cleanupErrors).toEqual(['Runtime.disable failed: disable failed']);
  });

  it('captures request-scoped network flow metadata, chunks, and body state', async () => {
    const mockCdp = createMockCDPSession();
    mockCdp.send = vi.fn().mockImplementation(async (method, params) => {
      if (method === 'Network.streamResourceContent') {
        expect(params).toEqual({ requestId: 'req-flow' });
        return {
          bufferedData: Buffer.from('hello').toString('base64'),
        };
      }
      if (method === 'Network.getResponseBody') {
        expect(params).toEqual({ requestId: 'req-flow' });
        return {
          body: '{"ok":true}',
          base64Encoded: false,
        };
      }
      return {};
    });

    await recorder.start(eventBus, mockCdp);

    const requestHandler = Array.from(mockCdp.listeners.get('Network.requestWillBeSent') || [])[0];
    const responseHandler = Array.from(mockCdp.listeners.get('Network.responseReceived') || [])[0];
    const dataHandler = Array.from(mockCdp.listeners.get('Network.dataReceived') || [])[0];
    const finishedHandler = Array.from(mockCdp.listeners.get('Network.loadingFinished') || [])[0];

    requestHandler?.({
      requestId: 'req-flow',
      timestamp: 1,
      wallTime: 100,
      type: 'XHR',
      request: {
        url: withPath(TEST_URLS.root, 'api'),
        method: 'GET',
        headers: { accept: 'application/json' },
      },
    });
    responseHandler?.({
      requestId: 'req-flow',
      timestamp: 1.5,
      response: {
        url: withPath(TEST_URLS.root, 'api'),
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
        mimeType: 'application/json',
        protocol: 'h2',
        remoteIPAddress: '127.0.0.1',
        remotePort: 443,
      },
    });
    dataHandler?.({
      requestId: 'req-flow',
      timestamp: 1.6,
      dataLength: 5,
      encodedDataLength: 5,
      data: Buffer.from('world').toString('base64'),
    });
    finishedHandler?.({
      requestId: 'req-flow',
      timestamp: 2,
      encodedDataLength: 10,
    });

    await recorder.stop();

    const db = new TraceDB({ dbPath: recorder.getSession()!.dbPath });
    try {
      const resource = db.getNetworkResource('req-flow');
      const chunks = db.getNetworkChunks('req-flow');
      const events = db.getEventsByRequestId('req-flow');

      expect(resource).not.toBeNull();
      expect(resource?.url).toBe(withPath(TEST_URLS.root, 'api'));
      expect(resource?.protocol).toBe('h2');
      expect(resource?.bodyCaptureState).toBe('inline');
      expect(resource?.bodyInline).toBe('{"ok":true}');
      expect(resource?.chunkCount).toBeGreaterThanOrEqual(2);
      expect(chunks.length).toBeGreaterThanOrEqual(2);
      expect(events.some((event) => event.monotonicTime !== null)).toBe(true);
      expect(events.every((event) => typeof event.sequence === 'number')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('does not merge two HTTP requests that share a CDP request id', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    const requestHandler = Array.from(mockCdp.listeners.get('Network.requestWillBeSent') || [])[0];
    const responseHandler = Array.from(mockCdp.listeners.get('Network.responseReceived') || [])[0];
    const finishedHandler = Array.from(mockCdp.listeners.get('Network.loadingFinished') || [])[0];

    // First request with the id.
    requestHandler?.({
      requestId: 'req-shared',
      timestamp: 1,
      wallTime: 100,
      type: 'XHR',
      request: { url: withPath(TEST_URLS.root, 'first'), method: 'GET', headers: {} },
    });
    responseHandler?.({
      requestId: 'req-shared',
      timestamp: 1.5,
      response: { url: withPath(TEST_URLS.root, 'first'), status: 200, headers: {} },
    });
    finishedHandler?.({ requestId: 'req-shared', timestamp: 2 });

    // Chromium reuses the id (redirect hop or unrelated non-overlapping request).
    requestHandler?.({
      requestId: 'req-shared',
      timestamp: 3,
      wallTime: 300,
      type: 'XHR',
      redirectResponse: { url: withPath(TEST_URLS.root, 'first'), status: 302 },
      request: { url: withPath(TEST_URLS.root, 'second'), method: 'POST', headers: {} },
    });
    responseHandler?.({
      requestId: 'req-shared',
      timestamp: 3.5,
      response: { url: withPath(TEST_URLS.root, 'second'), status: 201, headers: {} },
    });
    finishedHandler?.({ requestId: 'req-shared', timestamp: 4 });

    await recorder.stop();

    const db = new TraceDB({ dbPath: recorder.getSession()!.dbPath });
    try {
      const rows = db.query('SELECT request_id, url, method, status FROM network_resources');
      expect(rows.rowCount).toBe(2);

      const first = db.getNetworkResource('req-shared');
      const second = db.getNetworkResource('req-shared#1');
      expect(first?.url).toBe(withPath(TEST_URLS.root, 'first'));
      expect(first?.method).toBe('GET');
      expect(first?.status).toBe(200);
      expect(second?.url).toBe(withPath(TEST_URLS.root, 'second'));
      expect(second?.method).toBe('POST');
      expect(second?.status).toBe(201);
      // The second request must not inherit the first request's counters.
      expect(second?.receivedDataLength).toBe(0);
      expect(second?.chunkCount).toBe(0);
    } finally {
      db.close();
    }
  });

  it('captures a heap snapshot via CDP', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    // Provide mocked chunk handling
    const snapshotContent = JSON.stringify({
      snapshot: {
        meta: {
          node_fields: [
            'type',
            'name',
            'id',
            'self_size',
            'edge_count',
            'trace_node_id',
            'detachedness',
          ],
          node_types: [
            [
              'hidden',
              'array',
              'string',
              'object',
              'code',
              'closure',
              'regexp',
              'number',
              'native',
              'synthetic',
              'concatenated string',
              'sliced string',
              'symbol',
              'bigint',
            ],
          ],
        },
        node_count: 2,
      },
      nodes: [
        0,
        0,
        1,
        10,
        0,
        0,
        0, // mock node 1
        1,
        1,
        2,
        20,
        0,
        0,
        0, // mock node 2
      ],
      strings: ['testRoot1', 'testArray1'],
    });

    // Instead of actually emitting during `captureHeapSnapshot`, we can hook
    // the mocked send to manually trigger the event handler when takeHeapSnapshot is called
    let chunkHandlerCalled = false;
    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'HeapProfiler.takeHeapSnapshot') {
        // Emit chunks to simulate CDP
        const handler = Array.from(
          mockCdp.listeners.get('HeapProfiler.addHeapSnapshotChunk') || [],
        )[0];
        if (handler) {
          handler({ chunk: snapshotContent.substring(0, 50) });
          handler({ chunk: snapshotContent.substring(50) });
          chunkHandlerCalled = true;
        }
      }
      return {};
    });

    await recorder.captureHeapSnapshot(mockCdp);
    expect(chunkHandlerCalled).toBe(true);

    const db = recorder.getDB()!;
    const snapshots = db.getHeapSnapshots();
    expect(snapshots).toHaveLength(1);
    const summary = JSON.parse(snapshots[0]!.summary);
    expect(summary.totalSize).toBe(30); // 10 + 20
    expect(summary.nodeCount).toBe(2);
    expect(summary.objectSizes).toEqual({ testRoot1: 10, testArray1: 20 });
  });

  it('captures an active heap snapshot via the recorder-owned CDP session', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    const snapshotContent = JSON.stringify({
      snapshot: {
        meta: {
          node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'trace_node_id'],
          node_types: [['hidden', 'object']],
        },
      },
      nodes: [1, 0, 1, 64, 0, 0],
      strings: [''],
    });

    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'HeapProfiler.takeHeapSnapshot') {
        const handler = Array.from(
          mockCdp.listeners.get('HeapProfiler.addHeapSnapshotChunk') || [],
        )[0];
        handler?.({ chunk: snapshotContent });
      }
      return {};
    });

    const snapshotSize = await recorder.captureActiveHeapSnapshot();

    expect(snapshotSize).toBe(Buffer.byteLength(snapshotContent, 'utf-8'));
    expect(recorder.getDB()?.getHeapSnapshots()).toHaveLength(1);
  });

  it('handles captureHeapSnapshot with invalid JSON chunks safely', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'HeapProfiler.takeHeapSnapshot') {
        const handler = Array.from(
          mockCdp.listeners.get('HeapProfiler.addHeapSnapshotChunk') || [],
        )[0];
        if (handler) {
          // Send malformed JSON
          handler({ chunk: '{ invalid: json' });
        }
      }
      return {};
    });

    await recorder.captureHeapSnapshot(mockCdp);

    const db = recorder.getDB()!;
    const snapshots = db.getHeapSnapshots();
    expect(snapshots).toHaveLength(1);
    const summary = JSON.parse(snapshots[0]!.summary);
    expect(summary.totalSize).toBe(0);
    expect(summary.nodeCount).toBe(0);
  });

  it('handles captureHeapSnapshot with valid JSON but missing snapshot info', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'HeapProfiler.takeHeapSnapshot') {
        const handler = Array.from(
          mockCdp.listeners.get('HeapProfiler.addHeapSnapshotChunk') || [],
        )[0];
        if (handler) {
          // Send valid JSON missing the 'snapshot' key
          handler({ chunk: '{"otherData": true}' });
        }
      }
      return {};
    });

    await recorder.captureHeapSnapshot(mockCdp);

    const db = recorder.getDB()!;
    const snapshots = db.getHeapSnapshots();
    expect(snapshots).toHaveLength(1);
    const summary = JSON.parse(snapshots[0]!.summary);
    expect(summary.totalSize).toBe(0);
    expect(summary.nodeCount).toBe(0);
  });

  it('throws capturing heap snapshot when not recording', async () => {
    const mockCdp = createMockCDPSession();
    await expect(recorder.captureHeapSnapshot(mockCdp)).rejects.toThrow(
      /Cannot capture heap snapshot: not recording/,
    );
  });

  it('removes heap snapshot listeners when snapshot capture fails', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'HeapProfiler.takeHeapSnapshot') {
        throw new Error('boom');
      }
      return {};
    });

    await expect(recorder.captureHeapSnapshot(mockCdp)).rejects.toThrow(/boom/);
    expect(mockCdp.listeners.get('HeapProfiler.addHeapSnapshotChunk')?.size ?? 0).toBe(0);
  });

  // ── Error-path coverage ────────────────────────────────────────────────────

  it('EventBus handler swallows errors silently', async () => {
    await recorder.start(eventBus, null);

    // Patch the DB to throw on insertEvent
    const db = recorder.getDB()!;
    const origInsert = db.insertEvent.bind(db);
    db.insertEvent = () => {
      throw new Error('simulated insert error');
    };

    // Should not throw
    eventBus.emit('tool:called', { name: 'test', args: {} } as never);
    await new Promise((r) => setTimeout(r, 50));

    // Restore and stop
    db.insertEvent = origInsert;
    await recorder.stop();
  });

  it('CDP handler swallows errors silently when emitting', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    // Patch the DB to throw
    const db = recorder.getDB()!;
    const origInsert = db.insertEvent.bind(db);
    db.insertEvent = () => {
      throw new Error('simulated CDP handler error');
    };

    const handler = Array.from(mockCdp.listeners.get('Debugger.paused') || [])[0];
    expect(handler).toBeDefined();

    // Should not throw
    handler!({
      callFrames: [{ location: { scriptId: '1', lineNumber: 10 } }],
    });

    db.insertEvent = origInsert;
    await recorder.stop();
  });

  it('CDP handler handles null params gracefully', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    const networkHandler = Array.from(mockCdp.listeners.get('Network.requestWillBeSent') || [])[0];
    expect(networkHandler).toBeDefined();

    // Pass null — CDP handler checks `typeof params === 'object' && params !== null`
    expect(() => networkHandler!(null)).not.toThrow();
    await recorder.stop();
  });

  it('CDP handler handles non-object params gracefully', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    const networkHandler = Array.from(mockCdp.listeners.get('Network.requestWillBeSent') || [])[0];
    expect(() => networkHandler!(42 as any)).not.toThrow();
    await recorder.stop();
  });

  it('start() skips unknown CDP domains gracefully', async () => {
    const mockCdp = createMockCDPSession();
    // Pass a domain that is NOT in CDP_EVENTS_BY_DOMAIN
    await recorder.start(eventBus, mockCdp, { cdpDomains: ['NonExistentDomain'] });

    // No listeners should be registered for unknown domain
    expect(recorder.getState()).toBe('recording');
    await recorder.stop();
  });

  it('CDP handler extracts scriptId and lineNumber from non-Debugger.paused events', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    // Emit Runtime.exceptionThrown with scriptId/lineNumber directly
    const handler = Array.from(mockCdp.listeners.get('Runtime.exceptionThrown') || [])[0];
    expect(handler).toBeDefined();

    handler!({
      scriptId: 'script-99',
      lineNumber: 123,
      exceptionDetails: { text: 'oops' },
    });

    await recorder.stop();

    const db = new TraceDB({ dbPath: recorder.getSession()!.dbPath });
    try {
      const result = db.query(
        "SELECT script_id, line_number FROM events WHERE event_type = 'Runtime.exceptionThrown'",
      );
      expect(result.rowCount).toBe(1);
      expect(result.rows[0]![0]).toBe('script-99');
      expect(result.rows[0]![1]).toBe(123);
    } finally {
      db.close();
    }
  });

  it('records structured Runtime console logs and exceptions for seek windows', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    const consoleHandler = Array.from(mockCdp.listeners.get('Runtime.consoleAPICalled') || [])[0];
    const exceptionHandler = Array.from(mockCdp.listeners.get('Runtime.exceptionThrown') || [])[0];
    expect(consoleHandler).toBeDefined();
    expect(exceptionHandler).toBeDefined();

    consoleHandler!({
      type: 'error',
      timestamp: 1.5,
      executionContextId: 7,
      args: [
        { type: 'string', value: 'failed' },
        { type: 'number', value: 42 },
      ],
      stackTrace: {
        callFrames: [
          {
            scriptId: 'console-script',
            url: 'app.js',
            lineNumber: 12,
            columnNumber: 3,
          },
        ],
      },
    });
    exceptionHandler!({
      timestamp: 2,
      exceptionDetails: {
        exceptionId: 99,
        text: 'Uncaught Error: boom',
        url: 'app.js',
        scriptId: 'exception-script',
        lineNumber: 21,
        columnNumber: 4,
        executionContextId: 7,
        exception: {
          type: 'object',
          className: 'Error',
          description: 'Error: boom',
        },
        stackTrace: {
          callFrames: [
            {
              scriptId: 'exception-script',
              url: 'app.js',
              lineNumber: 21,
              columnNumber: 4,
            },
          ],
        },
      },
    });

    await recorder.stop();

    const db = new TraceDB({ dbPath: recorder.getSession()!.dbPath });
    try {
      const logs = db.getConsoleLogsByTimeRange(1490, 1510, 'monotonic');
      const exceptions = db.getExceptionsByTimeRange(1990, 2010, 'monotonic');
      const eventLocations = db.query(
        "SELECT event_type, script_id, line_number FROM events WHERE event_type LIKE 'Runtime.%' " +
          'ORDER BY event_type',
      );

      expect(logs).toHaveLength(1);
      expect(logs[0]?.level).toBe('error');
      expect(logs[0]?.text).toBe('failed 42');
      expect(logs[0]?.scriptId).toBe('console-script');
      expect(logs[0]?.columnNumber).toBe(3);
      expect(exceptions).toHaveLength(1);
      expect(exceptions[0]?.exceptionId).toBe(99);
      expect(exceptions[0]?.description).toBe('Error: boom');
      expect(exceptions[0]?.scriptId).toBe('exception-script');
      expect(eventLocations.rows).toContainEqual([
        'Runtime.consoleAPICalled',
        'console-script',
        12,
      ]);
      expect(eventLocations.rows).toContainEqual([
        'Runtime.exceptionThrown',
        'exception-script',
        21,
      ]);
    } finally {
      db.close();
    }
  });

  it('extractHeapSummary handles nodes with missing nameIndex gracefully', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'HeapProfiler.takeHeapSnapshot') {
        const handler = Array.from(
          mockCdp.listeners.get('HeapProfiler.addHeapSnapshotChunk') || [],
        )[0];
        if (handler) {
          // snapshot with node_fields but nameIndex would be -1
          handler({
            chunk: JSON.stringify({
              snapshot: {
                meta: {
                  node_fields: ['type', 'id', 'self_size'],
                  node_types: [['object', 'string', 'number']],
                },
                node_count: 1,
              },
              nodes: [0, 1, 10], // only 3 fields, no 'name' field
              strings: [],
            }),
          });
        }
      }
      return {};
    });

    await recorder.captureHeapSnapshot(mockCdp);
    const db = recorder.getDB()!;
    const snapshots = db.getHeapSnapshots();
    expect(snapshots).toHaveLength(1);
    const summary = JSON.parse(snapshots[0]!.summary);
    expect(summary.totalSize).toBe(10);
    expect(summary.nodeCount).toBe(1);
  });

  it('extractHeapSummary handles empty snapshot string gracefully', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'HeapProfiler.takeHeapSnapshot') {
        const handler = Array.from(
          mockCdp.listeners.get('HeapProfiler.addHeapSnapshotChunk') || [],
        )[0];
        if (handler) {
          handler({ chunk: '' }); // empty string → JSON.parse returns {}
        }
      }
      return {};
    });

    await recorder.captureHeapSnapshot(mockCdp);
    const db = recorder.getDB()!;
    const snapshots = db.getHeapSnapshots();
    expect(snapshots).toHaveLength(1);
    const summary = JSON.parse(snapshots[0]!.summary);
    expect(summary.totalSize).toBe(0);
    expect(summary.nodeCount).toBe(0);
    expect(summary.objectCounts).toEqual({});
  });

  it('extractHeapSummary handles snapshot missing the "snapshot" key', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'HeapProfiler.takeHeapSnapshot') {
        const handler = Array.from(
          mockCdp.listeners.get('HeapProfiler.addHeapSnapshotChunk') || [],
        )[0];
        if (handler) {
          // Valid JSON but missing the 'snapshot' top-level key
          handler({ chunk: '{"otherData": true, "nodes": [1,2,3]}' });
        }
      }
      return {};
    });

    await recorder.captureHeapSnapshot(mockCdp);
    const db = recorder.getDB()!;
    const snapshots = db.getHeapSnapshots();
    expect(snapshots).toHaveLength(1);
    const summary = JSON.parse(snapshots[0]!.summary);
    expect(summary.totalSize).toBe(0);
    expect(summary.nodeCount).toBe(0);
  });

  it('extractHeapSummary handles nodes and strings being undefined', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'HeapProfiler.takeHeapSnapshot') {
        const handler = Array.from(
          mockCdp.listeners.get('HeapProfiler.addHeapSnapshotChunk') || [],
        )[0];
        if (handler) {
          // snapshot info present but nodes/strings absent
          handler({
            chunk: JSON.stringify({
              snapshot: {
                meta: {
                  node_fields: ['type', 'name', 'self_size'],
                  node_types: [['string']],
                },
                node_count: 1,
              },
              // nodes and strings omitted
            }),
          });
        }
      }
      return {};
    });

    await recorder.captureHeapSnapshot(mockCdp);
    const db = recorder.getDB()!;
    const snapshots = db.getHeapSnapshots();
    expect(snapshots).toHaveLength(1);
    const summary = JSON.parse(snapshots[0]!.summary);
    // nodes is undefined → conditional block skipped → totalSize stays 0
    expect(summary.totalSize).toBe(0);
    expect(summary.nodeCount).toBe(1);
  });

  it('extractHeapSummary handles snapshot with meta but no node_count', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    mockCdp.send = vi.fn().mockImplementation(async (method) => {
      if (method === 'HeapProfiler.takeHeapSnapshot') {
        const handler = Array.from(
          mockCdp.listeners.get('HeapProfiler.addHeapSnapshotChunk') || [],
        )[0];
        if (handler) {
          handler({
            chunk: JSON.stringify({
              snapshot: {
                meta: { node_fields: [], node_types: [] },
                // node_count omitted → defaults to 0
              },
            }),
          });
        }
      }
      return {};
    });

    await recorder.captureHeapSnapshot(mockCdp);
    const db = recorder.getDB()!;
    const snapshots = db.getHeapSnapshots();
    expect(snapshots).toHaveLength(1);
    const summary = JSON.parse(snapshots[0]!.summary);
    expect(summary.nodeCount).toBe(0);
    expect(summary.totalSize).toBe(0);
  });

  it('CDP handler Debugger.paused extracts location from callFrames with missing location', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    const handler = Array.from(mockCdp.listeners.get('Debugger.paused') || [])[0];
    expect(handler).toBeDefined();

    // callFrames present but location is undefined
    handler!({ callFrames: [{ location: undefined }] });
    await recorder.stop();

    // Should not throw; event should be recorded with null scriptId/lineNumber
    const db = new TraceDB({ dbPath: recorder.getSession()!.dbPath });
    try {
      const result = db.query(
        "SELECT script_id, line_number FROM events WHERE event_type = 'Debugger.paused'",
      );
      expect(result.rowCount).toBe(1);
      expect(result.rows[0]![0]).toBeNull();
      expect(result.rows[0]![1]).toBeNull();
    } finally {
      db.close();
    }
  });

  it('CDP handler Debugger.paused handles callFrames with empty array', async () => {
    const mockCdp = createMockCDPSession();
    await recorder.start(eventBus, mockCdp);

    const handler = Array.from(mockCdp.listeners.get('Debugger.paused') || [])[0];
    expect(handler).toBeDefined();

    // Empty callFrames array
    handler!({ callFrames: [] });
    await recorder.stop();

    const db = new TraceDB({ dbPath: recorder.getSession()!.dbPath });
    try {
      const result = db.query(
        "SELECT script_id, line_number FROM events WHERE event_type = 'Debugger.paused'",
      );
      expect(result.rowCount).toBe(1);
      expect(result.rows[0]![0]).toBeNull();
    } finally {
      db.close();
    }
  });
});
