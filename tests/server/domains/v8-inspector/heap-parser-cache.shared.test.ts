import { afterEach, describe, expect, it } from 'vitest';
import {
  getCachedHeapParser,
  loadParsedHeapSnapshot,
} from '@server/domains/v8-inspector/handlers/heap-parser-cache';
import {
  clearSnapshotCache,
  getFileSnapshotCache,
  getSnapshotCache,
  storeSnapshot,
} from '@server/domains/v8-inspector/handlers/heap-snapshot';
import { handleHeapRetainingPaths } from '@server/domains/v8-inspector/handlers/heap-query';

function makeMinimalSnapshotJson(): string {
  return JSON.stringify({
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
          ],
          'string',
          'number',
          'number',
          'number',
          'number',
          'number',
        ],
        edge_fields: ['type', 'name_or_index', 'to_node'],
        edge_types: [
          ['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak'],
          'string_or_number',
          'node',
        ],
      },
      node_count: 2,
      edge_count: 1,
    },
    nodes: [9, 1, 1, 0, 1, 0, 0, 3, 2, 2, 64, 0, 0, 0],
    edges: [2, 3, 7],
    strings: ['', '(GC roots)', 'TargetObj', 'propRef'],
  });
}

describe('V8 heap shared parser cache, TrackedSnapshotMap, and parent-pointer retaining paths', () => {
  afterEach(() => {
    clearSnapshotCache();
  });

  it('reuses one shared HeapSnapshotParser across loads and purges fileSnapshotCache on delete', async () => {
    const chunks: [string] = [makeMinimalSnapshotJson()];
    storeSnapshot({
      id: 'snap-shared-1',
      chunks,
      capturedAt: new Date().toISOString(),
      sizeBytes: chunks[0].length,
      simulated: false,
    });
    getFileSnapshotCache().set('/virtual/a.heapsnapshot', {
      key: '100:200',
      snapshotId: 'snap-shared-1',
    });

    const first = await loadParsedHeapSnapshot('snap-shared-1');
    const second = await loadParsedHeapSnapshot('snap-shared-1');
    expect(first.parser).toBe(second.parser);
    expect(getCachedHeapParser(chunks)).toBe(first.parser);

    const pathsResult = await handleHeapRetainingPaths({
      snapshotId: 'snap-shared-1',
      nodeId: 2,
    });
    expect(pathsResult['paths']).toHaveLength(1);

    getSnapshotCache().delete('snap-shared-1');
    expect(getFileSnapshotCache().has('/virtual/a.heapsnapshot')).toBe(false);
  });
});
