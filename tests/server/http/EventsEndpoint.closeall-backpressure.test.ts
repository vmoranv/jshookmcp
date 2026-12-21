import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { createServerEventBus } from '@server/EventBus';
import { createEventsEndpoint } from '@server/http/EventsEndpoint';

function createFakeClient(initialWritableLength = 0): {
  req: IncomingMessage;
  res: ServerResponse & { writableLength: number };
  endSpy: ReturnType<typeof vi.fn>;
  destroySpy: ReturnType<typeof vi.fn>;
} {
  const req = Object.assign(new EventEmitter(), {
    headers: {},
    url: '/events',
  }) as unknown as IncomingMessage;
  const endSpy = vi.fn(() => {
    resState.writableEnded = true;
  });
  const destroySpy = vi.fn(() => {
    resState.destroyed = true;
  });
  const resState = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    writableLength: initialWritableLength,
    socket: { destroyed: false, end: vi.fn(), destroy: vi.fn() },
    writeHead: vi.fn(),
    write: vi.fn(() => initialWritableLength === 0),
    end: endSpy,
    destroy: destroySpy,
  });
  return {
    req,
    res: resState as unknown as ServerResponse & { writableLength: number },
    endSpy,
    destroySpy,
  };
}

describe('EventsEndpoint closeAll() and per-client backpressure eviction', () => {
  it('closes all active SSE clients cleanly on closeAll()', () => {
    const bus = createServerEventBus();
    const endpoint = createEventsEndpoint(bus, { heartbeatMs: 60_000 });
    const c1 = createFakeClient();
    const c2 = createFakeClient();

    endpoint.handleRequest(c1.req, c1.res);
    endpoint.handleRequest(c2.req, c2.res);
    expect(endpoint.getStats().activeClients).toBe(2);

    endpoint.closeAll();
    expect(endpoint.getStats().activeClients).toBe(0);
    expect(c1.endSpy).toHaveBeenCalledTimes(1);
    expect(c2.endSpy).toHaveBeenCalledTimes(1);
  });

  it('evicts slow SSE clients whose write buffer exceeds maxBufferBytes', async () => {
    const bus = createServerEventBus();
    const endpoint = createEventsEndpoint(bus, { heartbeatMs: 60_000, maxBufferBytes: 64 });
    const slow = createFakeClient(128);

    endpoint.handleRequest(slow.req, slow.res);
    expect(endpoint.getStats().activeClients).toBe(1);

    await bus.emit('tool.execution.started', {
      toolName: 'page_navigate',
      domain: 'browser',
      sessionId: 'sess-1',
      timestamp: new Date().toISOString(),
    });
    expect(endpoint.getStats().activeClients).toBe(0);
    expect(slow.destroySpy).toHaveBeenCalledTimes(1);
  });
});
