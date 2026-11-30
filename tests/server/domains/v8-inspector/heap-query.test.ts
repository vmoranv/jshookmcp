import { beforeEach, describe, expect, it, vi } from 'vitest';
import { V8InspectorHandlers } from '@server/domains/v8-inspector/index';
import {
  clearSnapshotCache,
  storeSnapshot,
} from '@server/domains/v8-inspector/handlers/heap-snapshot';
import { V8InspectorClient } from '@modules/v8-inspector/V8InspectorClient';
import type { MCPServerContext } from '@server/MCPServer.context';
import type { ToolResponse } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';

const SNAPSHOT_ID = 'snap-heap-query';

interface FixtureNode {
  id: number;
  name: string;
  typeIdx: number;
  selfSize: number;
}

interface FixtureEdge {
  from: number;
  to: number;
  label: string;
}

const NODE_TYPES = [
  'hidden',
  'array',
  'string',
  'object',
  'code',
  'closure',
  'number',
  'native',
  'synthetic',
  'concatenated string',
  'sliced string',
  'symbol',
  'bigint',
  'internal',
];

const EDGE_TYPES = ['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak'];

/** Build a minimal standard-format V8 snapshot (flat node/edge arrays). */
function buildSnapshot(nodes: FixtureNode[], edges: FixtureEdge[]): string {
  const strings: string[] = [];
  const stringIndex = (value: string): number => {
    const existing = strings.indexOf(value);
    if (existing >= 0) return existing;
    strings.push(value);
    return strings.length - 1;
  };

  const edgeCounts = new Map<number, number>();
  for (const edge of edges) {
    edgeCounts.set(edge.from, (edgeCounts.get(edge.from) ?? 0) + 1);
  }

  const offsetById = new Map<number, number>();
  const flatNodes: number[] = [];
  nodes.forEach((node, index) => {
    offsetById.set(node.id, index * 6);
    flatNodes.push(
      node.typeIdx,
      stringIndex(node.name),
      node.id,
      node.selfSize,
      edgeCounts.get(node.id) ?? 0,
      0,
    );
  });

  const flatEdges: number[] = [];
  for (const edge of edges) {
    // type 2 = 'property', so name_or_index resolves through the strings table.
    flatEdges.push(2, stringIndex(edge.label), offsetById.get(edge.to) ?? 0);
  }

  return JSON.stringify({
    snapshot: {
      meta: {
        node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'trace_node_id'],
        node_types: [NODE_TYPES, 'hidden'],
        edge_fields: ['type', 'name_or_index', 'to_node'],
        edge_types: [EDGE_TYPES, 'context'],
      },
      node_count: nodes.length,
      edge_count: edges.length,
    },
    nodes: flatNodes,
    edges: flatEdges,
    strings,
  });
}

const NODES: FixtureNode[] = [
  { id: 1, name: '(GC roots)', typeIdx: 8, selfSize: 0 },
  { id: 2, name: 'Root', typeIdx: 3, selfSize: 100 },
  { id: 3, name: 'App', typeIdx: 3, selfSize: 200 },
  { id: 4, name: 'Widget', typeIdx: 3, selfSize: 40 },
  { id: 5, name: 'Widget', typeIdx: 3, selfSize: 30 },
  { id: 6, name: 'Widget', typeIdx: 3, selfSize: 20 },
  { id: 7, name: 'Array', typeIdx: 1, selfSize: 32 },
  { id: 8, name: 'hello', typeIdx: 2, selfSize: 8 },
  { id: 9, name: 'Detached HTMLDivElement', typeIdx: 3, selfSize: 24 },
  { id: 10, name: 'Cache', typeIdx: 3, selfSize: 500 },
  { id: 11, name: 'Buffer', typeIdx: 3, selfSize: 400 },
];

const EDGES: FixtureEdge[] = [
  { from: 1, to: 2, label: 'root' },
  { from: 2, to: 3, label: 'app' },
  { from: 2, to: 10, label: 'cache' },
  { from: 3, to: 4, label: 'widgetA' },
  { from: 3, to: 5, label: 'widgetB' },
  { from: 3, to: 7, label: 'items' },
  { from: 3, to: 9, label: 'detached' },
  { from: 5, to: 6, label: 'widgetC' },
  { from: 7, to: 8, label: 'element' },
  { from: 10, to: 11, label: 'buffer' },
];

