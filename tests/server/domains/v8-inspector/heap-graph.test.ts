import { beforeEach, describe, expect, it, vi } from 'vitest';
import { V8InspectorHandlers } from '@server/domains/v8-inspector/index';
import {
  clearSnapshotCache,
  storeSnapshot,
} from '@server/domains/v8-inspector/handlers/heap-snapshot';
import { v8InspectorTools } from '@server/domains/v8-inspector/definitions';
import manifest from '@server/domains/v8-inspector/manifest';
import { V8InspectorClient } from '@modules/v8-inspector/V8InspectorClient';
import type { MCPServerContext } from '@server/MCPServer.context';
import type { ToolResponse } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';

const SNAPSHOT_ID = 'snap-heap-graph';

const LONG_VALUE = 'L'.repeat(220);
const DUPLICATE_VALUE = 'duplicated-payload-'.padEnd(80, 'x');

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
  { id: 1, name: 'Object', typeIdx: 3, selfSize: 100 },
  { id: 2, name: 'Widget', typeIdx: 3, selfSize: 40 },
  { id: 3, name: 'Array', typeIdx: 1, selfSize: 32 },
  { id: 4, name: 'hello', typeIdx: 2, selfSize: 8 },
  { id: 5, name: DUPLICATE_VALUE, typeIdx: 2, selfSize: 80 },
  { id: 6, name: DUPLICATE_VALUE, typeIdx: 2, selfSize: 80 },
  { id: 7, name: 'short', typeIdx: 2, selfSize: 16 },
  { id: 8, name: 'short', typeIdx: 2, selfSize: 16 },
  { id: 9, name: LONG_VALUE, typeIdx: 2, selfSize: 300 },
  { id: 10, name: LONG_VALUE, typeIdx: 2, selfSize: 300 },
  { id: 11, name: 'Detached HTMLDivElement', typeIdx: 3, selfSize: 24 },
];

const EDGES: FixtureEdge[] = [
  { from: 1, to: 2, label: 'child' },
  { from: 1, to: 3, label: 'list' },
  { from: 2, to: 4, label: 'value' },
];

