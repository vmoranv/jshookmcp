import { TEST_URLS, withPath } from '@tests/shared/test-urls';
import { describe, expect, it, vi } from 'vitest';
import type { TraceDB } from '@modules/trace/TraceDB';
import type { NetworkTraceResource } from '@modules/trace/TraceDB.types';
import { TraceNetworkCapture } from '@modules/trace/TraceRecorder.network';

describe('TraceNetworkCapture redirect hop finalization & requestKeys bounding', () => {
  it('finalizes superseded redirect hops with redirectResponse metadata and finishedWallTime so they remain evictable', () => {
    const persisted = new Map<string, NetworkTraceResource>();
    const fakeDb = {
      upsertNetworkResource: vi.fn((res: NetworkTraceResource) => {
        persisted.set(res.requestId, { ...res });
      }),
      getNetworkResource: vi.fn((id: string) => persisted.get(id) ?? null),
    } as unknown as TraceDB;

    const capture = new TraceNetworkCapture({
      getDb: () => fakeDb,
      getCdpSession: () => null,
      trackOperation: () => undefined,
    });
    capture.configure();

    // Initial request hop 0
    capture.handleEvent(
      'Network.requestWillBeSent',
      {
        requestId: 'req-redir',
        request: { url: withPath(TEST_URLS.root, '/start'), method: 'GET', headers: {} },
      },
      { timestamp: 1000, wallTime: 1000, monotonicTime: 10 },
    );

    // Redirect hop 1 reusing the same CDP requestId
    capture.handleEvent(
      'Network.requestWillBeSent',
      {
        requestId: 'req-redir',
        request: { url: withPath(TEST_URLS.root, '/final'), method: 'GET', headers: {} },
        redirectResponse: {
          url: withPath(TEST_URLS.root, '/start'),
          status: 302,
          statusText: 'Found',
          headers: { location: withPath(TEST_URLS.root, '/final') },
          mimeType: 'text/html',
          protocol: 'h2',
        },
      },
      { timestamp: 1050, wallTime: 1050, monotonicTime: 60 },
    );

    const hop0 = persisted.get('req-redir');
    expect(hop0?.status).toBe(302);
    expect(hop0?.finishedWallTime).toBe(1050);
    expect(hop0?.finishedMonotonicTime).toBe(60);

    const hop1 = persisted.get('req-redir#1');
    expect(hop1?.url).toBe(withPath(TEST_URLS.root, '/final'));

    // Feed 520 more requests without terminal events and verify in-memory map stays bounded <= 500
    for (let i = 0; i < 520; i += 1) {
      capture.handleEvent(
        'Network.requestWillBeSent',
        {
          requestId: `req-flood-${i}`,
          request: { url: withPath(TEST_URLS.root, `/item/${i}`), method: 'GET', headers: {} },
        },
        { timestamp: 2000 + i, wallTime: 2000 + i, monotonicTime: 100 + i },
      );
    }

    const internalResources = Reflect.get(capture, 'resources') as Map<string, unknown>;
    expect(internalResources.size).toBeLessThanOrEqual(500);
  });

  it('bounds requestKeys to MAX_TRACKED_REQUEST_KEYS (4096) across long tracing sessions', () => {
    const capture = new TraceNetworkCapture({
      getDb: () => null,
      getCdpSession: () => null,
      trackOperation: () => undefined,
    });
    capture.configure();

    for (let i = 0; i < 4250; i += 1) {
      const id = `req-${i}`;
      capture.handleEvent(
        'Network.requestWillBeSent',
        {
          requestId: id,
          request: { url: withPath(TEST_URLS.root, '/ping'), method: 'GET', headers: {} },
        },
        { timestamp: 1000 + i, wallTime: 1000 + i, monotonicTime: i },
      );
      capture.handleEvent(
        'Network.loadingFinished',
        { requestId: id, encodedDataLength: 0 },
        { timestamp: 1001 + i, wallTime: 1001 + i, monotonicTime: i + 1 },
      );
    }

    const internalKeys = Reflect.get(capture, 'requestKeys') as Map<string, unknown>;
    expect(internalKeys.size).toBeLessThanOrEqual(4096);
  });
});
