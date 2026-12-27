/**
 * Direct tests for the runtime WsHandlers module — ring-buffer eviction
 * accounting and regex compile guards.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_WS_CONNECTIONS, WsHandlers } from '@server/domains/streaming/handlers/ws-handlers';
import {
  createStreamingSharedState,
  compileRegex,
  type StreamingSharedState,
  type CdpEventHandler,
} from '@server/domains/streaming/handlers/shared';
import { WS_PAYLOAD_MAX_BYTES } from '@src/constants/streaming';

type AnyObj = Record<string, unknown>;

function createMockSession() {
  const listeners = new Map<string, CdpEventHandler[]>();
  return {
    listeners,
    session: {
      send: vi.fn(async () => ({})),
      on: vi.fn((event: string, handler: CdpEventHandler) => {
        const arr = listeners.get(event) ?? [];
        arr.push(handler);
        listeners.set(event, arr);
      }),
      off: vi.fn(),
      detach: vi.fn(async () => {}),
    },
  };
}

function emit(listeners: Map<string, CdpEventHandler[]>, event: string, params: AnyObj): void {
  for (const h of listeners.get(event) ?? []) h(params);
}

function createEnv() {
  const session = createMockSession();
  const page = { createCDPSession: vi.fn(async () => session.session) };
  const collector = {
    getActivePage: vi.fn(async () => page),
  } as unknown as StreamingSharedState['collector'];
  const state = createStreamingSharedState(collector);
  return { state, session };
}

describe('WsHandlers', () => {
  let env: ReturnType<typeof createEnv>;
  let handlers: WsHandlers;

  beforeEach(() => {
    env = createEnv();
    handlers = new WsHandlers(env.state);
  });

  it('accounts for ring-buffer eviction in per-request buckets and frame counts', async () => {
    await handlers.handleWsMonitorEnable({ maxFrames: 2 });

    emit(env.session.listeners, 'Network.webSocketCreated', {
      requestId: 'a',
      url: 'wss://host/a',
    });
    emit(env.session.listeners, 'Network.webSocketCreated', {
      requestId: 'b',
      url: 'wss://host/b',
    });
    const frame = (requestId: string, payloadData: string) => ({
      requestId,
      response: { opcode: 1, payloadData },
      timestamp: 1,
    });
    emit(env.session.listeners, 'Network.webSocketFrameSent', frame('a', '1'));
    emit(env.session.listeners, 'Network.webSocketFrameSent', frame('b', '2'));
    emit(env.session.listeners, 'Network.webSocketFrameSent', frame('a', '3'));

    // Ring buffer capped at 2 — the first frame ('1') was evicted.
    expect(env.state.wsFrameOrder.length).toBe(2);
    // Evicted frame must be gone from its per-request bucket…
    expect(env.state.wsFramesByRequest.get('a')).toHaveLength(1);
    // …and the connection frame count must be decremented, not accumulated.
    expect(env.state.wsConnections.get('a')?.framesCount).toBe(1);
    expect(env.state.wsConnections.get('b')?.framesCount).toBe(1);
    const totalBucketed = Array.from(env.state.wsFramesByRequest.values()).reduce(
      (n, list) => n + list.length,
      0,
    );
    expect(totalBucketed).toBe(2);
  });

  it('keeps per-request buckets bounded under sustained traffic', async () => {
    await handlers.handleWsMonitorEnable({ maxFrames: 5 });
    for (let i = 0; i < 100; i++) {
      emit(env.session.listeners, 'Network.webSocketFrameReceived', {
        requestId: 'a',
        response: { opcode: 1, payloadData: `frame-${i}` },
        timestamp: i,
      });
    }
    expect(env.state.wsFrameOrder.length).toBe(5);
    expect(env.state.wsFramesByRequest.get('a')).toHaveLength(5);
    expect(env.state.wsConnections.get('a')?.framesCount).toBe(5);
  });

  it('truncates oversized frame payloads to the byte budget and marks them', async () => {
    await handlers.handleWsMonitorEnable({ maxFrames: 2 });
    emit(env.session.listeners, 'Network.webSocketCreated', {
      requestId: 'a',
      url: 'wss://host/a',
    });
    const big = 'x'.repeat(WS_PAYLOAD_MAX_BYTES + 100);
    emit(env.session.listeners, 'Network.webSocketFrameReceived', {
      requestId: 'a',
      response: { opcode: 1, payloadData: big },
      timestamp: 1,
    });

    const frame = env.state.wsFramesByRequest.get('a')!.peek()!;
    expect(frame.payloadLength).toBe(big.length);
    expect(frame.payloadTruncated).toBe(true);
    expect(Buffer.byteLength(frame.payload!, 'utf8')).toBeLessThanOrEqual(WS_PAYLOAD_MAX_BYTES);
    expect(frame.payload!.length).toBeLessThan(big.length);

    const result = JSON.parse(
      (await handlers.handleWsGetFrames({ fullPayload: true })).content[0]!.text,
    );
    expect(result.frames[0].payloadTruncated).toBe(true);
    expect(result.frames[0].payloadLength).toBe(big.length);
  });

  it('keeps the byte budget when a multi-byte character straddles the cut', async () => {
    await handlers.handleWsMonitorEnable({ maxFrames: 2 });
    emit(env.session.listeners, 'Network.webSocketCreated', {
      requestId: 'a',
      url: 'wss://host/a',
    });
    const prefix = 'x'.repeat(WS_PAYLOAD_MAX_BYTES - 1);
    emit(env.session.listeners, 'Network.webSocketFrameReceived', {
      requestId: 'a',
      response: { opcode: 1, payloadData: prefix + '中文' },
      timestamp: 1,
    });
    const frame = env.state.wsFramesByRequest.get('a')?.peek();
    expect(frame?.payloadTruncated).toBe(true);
    expect(Buffer.byteLength(frame?.payload ?? '', 'utf8')).toBeLessThanOrEqual(
      WS_PAYLOAD_MAX_BYTES,
    );
    expect(frame?.payload === prefix).toBe(true);
  });

  it('keeps small frame payloads untruncated', async () => {
    await handlers.handleWsMonitorEnable({ maxFrames: 2 });
    emit(env.session.listeners, 'Network.webSocketCreated', {
      requestId: 'a',
      url: 'wss://host/a',
    });
    emit(env.session.listeners, 'Network.webSocketFrameReceived', {
      requestId: 'a',
      response: { opcode: 1, payloadData: 'small-frame' },
      timestamp: 1,
    });
    const frame = env.state.wsFramesByRequest.get('a')!.peek()!;
    expect(frame.payloadTruncated).toBeFalsy();
    expect(frame.payload).toBe('small-frame');
  });

  it('restores the retained frame count when an evicted connection returns', async () => {
    await handlers.handleWsMonitorEnable({ maxFrames: 2 });
    const frame = (requestId: string) =>
      emit(env.session.listeners, 'Network.webSocketFrameReceived', {
        requestId,
        response: { opcode: 1, payloadData: 'sample' },
        timestamp: 1,
      });
    frame('first');
    for (let i = 0; i < MAX_WS_CONNECTIONS; i++) {
      emit(env.session.listeners, 'Network.webSocketCreated', {
        requestId: 'other-' + i,
        url: 'wss://host/other',
      });
    }
    expect(env.state.wsConnections.has('first')).toBe(false);
    expect(env.state.wsFramesByRequest.get('first')).toHaveLength(1);
    frame('first');
    expect(env.state.wsConnections.get('first')?.framesCount).toBe(2);
    frame('last');
    expect(env.state.wsConnections.get('first')?.framesCount).toBe(1);
    expect(env.state.wsFramesByRequest.get('first')).toHaveLength(1);
  });

  it('bounds wsConnections at MAX_WS_CONNECTIONS, evicting closed connections before open ones', async () => {
    await handlers.handleWsMonitorEnable({ maxFrames: 10 });

    for (let i = 0; i < MAX_WS_CONNECTIONS; i++) {
      emit(env.session.listeners, 'Network.webSocketCreated', {
        requestId: `conn-${i}`,
        url: `wss://host/ws/${i}`,
      });
    }
    // Mark a non-oldest connection as closed; it should be evicted before open connections.
    emit(env.session.listeners, 'Network.webSocketClosed', {
      requestId: 'conn-5',
      timestamp: 10,
    });

    emit(env.session.listeners, 'Network.webSocketCreated', {
      requestId: 'conn-overflow-1',
      url: 'wss://host/ws/overflow-1',
    });

    expect(env.state.wsConnections.size).toBe(MAX_WS_CONNECTIONS);
    expect(env.state.wsConnections.has('conn-5')).toBe(false);
    expect(env.state.wsConnections.has('conn-0')).toBe(true);
    expect(env.state.wsConnections.has('conn-overflow-1')).toBe(true);

    // With all connections open, evict the oldest connection to stay bounded.
    emit(env.session.listeners, 'Network.webSocketCreated', {
      requestId: 'conn-overflow-2',
      url: 'wss://host/ws/overflow-2',
    });
    expect(env.state.wsConnections.size).toBe(MAX_WS_CONNECTIONS);
    expect(env.state.wsConnections.has('conn-0')).toBe(false);
    expect(env.state.wsConnections.has('conn-overflow-2')).toBe(true);
  });

  it('rejects catastrophic-backtracking urlFilter patterns before compiling', async () => {
    // codeql[js/redos] ignore — intentional evil pattern testing rejection
    const compiled = compileRegex('(a+)+b');
    expect(compiled.regex).toBeUndefined();
    expect(compiled.error).toContain('catastrophic backtracking');
  });

  it('rejects escape-dense nested-quantifier patterns in linear time', () => {
    // Regression for CodeQL js/redos on the guard itself: the old
    // (?:[^()]|\\.)* alternation was ambiguous on '\' runs, so this input
    // exponential-backtracked the detector before the pattern was ever
    // rejected. The rewritten first-char-disjoint alternation scans linearly
    // (if it ever regresses, this test times out instead of passing).
    const crafted = '(' + '\\x'.repeat(20000) + '+)+';
    const compiled = compileRegex(crafted);
    expect(compiled.regex).toBeUndefined();
    expect(compiled.error).toContain('catastrophic backtracking');
  });

  it('accepts plain patterns', async () => {
    const compiled = compileRegex('wss://api\\.example\\.com/stream');
    expect(compiled.error).toBeUndefined();
    expect(compiled.regex).toBeInstanceOf(RegExp);
  });
});
