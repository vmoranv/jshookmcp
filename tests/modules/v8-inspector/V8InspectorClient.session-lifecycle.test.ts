import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { V8InspectorClient } from '@modules/v8-inspector/V8InspectorClient';

function createFakeCdpSession(label: string) {
  const emitter = new EventEmitter();
  const send = vi.fn(async (method: string) => {
    if (method === 'Runtime.evaluate') {
      return { result: { objectId: `obj-${label}` } };
    }
    if (method === 'HeapProfiler.getHeapObjectId') {
      return { heapSnapshotObjectId: '42' };
    }
    return {};
  });
  const detach = vi.fn(async () => undefined);
  return Object.assign(emitter, { send, detach });
}

describe('V8InspectorClient heap tracking teardown and session invalidation', () => {
  it('replaces a detached Puppeteer session without a string disconnect event', async () => {
    const first = Object.assign(createFakeCdpSession('s1'), { detached: false });
    const second = createFakeCdpSession('s2');
    const page = {
      createCDPSession: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second),
    };
    const client = new V8InspectorClient(async () => page);
    await client.enableHeapProfiler();
    first.detached = true;
    await client.collectGarbage();
    expect(page.createCDPSession).toHaveBeenCalledTimes(2);
    await client.dispose();
  });

  it('calls stopTrackingHeapObjects instead of HeapProfiler.disable and rebuilds session on disconnect or page switch', async () => {
    const s1 = createFakeCdpSession('s1');
    const s2 = createFakeCdpSession('s2');
    const s3 = createFakeCdpSession('s3');
    let createCount = 0;

    const page1 = {
      createCDPSession: vi.fn(async () => {
        createCount += 1;
        return createCount === 1 ? s1 : s2;
      }),
    };
    const page2 = {
      createCDPSession: vi.fn(async () => s3),
    };

    let activePage: unknown = page1;
    const client = new V8InspectorClient(async () => activePage);

    const res1 = await client.getHeapObjectIdFromExpression('window.app');
    expect(res1?.heapSnapshotObjectId).toBe('42');
    const s1Methods = s1.send.mock.calls.map((c) => c.at(0));
    expect(s1Methods).toContain('HeapProfiler.stopTrackingHeapObjects');
    expect(s1Methods).not.toContain('HeapProfiler.disable');

    // Disconnect invalidates cached session s1
    s1.emit('disconnected');
    const res2 = await client.getHeapObjectIdFromExpression('window.app');
    expect(res2?.heapSnapshotObjectId).toBe('42');
    expect(page1.createCDPSession).toHaveBeenCalledTimes(2);

    // Switching pages detaches s2 and creates s3 on page2
    activePage = page2;
    const res3 = await client.getHeapObjectIdFromExpression('window.app');
    expect(res3?.heapSnapshotObjectId).toBe('42');
    expect(s2.detach).toHaveBeenCalledTimes(1);
    expect(page2.createCDPSession).toHaveBeenCalledTimes(1);
  });
});
