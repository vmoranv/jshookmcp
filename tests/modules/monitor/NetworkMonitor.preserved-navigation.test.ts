import { beforeEach, describe, expect, it, vi } from 'vitest';

const loggerState = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@src/utils/logger', () => ({
  logger: loggerState,
}));

import { NetworkMonitor } from '@modules/monitor/NetworkMonitor';
import type { CDPSessionLike } from '@modules/browser/CDPSessionLike';
import { TEST_URLS, withPath } from '@tests/shared/test-urls';

type Listener = (payload: unknown) => void;

function createMockSession() {
  const listeners = new Map<string, Set<Listener>>();

  const send = vi.fn(async (..._args: unknown[]) => ({}));
  const on = vi.fn((event: string, handler: Listener) => {
    const group = listeners.get(event) ?? new Set<Listener>();
    group.add(handler);
    listeners.set(event, group);
  });
  const off = vi.fn((event: string, handler: Listener) => {
    listeners.get(event)?.delete(handler);
  });

  const emit = (event: string, payload: Record<string, unknown>) => {
    listeners.get(event)?.forEach((handler) => handler(payload));
  };

  // Test double: the monitor only uses send/on/off.
  const session = { send, on, off } as unknown as CDPSessionLike;

  return { session, send, emit };
}

function emitRequest(
  emit: (event: string, payload: Record<string, unknown>) => void,
  id: string,
  timestamp: number,
) {
  emit('Network.requestWillBeSent', {
    requestId: id,
    request: {
      url: withPath(TEST_URLS.root, `api/${id}`),
      method: 'GET',
      headers: {},
    },
    timestamp,
    type: 'XHR',
  });
}

function navigate(
  emit: (event: string, payload: Record<string, unknown>) => void,
  frameId = 'main-frame',
) {
  emit('Page.frameNavigated', { frame: { id: frameId, url: TEST_URLS.root } });
}

describe('NetworkMonitor preserved navigations', () => {
  beforeEach(() => {
    loggerState.debug.mockReset();
    loggerState.info.mockReset();
    loggerState.warn.mockReset();
    loggerState.error.mockReset();
  });

  it('archives live requests on main-frame navigation and keeps ids stable', async () => {
    const { session, emit } = createMockSession();
    const monitor = new NetworkMonitor(session);
    await monitor.enable();

    emitRequest(emit, 'req-1', 1);
    emitRequest(emit, 'req-2', 2);
    expect(monitor.getRequests().map((r) => r.requestId)).toEqual(['req-1', 'req-2']);

    navigate(emit);

    expect(monitor.getRequests()).toHaveLength(0);
    expect(monitor.getPreservedNavigationInfo()).toEqual({
      preservedNavigationCount: 1,
      navigationArchived: true,
    });
    const merged = monitor.getRequests({ includePreservedRequests: true });
    expect(merged.map((r) => r.requestId)).toEqual(['req-1', 'req-2']);
    expect(monitor.getRequest('req-1')).toBeUndefined();
    expect(monitor.getRequest('req-1', { includePreservedRequests: true })?.requestId).toBe(
      'req-1',
    );

    emitRequest(emit, 'req-3', 3);
    expect(monitor.getRequests({ includePreservedRequests: true }).map((r) => r.requestId)).toEqual(
      ['req-1', 'req-2', 'req-3'],
    );
  });

  it('does not archive empty buffers twice for one navigation', async () => {
    const { session, emit } = createMockSession();
    const monitor = new NetworkMonitor(session);
    await monitor.enable();

    emitRequest(emit, 'req-1', 1);
    navigate(emit);
    navigate(emit);

    expect(monitor.getStatus().preservedNavigationCount).toBe(1);
    expect(monitor.getRequests({ includePreservedRequests: true })).toHaveLength(1);
  });

  it('ignores subframe navigations', async () => {
    const { session, emit } = createMockSession();
    const monitor = new NetworkMonitor(session);
    await monitor.enable();

    emitRequest(emit, 'req-1', 1);
    emit('Page.frameNavigated', { frame: { id: 'child-frame', parentId: 'main-frame' } });

    expect(monitor.getRequests().map((r) => r.requestId)).toEqual(['req-1']);
    expect(monitor.getStatus().preservedNavigationCount).toBe(0);
  });

  it('caps the preserved ring at the last three navigations', async () => {
    const { session, emit } = createMockSession();
    const monitor = new NetworkMonitor(session);
    await monitor.enable();

    for (let navigation = 1; navigation <= 4; navigation += 1) {
      emitRequest(emit, `nav-${navigation}`, navigation);
      navigate(emit);
    }

    expect(monitor.getStatus().preservedNavigationCount).toBe(3);
    expect(monitor.getRequests({ includePreservedRequests: true }).map((r) => r.requestId)).toEqual(
      ['nav-2', 'nav-3', 'nav-4'],
    );
  });

  it('keeps MAX_NETWORK_RECORDS bound across live and archived records', async () => {
    const { session, emit } = createMockSession();
    const monitor = new NetworkMonitor(session);
    Reflect.set(monitor, 'MAX_NETWORK_RECORDS', 4);
    await monitor.enable();

    emitRequest(emit, 'a', 1);
    emitRequest(emit, 'b', 2);
    navigate(emit);
    emitRequest(emit, 'c', 3);
    emitRequest(emit, 'd', 4);
    navigate(emit);
    emitRequest(emit, 'e', 5);

    expect(monitor.getRequests({ includePreservedRequests: true }).map((r) => r.requestId)).toEqual(
      ['b', 'c', 'd', 'e'],
    );
  });

  it('archives responses so preserved activity and response bodies stay readable', async () => {
    const { session, emit, send } = createMockSession();
    const monitor = new NetworkMonitor(session);
    await monitor.enable();

    emitRequest(emit, 'req-1', 1);
    emit('Network.responseReceived', {
      requestId: 'req-1',
      response: {
        url: withPath(TEST_URLS.root, 'api/req-1'),
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
        mimeType: 'application/json',
        fromDiskCache: false,
        fromServiceWorker: false,
      },
      timestamp: 2,
    });
    navigate(emit);

    expect(monitor.getActivity('req-1').response?.status).toBe(200);

    send.mockResolvedValueOnce({ body: '{"ok":true}', base64Encoded: false });
    await expect(monitor.getResponseBody('req-1')).resolves.toEqual({
      body: '{"ok":true}',
      base64Encoded: false,
    });
  });

  it('clears live and preserved records together', async () => {
    const { session, emit } = createMockSession();
    const monitor = new NetworkMonitor(session);
    await monitor.enable();

    emitRequest(emit, 'req-1', 1);
    navigate(emit);

    monitor.clearRecords();

    expect(monitor.getRequests({ includePreservedRequests: true })).toHaveLength(0);
    expect(monitor.getPreservedNavigationInfo().preservedNavigationCount).toBe(0);
  });
});