describe('v8 heap graph tools', () => {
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

  describe('v8_heap_snapshot_edges', () => {
    it('returns outgoing edges with edge label and target class', async () => {
      const body = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 1,
      });

      expect(body['success']).toBe(true);
      expect(body['snapshotId']).toBe(SNAPSHOT_ID);
      expect(body['nodeId']).toBe(1);
      expect(body['direction']).toBe('out');
      expect(body['totalEdges']).toBe(2);
      expect(body['truncated']).toBe(false);
      expect(body['edges']).toEqual([
        { toNodeId: 2, toName: 'child', toClassName: 'Widget', type: 'property' },
        { toNodeId: 3, toName: 'list', toClassName: 'Array', type: 'property' },
      ]);
    });

    it('returns incoming edges and flags truncation at the limit', async () => {
      const full = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 2,
        direction: 'in',
      });
      expect(full['edges']).toEqual([
        { fromNodeId: 1, fromName: 'child', fromClassName: 'Object', type: 'property' },
      ]);
      expect(full['totalEdges']).toBe(1);
      expect(full['truncated']).toBe(false);

      const limited = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 1,
        limit: 1,
      });
      expect(limited['edges']).toHaveLength(1);
      expect(limited['totalEdges']).toBe(2);
      expect(limited['truncated']).toBe(true);
    });

    it('sorts edges by neighbor retained size, shallow size, or name', async () => {
      const byRetained = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 1,
        sortBy: 'retainedSize',
      });
      expect(
        (byRetained['edges'] as Array<{ toNodeId: number }>).map((row) => row.toNodeId),
      ).toEqual([2, 3]);
      expect((byRetained['edges'] as Array<{ retainedSize: number }>)[0]?.retainedSize).toBe(48);
      expect(byRetained['sortBy']).toBe('retainedSize');

      const bySelf = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 1,
        sortBy: 'selfSize',
      });
      expect((bySelf['edges'] as Array<{ toNodeId: number }>).map((row) => row.toNodeId)).toEqual([
        2, 3,
      ]);
      expect((bySelf['edges'] as Array<{ selfSize: number }>)[0]?.selfSize).toBe(40);

      const byName = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 1,
        sortBy: 'name',
      });
      expect(
        (byName['edges'] as Array<{ toClassName: string }>).map((row) => row.toClassName),
      ).toEqual(['Array', 'Widget']);
    });

    it('filters by minRetainedSize and excludes primitive neighbors', async () => {
      const retained = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 1,
        minRetainedSize: 40,
      });
      expect(retained['totalEdges']).toBe(1);
      expect((retained['edges'] as Array<{ toNodeId: number }>)[0]?.toNodeId).toBe(2);

      const filtered = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 2,
        excludePrimitives: true,
      });
      expect(filtered['success']).toBe(true);
      expect(filtered['totalEdges']).toBe(0);
      expect(filtered['edges']).toEqual([]);
    });

    it('paginates edges with pageIdx and flagging remaining pages', async () => {
      const first = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 1,
        limit: 1,
        pageIdx: 0,
      });
      expect((first['edges'] as Array<{ toNodeId: number }>)[0]?.toNodeId).toBe(2);
      expect(first).not.toHaveProperty('pageIdx');
      expect(first['truncated']).toBe(true);

      const second = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 1,
        limit: 1,
        pageIdx: 1,
      });
      expect((second['edges'] as Array<{ toNodeId: number }>)[0]?.toNodeId).toBe(3);
      expect(second['totalEdges']).toBe(2);
      expect(second['pageIdx']).toBe(1);
      expect(second['truncated']).toBe(false);

      const beyond = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 1,
        limit: 2,
        pageIdx: 1,
      });
      expect(beyond['edges']).toEqual([]);
      expect(beyond['truncated']).toBe(false);
    });

    it('rejects an invalid sortBy', async () => {
      const body = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 1,
        sortBy: 'size',
      });
      expect(body['success']).toBe(false);
      expect(body['code']).toBe('VALIDATION');
    });

    it('rejects an invalid direction', async () => {
      const body = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 1,
        direction: 'sideways',
      });
      expect(body['success']).toBe(false);
      expect(body['code']).toBe('VALIDATION');
    });

    it('rejects a missing or non-positive nodeId', async () => {
      const missing = await call('v8_heap_snapshot_edges', { snapshotId: SNAPSHOT_ID });
      expect(missing['success']).toBe(false);
      expect(missing['code']).toBe('VALIDATION');

      const negative = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: -3,
      });
      expect(negative['success']).toBe(false);
      expect(negative['code']).toBe('VALIDATION');
    });

    it('reports an unknown snapshot or node as NOT_FOUND', async () => {
      const unknownSnapshot = await call('v8_heap_snapshot_edges', {
        snapshotId: 'missing-snapshot',
        nodeId: 1,
      });
      expect(unknownSnapshot['success']).toBe(false);
      expect(unknownSnapshot['code']).toBe('NOT_FOUND');

      const unknownNode = await call('v8_heap_snapshot_edges', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 999,
      });
      expect(unknownNode['success']).toBe(false);
      expect(unknownNode['code']).toBe('NOT_FOUND');
    });
  });

  describe('v8_heap_snapshot_node', () => {
    it('returns node details with degree counts and an edge preview', async () => {
      const body = await call('v8_heap_snapshot_node', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 2,
      });

      expect(body['success']).toBe(true);
      expect(body).toMatchObject({
        snapshotId: SNAPSHOT_ID,
        nodeId: 2,
        name: 'Widget',
        className: 'Widget',
        type: 'object',
        selfSize: 40,
        retainerCount: 1,
        edgeCount: 1,
        detachedDOMTree: false,
      });
      expect(typeof body['retainedSize']).toBe('number');
      expect(body['retainedSize'] as number).toBeGreaterThanOrEqual(40);
      expect(body['edgesPreview']).toEqual([
        { toNodeId: 4, toName: 'value', toClassName: 'hello', type: 'property' },
      ]);
    });

    it('flags detached DOM tree nodes by their name marker', async () => {
      const body = await call('v8_heap_snapshot_node', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 11,
      });

      expect(body['success']).toBe(true);
      expect(body['detachedDOMTree']).toBe(true);
      expect(body['edgeCount']).toBe(0);
      expect(body['retainerCount']).toBe(0);
      expect(body['edgesPreview']).toEqual([]);
    });

    it('rejects a missing nodeId and an unknown node', async () => {
      const missing = await call('v8_heap_snapshot_node', { snapshotId: SNAPSHOT_ID });
      expect(missing['success']).toBe(false);
      expect(missing['code']).toBe('VALIDATION');

      const unknown = await call('v8_heap_snapshot_node', {
        snapshotId: SNAPSHOT_ID,
        nodeId: 999,
      });
      expect(unknown['success']).toBe(false);
      expect(unknown['code']).toBe('NOT_FOUND');
    });
  });

  describe('v8_heap_duplicate_strings', () => {
    it('groups repeated strings by total size and masks long values', async () => {
      const body = await call('v8_heap_duplicate_strings', { snapshotId: SNAPSHOT_ID });

      expect(body['success']).toBe(true);
      expect(body['scanned']).toBe(7);
      expect(body['truncated']).toBe(false);
      const groups = body['groups'] as Array<{
        value: string;
        count: number;
        totalSize: number;
      }>;
      expect(groups).toHaveLength(2);
      expect(groups[0]).toEqual({
        value: `${'L'.repeat(100)}… (220 chars)`,
        count: 2,
        totalSize: 600,
      });
      expect(groups[1]).toEqual({
        value: DUPLICATE_VALUE,
        count: 2,
        totalSize: 160,
      });
    });

    it('honors minCount, minSize, and limit', async () => {
      const highCount = await call('v8_heap_duplicate_strings', {
        snapshotId: SNAPSHOT_ID,
        minCount: 3,
      });
      expect(highCount['groups']).toEqual([]);

      const highSize = await call('v8_heap_duplicate_strings', {
        snapshotId: SNAPSHOT_ID,
        minSize: 1000,
      });
      expect(highSize['groups']).toEqual([]);
      expect(highSize['scanned']).toBe(7);

      const limited = await call('v8_heap_duplicate_strings', {
        snapshotId: SNAPSHOT_ID,
        limit: 1,
      });
      expect(limited['groups']).toHaveLength(1);
      expect(limited['truncated']).toBe(true);
    });

    it('includes node ids only when maxNodeIds is positive', async () => {
      const withoutIds = await call('v8_heap_duplicate_strings', { snapshotId: SNAPSHOT_ID });
      const plainGroups = withoutIds['groups'] as Array<Record<string, unknown>>;
      expect(plainGroups[0]).not.toHaveProperty('nodeIds');

      const withIds = await call('v8_heap_duplicate_strings', {
        snapshotId: SNAPSHOT_ID,
        maxNodeIds: 1,
      });
      const idGroups = withIds['groups'] as Array<{ nodeIds: number[] }>;
      expect(idGroups[0]?.nodeIds).toEqual([9]);
      expect(idGroups[1]?.nodeIds).toEqual([5]);

      const capped = await call('v8_heap_duplicate_strings', {
        snapshotId: SNAPSHOT_ID,
        maxNodeIds: 2,
      });
      const cappedGroups = capped['groups'] as Array<{ nodeIds: number[] }>;
      expect(cappedGroups[0]?.nodeIds).toEqual([9, 10]);
      expect(cappedGroups[1]?.nodeIds).toEqual([5, 6]);
    });

    it('pages ranked groups with offset', async () => {
      const second = await call('v8_heap_duplicate_strings', {
        snapshotId: SNAPSHOT_ID,
        offset: 1,
        limit: 1,
      });
      const groups = second['groups'] as Array<{ value: string; count: number }>;
      expect(groups).toHaveLength(1);
      expect(groups[0]?.value).toBe(DUPLICATE_VALUE);
      expect(second['truncated']).toBe(false);

      const beyond = await call('v8_heap_duplicate_strings', {
        snapshotId: SNAPSHOT_ID,
        offset: 5,
      });
      expect(beyond['groups']).toEqual([]);
      expect(beyond['truncated']).toBe(false);
    });

    it('rejects a missing snapshotId', async () => {
      const body = await call('v8_heap_duplicate_strings', {});
      expect(body['success']).toBe(false);
      expect(body['code']).toBe('VALIDATION');
    });
  });

  describe('definitions and manifest wiring', () => {
    it('registers the three tools in definitions and manifest', () => {
      const expected = [
        'v8_heap_snapshot_edges',
        'v8_heap_snapshot_node',
        'v8_heap_duplicate_strings',
      ];
      const defined = v8InspectorTools.map((tool) => tool.name);
      const registered = manifest.registrations.map((registration) => registration.tool.name);
      for (const name of expected) {
        expect(defined).toContain(name);
        expect(registered).toContain(name);
      }

      const edgesTool = v8InspectorTools.find((tool) => tool.name === 'v8_heap_snapshot_edges');
      expect(edgesTool?.inputSchema.required).toEqual(expect.arrayContaining(['nodeId']));
      expect(edgesTool?.inputSchema.properties).toHaveProperty('filePath');
      expect(edgesTool?.inputSchema.properties).toHaveProperty('maxNameLength');
      expect(edgesTool?.inputSchema.properties).toHaveProperty('direction');
      expect(edgesTool?.inputSchema.properties).toHaveProperty('limit');
    });
  });
});