describe('v8 heap query tools', () => {
  let handlers: V8InspectorHandlers;

  async function call(toolName: string, args: Record<string, unknown>) {
    const response = (await handlers.handle(toolName, args)) as ToolResponse;
    return parseJson<Record<string, unknown>>(getResponseText(response));
  }

  beforeEach(() => {
    clearSnapshotCache();
    const mockCtx = {
      eventBus: { emit: vi.fn() },
    } as unknown as MCPServerContext;
    handlers = new V8InspectorHandlers({
      ctx: mockCtx,
      client: new V8InspectorClient(undefined),
    });
    const chunk = buildSnapshot(NODES, EDGES);
    storeSnapshot({
      id: SNAPSHOT_ID,
      chunks: [chunk],
      capturedAt: new Date(1_700_000_000_000).toISOString(),
      sizeBytes: chunk.length,
    });
  });

  describe('v8_heap_class_nodes', () => {
    it('filters one exact class, sorts by retained size, and paginates', async () => {
      const body = await call('v8_heap_class_nodes', {
        snapshotId: SNAPSHOT_ID,
        className: 'Widget',
      });

      expect(body['success']).toBe(true);
      expect(body['className']).toBe('Widget');
      expect(body['total']).toBe(3);
      expect(body['offset']).toBe(0);
      expect(body['limit']).toBe(100);
      const nodes = body['nodes'] as Array<Record<string, unknown>>;
      expect(nodes.map((node) => node['id'])).toEqual([5, 4, 6]);
      expect(nodes[0]).toMatchObject({
        id: 5,
        name: 'Widget',
        type: 'object',
        selfSize: 30,
        retainedSize: 50,
        edgeCount: 1,
      });

      const page = await call('v8_heap_class_nodes', {
        snapshotId: SNAPSHOT_ID,
        className: 'Widget',
        offset: 1,
        limit: 2,
      });
      expect(page['total']).toBe(3);
      expect((page['nodes'] as Array<Record<string, unknown>>).map((node) => node['id'])).toEqual([
        4, 6,
      ]);
    });

    it('applies minRetainedSize and reports an unknown snapshot as NOT_FOUND', async () => {
      const filtered = await call('v8_heap_class_nodes', {
        snapshotId: SNAPSHOT_ID,
        className: 'Widget',
        minRetainedSize: 45,
      });
      expect(filtered['total']).toBe(1);
      expect(
        (filtered['nodes'] as Array<Record<string, unknown>>).map((node) => node['id']),
      ).toEqual([5]);

      const missing = await call('v8_heap_class_nodes', {
        snapshotId: 'missing-snapshot',
        className: 'Widget',
      });
      expect(missing['success']).toBe(false);
      expect(missing['code']).toBe('NOT_FOUND');
    });
  });

  describe('v8_heap_dominators', () => {
    it('walks the immediate-dominator chain in order with depths', async () => {
      const body = await call('v8_heap_dominators', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 6,
      });

      expect(body['success']).toBe(true);
      expect(body['nodeId']).toBe(6);
      const chain = body['chain'] as Array<Record<string, unknown>>;
      expect(chain.map((row) => row['id'])).toEqual([6, 5, 3, 2, 1]);
      expect(chain.map((row) => row['chainDepth'])).toEqual([0, 1, 2, 3, 4]);
      expect(chain[0]).toMatchObject({ name: 'Widget', selfSize: 20, retainedSize: 20 });
      expect(chain[1]).toMatchObject({ name: 'Widget', retainedSize: 50 });
      expect(chain[4]).toMatchObject({ name: '(GC roots)', retainedSize: 1354 });
    });

    it('rejects an unknown node as NOT_FOUND', async () => {
      const body = await call('v8_heap_dominators', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 999,
      });
      expect(body['success']).toBe(false);
      expect(body['code']).toBe('NOT_FOUND');
    });
  });

  describe('v8_heap_retaining_paths', () => {
    it('finds the shortest reference path back to a GC root', async () => {
      const body = await call('v8_heap_retaining_paths', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 6,
      });

      expect(body['success']).toBe(true);
      expect(body['nodeId']).toBe(6);
      const paths = body['paths'] as Array<{
        path: Array<Record<string, unknown>>;
        length: number;
      }>;
      expect(paths).toHaveLength(1);
      expect(paths[0]!.length).toBe(5);
      expect(paths[0]!.path.map((entry) => entry['id'])).toEqual([6, 5, 3, 2, 1]);
      expect(paths[0]!.path.map((entry) => entry['edgeName'])).toEqual([
        '',
        'widgetC',
        'widgetB',
        'app',
        'root',
      ]);
      expect(paths[0]!.path[0]).toMatchObject({ name: 'Widget', className: 'Widget' });
      expect(paths[0]!.path[4]).toMatchObject({ name: '(GC roots)' });
    });

    it('honours maxDepth and reports an unknown node as NOT_FOUND', async () => {
      const shallow = await call('v8_heap_retaining_paths', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 6,
        maxDepth: 2,
      });
      expect(shallow['success']).toBe(true);
      expect(shallow['paths']).toEqual([]);

      const missing = await call('v8_heap_retaining_paths', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 999,
      });
      expect(missing['success']).toBe(false);
      expect(missing['code']).toBe('NOT_FOUND');
    });
  });

  describe('v8_heap_query_objects', () => {
    it('matches className as a case-insensitive regex and combines predicates', async () => {
      const widgets = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        className: 'widget',
      });
      expect(widgets['success']).toBe(true);
      expect(widgets['total']).toBe(3);
      expect(
        (widgets['nodes'] as Array<Record<string, unknown>>).map((node) => node['id']),
      ).toEqual([5, 4, 6]);

      const combined = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        className: '^Widget$',
        type: 'object',
        nameIncludes: 'widg',
        minRetainedSize: 35,
      });
      // Node 6 (retained 20) is excluded by minRetainedSize.
      expect(combined['total']).toBe(2);
      expect(
        (combined['nodes'] as Array<Record<string, unknown>>).map((node) => node['id']),
      ).toEqual([5, 4]);
    });

    it('filters by propertyName, isDetached, and minRetainedSize', async () => {
      const byProperty = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        propertyName: 'WIDGETC',
      });
      expect(
        (byProperty['nodes'] as Array<Record<string, unknown>>).map((node) => node['id']),
      ).toEqual([5]);

      const detached = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        isDetached: true,
      });
      expect(detached['total']).toBe(1);
      expect((detached['nodes'] as Array<Record<string, unknown>>)[0]).toMatchObject({
        id: 9,
        name: 'Detached HTMLDivElement',
      });

      const notDetached = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        isDetached: false,
      });
      expect(notDetached['total']).toBe(NODES.length - 1);

      const large = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        minRetainedSize: 400,
      });
      expect((large['nodes'] as Array<Record<string, unknown>>).map((node) => node['id'])).toEqual([
        1, 2, 10, 11,
      ]);
    });

    it('sorts by selfSize or name and paginates', async () => {
      const bySelfSize = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        className: '^Widget$',
        sortBy: 'selfSize',
      });
      expect(bySelfSize['sortBy']).toBe('selfSize');
      expect(
        (bySelfSize['nodes'] as Array<Record<string, unknown>>).map((node) => node['id']),
      ).toEqual([4, 5, 6]);

      const byName = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        className: '^(Widget|Array|Cache)$',
        sortBy: 'name',
      });
      expect(
        (byName['nodes'] as Array<Record<string, unknown>>).map((node) => node['name']),
      ).toEqual(['Array', 'Cache', 'Widget', 'Widget', 'Widget']);

      const page = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        limit: 2,
        offset: 1,
      });
      expect(page['total']).toBe(11);
      expect(page['offset']).toBe(1);
      expect(page['limit']).toBe(2);
      expect((page['nodes'] as Array<Record<string, unknown>>).map((node) => node['id'])).toEqual([
        2, 10,
      ]);
    });

    it('rejects an invalid className regex as VALIDATION', async () => {
      const body = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        className: '[',
      });
      expect(body['success']).toBe(false);
      expect(body['code']).toBe('VALIDATION');
    });
  });
});
