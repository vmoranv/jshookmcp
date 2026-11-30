import { describe, expect, it, vi } from 'vitest';
import { V8InspectorClient } from '../../../src/modules/v8-inspector/V8InspectorClient';

type SessionSendHandler = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

function createSession(sendHandler: SessionSendHandler) {
  return {
    send: vi.fn(sendHandler),
    on: vi.fn(),
    off: vi.fn(),
    detach: vi.fn().mockResolvedValue(undefined),
  };
}

function createClient(sendHandler: SessionSendHandler) {
  const session = createSession(sendHandler);
  const page = {
    createCDPSession: vi.fn().mockResolvedValue(session),
  };
  const getPage = vi.fn().mockResolvedValue(page);
  const client = new V8InspectorClient(getPage);
  return { client, getPage, page, session };
}

describe('V8InspectorClient.getHeapUsage', () => {
  it('uses Runtime.getHeapUsage when available and fills limit from performance.memory', async () => {
    const { client } = createClient(async (method) => {
      if (method === 'HeapProfiler.enable') {
        return {};
      }
      if (method === 'Runtime.getHeapUsage') {
        return { usedSize: 128, totalSize: 256 };
      }
      if (method === 'Runtime.evaluate') {
        return {
          result: {
            value: {
              jsHeapSizeUsed: 128,
              jsHeapSizeTotal: 256,
              jsHeapSizeLimit: 512,
            },
          },
        };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await expect(client.getHeapUsage()).resolves.toEqual({
      jsHeapSizeUsed: 128,
      jsHeapSizeTotal: 256,
      jsHeapSizeLimit: 512,
    });
  });

  it('falls back to Performance.getMetrics when Runtime.getHeapUsage is unavailable', async () => {
    const { client } = createClient(async (method) => {
      if (method === 'HeapProfiler.enable') {
        return {};
      }
      if (method === 'Runtime.getHeapUsage' || method === 'HeapProfiler.getHeapUsage') {
        throw new Error(`${method} unavailable`);
      }
      if (method === 'Performance.getMetrics') {
        return {
          metrics: [
            { name: 'JSHeapUsedSize', value: 321 },
            { name: 'JSHeapTotalSize', value: 654 },
          ],
        };
      }
      if (method === 'Runtime.evaluate') {
        return {
          result: {
            value: {
              jsHeapSizeLimit: 999,
            },
          },
        };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await expect(client.getHeapUsage()).resolves.toEqual({
      jsHeapSizeUsed: 321,
      jsHeapSizeTotal: 654,
      jsHeapSizeLimit: 999,
    });
  });

  it('parses nested Runtime.evaluate values when other heap usage probes fail', async () => {
    const { client } = createClient(async (method) => {
      if (method === 'HeapProfiler.enable') {
        return {};
      }
      if (
        method === 'Runtime.getHeapUsage' ||
        method === 'HeapProfiler.getHeapUsage' ||
        method === 'Performance.getMetrics'
      ) {
        throw new Error(`${method} unavailable`);
      }
      if (method === 'Runtime.evaluate') {
        return {
          result: {
            value: {
              jsHeapSizeUsed: 11,
              jsHeapSizeTotal: 22,
              jsHeapSizeLimit: 33,
            },
          },
        };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await expect(client.getHeapUsage()).resolves.toEqual({
      jsHeapSizeUsed: 11,
      jsHeapSizeTotal: 22,
      jsHeapSizeLimit: 33,
    });
  });

  it('throws when no heap usage metrics are available', async () => {
    const { client } = createClient(async (method) => {
      if (method === 'HeapProfiler.enable') {
        return {};
      }
      if (
        method === 'Runtime.getHeapUsage' ||
        method === 'HeapProfiler.getHeapUsage' ||
        method === 'Performance.getMetrics' ||
        method === 'Runtime.evaluate'
      ) {
        throw new Error(`${method} unavailable`);
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await expect(client.getHeapUsage()).rejects.toThrow(
      'V8InspectorClient: heap usage metrics unavailable',
    );
  });
});

describe('V8InspectorClient.getObjectByObjectId', () => {
  it('inspects runtime object ids via Runtime.getProperties', async () => {
    const { client, session } = createClient(async (method) => {
      if (method === 'Runtime.getProperties') {
        return {
          result: [
            { name: 'marker', value: { type: 'string', value: 'runtime-audit' } },
            { name: 'count', value: { type: 'number', value: 2 } },
          ],
          internalProperties: [{ name: '[[Prototype]]', value: { type: 'object' } }],
        };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await expect(client.getObjectByObjectId('runtime-object-id')).resolves.toEqual({
      kind: 'runtime-object',
      properties: [
        { name: 'marker', value: { type: 'string', value: 'runtime-audit' } },
        { name: 'count', value: { type: 'number', value: 2 } },
      ],
      internalProperties: [{ name: '[[Prototype]]', value: { type: 'object' } }],
      privateProperties: [],
    });
    expect(session.send).toHaveBeenCalledWith('Runtime.getProperties', {
      objectId: 'runtime-object-id',
      ownProperties: true,
      accessorPropertiesOnly: false,
      generatePreview: true,
    });
  });

  it('falls back to HeapProfiler.getObjectByHeapObjectId when runtime inspection fails', async () => {
    const { client, session } = createClient(async (method) => {
      if (method === 'Runtime.getProperties') {
        throw new Error('not a runtime object id');
      }
      if (method === 'HeapProfiler.getObjectByHeapObjectId') {
        return { result: { type: 'object', description: 'HeapObject' } };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await expect(client.getObjectByObjectId('1:42')).resolves.toEqual({
      result: { type: 'object', description: 'HeapObject' },
    });
    expect(session.send).toHaveBeenCalledWith('HeapProfiler.getObjectByHeapObjectId', {
      objectId: '1:42',
    });
  });
});

describe('V8InspectorClient heap object console helpers', () => {
  it('maps a Runtime objectId to a heap snapshot object id', async () => {
    const { client, session } = createClient(async (method) => {
      if (method === 'HeapProfiler.enable') return {};
      if (method === 'HeapProfiler.getHeapObjectId') return { heapSnapshotObjectId: '1:42' };
      throw new Error(`Unexpected method ${method}`);
    });

    await expect(client.getHeapObjectId('runtime-7')).resolves.toBe('1:42');
    expect(session.send).toHaveBeenCalledWith('HeapProfiler.getHeapObjectId', {
      objectId: 'runtime-7',
    });
  });

  it('treats V8 unknown-object id 0 as an unmapped object', async () => {
    const { client } = createClient(async (method) => {
      if (method === 'HeapProfiler.enable') return {};
      if (method === 'HeapProfiler.startTrackingHeapObjects') return {};
      if (method === 'HeapProfiler.disable') return {};
      if (method === 'HeapProfiler.getHeapObjectId') return { heapSnapshotObjectId: '0' };
      throw new Error(`Unexpected method ${method}`);
    });

    await expect(client.getHeapObjectId('runtime-7')).resolves.toBeNull();
  });

  it('registers a heap object and verifies the $0 console reference', async () => {
    const { client, session } = createClient(async (method) => {
      if (method === 'HeapProfiler.enable') return {};
      if (method === 'HeapProfiler.addInspectedHeapObject') return {};
      if (method === 'Runtime.evaluate') {
        return {
          result: { type: 'object', className: 'JshookHeapProbe', description: 'JshookHeapProbe' },
        };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await expect(client.addInspectedHeapObject('1:42')).resolves.toEqual({
      added: true,
      heapObjectId: '1:42',
      verification: {
        verified: true,
        type: 'object',
        className: 'JshookHeapProbe',
        description: 'JshookHeapProbe',
      },
    });
    expect(session.send).toHaveBeenCalledWith('HeapProfiler.addInspectedHeapObject', {
      heapObjectId: '1:42',
    });
    expect(session.send).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: '$0',
      includeCommandLineAPI: true,
      returnByValue: false,
      generatePreview: true,
    });
  });

  it('returns added=false when addInspectedHeapObject is rejected', async () => {
    const { client } = createClient(async (method) => {
      if (method === 'HeapProfiler.enable') return {};
      if (method === 'HeapProfiler.addInspectedHeapObject') {
        throw new Error('heap object not found');
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await expect(client.addInspectedHeapObject('stale')).resolves.toEqual({
      added: false,
      error: 'heap object not found',
    });
  });
});

describe('V8InspectorClient expression-based heap mapping', () => {
  it('evaluates then maps an object in one session', async () => {
    const { client, session } = createClient(async (method) => {
      if (method === 'HeapProfiler.enable') return {};
      if (method === 'Runtime.evaluate') {
        return {
          result: { type: 'object', objectId: 'runtime-1', description: 'JshookHeapProbe' },
        };
      }
      if (method === 'HeapProfiler.getHeapObjectId') return { heapSnapshotObjectId: '1:99' };
      throw new Error(`Unexpected method ${method}`);
    });

    await expect(client.getHeapObjectIdFromExpression('globalThis.__probe')).resolves.toEqual({
      runtimeObjectId: 'runtime-1',
      heapSnapshotObjectId: '1:99',
    });
    expect(session.send).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: 'globalThis.__probe',
      returnByValue: false,
      awaitPromise: true,
    });
    expect(session.send).toHaveBeenCalledWith('HeapProfiler.getHeapObjectId', {
      objectId: 'runtime-1',
    });
  });

  it('inspects the mapped heap object before clearing tracking state', async () => {
    const { client, session } = createClient(async (method) => {
      if (method === 'HeapProfiler.enable') return {};
      if (method === 'HeapProfiler.startTrackingHeapObjects') return {};
      if (method === 'HeapProfiler.disable') return {};
      if (method === 'Runtime.evaluate') {
        return { result: { type: 'object', objectId: 'runtime-1' } };
      }
      if (method === 'HeapProfiler.getHeapObjectId') return { heapSnapshotObjectId: '1:99' };
      if (method === 'HeapProfiler.getObjectByHeapObjectId') {
        return { result: { type: 'object', className: 'JshookHeapProbe' } };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await expect(client.getHeapObjectIdFromExpression('globalThis.__probe', true)).resolves.toEqual(
      {
        runtimeObjectId: 'runtime-1',
        heapSnapshotObjectId: '1:99',
        objectData: { result: { type: 'object', className: 'JshookHeapProbe' } },
      },
    );
    expect(session.send).toHaveBeenCalledWith('HeapProfiler.getObjectByHeapObjectId', {
      objectId: '1:99',
    });
  });

  it('binds the inspected object to a global handle and verifies it in a fresh session', async () => {
    const primary = createSession(async (method, params) => {
      if (method === 'HeapProfiler.enable') return {};
      if (method === 'HeapProfiler.startTrackingHeapObjects') return {};
      if (method === 'HeapProfiler.disable') return {};
      if (method === 'HeapProfiler.getHeapObjectId') return { heapSnapshotObjectId: '1:99' };
      if (method === 'HeapProfiler.addInspectedHeapObject') return {};
      if (method === 'Runtime.evaluate') {
        const expression = String(params?.['expression'] ?? '');
        if (expression === 'globalThis.__probe') {
          return { result: { type: 'object', objectId: 'runtime-1' } };
        }
        return {
          result: {
            type: 'object',
            className: 'JshookHeapProbe',
            description: 'JshookHeapProbe',
          },
        };
      }
      throw new Error(`Unexpected method ${method}`);
    });
    const fresh = createSession(async (method) => {
      if (method === 'Runtime.evaluate') {
        return { result: { type: 'object', className: 'JshookHeapProbe' } };
      }
      throw new Error(`Unexpected method ${method}`);
    });
    const page = {
      createCDPSession: vi.fn().mockResolvedValueOnce(primary).mockResolvedValueOnce(fresh),
    };
    const client = new V8InspectorClient(vi.fn().mockResolvedValue(page));

    const result = await client.addInspectedHeapObject(
      undefined,
      'globalThis.__probe',
      '__jshookHeapProbe',
    );

    expect(result).toMatchObject({
      added: true,
      heapObjectId: '1:99',
      globalHandle: {
        name: '__jshookHeapProbe',
        assigned: true,
        sameSession: { verified: true, className: 'JshookHeapProbe' },
        freshSession: { verified: true, className: 'JshookHeapProbe' },
      },
    });
    expect(primary.send).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: 'globalThis["__jshookHeapProbe"] = $0; globalThis["__jshookHeapProbe"]',
      includeCommandLineAPI: true,
      returnByValue: false,
      generatePreview: true,
    });
    expect(fresh.send).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: 'globalThis["__jshookHeapProbe"]',
      includeCommandLineAPI: false,
      returnByValue: false,
      generatePreview: true,
    });
    expect(fresh.detach).toHaveBeenCalled();
  });

  it('evaluates, maps and verifies an expression in addInspectedHeapObject', async () => {
    let runtimeEvaluations = 0;
    const { client } = createClient(async (method) => {
      if (method === 'HeapProfiler.enable') return {};
      if (method === 'HeapProfiler.startTrackingHeapObjects') return {};
      if (method === 'HeapProfiler.disable') return {};
      if (method === 'Runtime.evaluate') {
        runtimeEvaluations += 1;
        if (runtimeEvaluations === 1) {
          return { result: { type: 'object', objectId: 'runtime-1' } };
        }
        return {
          result: { type: 'object', className: 'JshookHeapProbe', description: 'JshookHeapProbe' },
        };
      }
      if (method === 'HeapProfiler.getHeapObjectId') return { heapSnapshotObjectId: '1:99' };
      if (method === 'HeapProfiler.addInspectedHeapObject') return {};
      throw new Error(`Unexpected method ${method}`);
    });

    await expect(
      client.addInspectedHeapObject(undefined, 'globalThis.__jshookHeapProbe'),
    ).resolves.toEqual({
      added: true,
      heapObjectId: '1:99',
      verification: {
        verified: true,
        type: 'object',
        className: 'JshookHeapProbe',
        description: 'JshookHeapProbe',
      },
    });
  });
});
