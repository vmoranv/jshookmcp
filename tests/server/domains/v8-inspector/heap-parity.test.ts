import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { V8InspectorHandlers } from '@server/domains/v8-inspector/index';
import {
  clearSnapshotCache,
  storeSnapshot,
} from '@server/domains/v8-inspector/handlers/heap-snapshot';
import { parseByteSizeRange, sizeInRange } from '@server/domains/v8-inspector/handlers/heap-args';
import { V8InspectorClient } from '@modules/v8-inspector/V8InspectorClient';
import type { MCPServerContext } from '@server/MCPServer.context';
import type { ToolResponse } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';

const SNAPSHOT_ID = 'snap-heap-parity';
const LONG_NAME = 'A'.repeat(150);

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

interface FixtureNode {
  id: number;
  name: string;
  typeIdx: number;
  selfSize: number;
  /** V8 DOMLinkState: 0 unknown, 1 attached, 2 detached. */
  detachedness?: number;
}

interface FixtureEdge {
  from: number;
  to: number;
  label: string;
  /** Index into EDGE_TYPES; defaults to 'property'. */
  typeIdx?: number;
}

const NODES: FixtureNode[] = [
  { id: 1, name: '(GC roots)', typeIdx: 8, selfSize: 0 },
  { id: 2, name: 'system / Context', typeIdx: 0, selfSize: 16 },
  { id: 3, name: 'Detached HTMLDivElement', typeIdx: 3, selfSize: 24 },
  { id: 4, name: 'Widget', typeIdx: 3, selfSize: 40 },
  { id: 5, name: LONG_NAME, typeIdx: 3, selfSize: 10 },
];

const EDGES: FixtureEdge[] = [
  { from: 1, to: 2, label: 'context' },
  { from: 1, to: 3, label: 'detached' },
  { from: 1, to: 4, label: 'widget' },
  { from: 3, to: 5, label: 'payload' },
];

const NATIVE_CONTEXT_SNAPSHOT_ID = 'snap-native-context';
const INTERNAL_EDGE = 3;

/**
 * Two NativeContexts, two objects reached through the real
 * object -> map -> meta-map -> native_context chain, one shared object, and
 * one orphan. Edge names matter: attribution only follows `map` and
 * `native_context` internal edges.
 */
const NATIVE_CONTEXT_NODES: FixtureNode[] = [
  { id: 1, name: '(GC roots)', typeIdx: 8, selfSize: 0 },
  { id: 2, name: 'system / NativeContext / A', typeIdx: 7, selfSize: 100 },
  { id: 3, name: 'system / NativeContext / B', typeIdx: 7, selfSize: 100 },
  { id: 4, name: 'AObject', typeIdx: 3, selfSize: 10 },
  { id: 5, name: 'BObject', typeIdx: 3, selfSize: 10 },
  { id: 6, name: 'SharedObject', typeIdx: 3, selfSize: 10 },
  { id: 7, name: 'Orphan', typeIdx: 3, selfSize: 10 },
  { id: 8, name: 'MapA', typeIdx: 3, selfSize: 8 },
  { id: 9, name: 'MetaMapA', typeIdx: 3, selfSize: 8 },
  { id: 10, name: 'MapB', typeIdx: 3, selfSize: 8 },
  { id: 11, name: 'MetaMapB', typeIdx: 3, selfSize: 8 },
  { id: 12, name: 'MappedA', typeIdx: 3, selfSize: 10 },
  { id: 13, name: 'MappedB', typeIdx: 3, selfSize: 10 },
];

const NATIVE_CONTEXT_EDGES: FixtureEdge[] = [
  { from: 1, to: 2, label: 'root', typeIdx: INTERNAL_EDGE },
  { from: 1, to: 3, label: 'root', typeIdx: INTERNAL_EDGE },
  { from: 1, to: 7, label: 'root', typeIdx: INTERNAL_EDGE },
  { from: 2, to: 4, label: 'contains', typeIdx: INTERNAL_EDGE },
  { from: 2, to: 6, label: 'contains', typeIdx: INTERNAL_EDGE },
  { from: 3, to: 5, label: 'contains', typeIdx: INTERNAL_EDGE },
  { from: 3, to: 6, label: 'contains', typeIdx: INTERNAL_EDGE },
  { from: 12, to: 8, label: 'map', typeIdx: INTERNAL_EDGE },
  { from: 8, to: 9, label: 'map', typeIdx: INTERNAL_EDGE },
  { from: 9, to: 2, label: 'native_context', typeIdx: INTERNAL_EDGE },
  { from: 13, to: 10, label: 'map', typeIdx: INTERNAL_EDGE },
  { from: 10, to: 11, label: 'map', typeIdx: INTERNAL_EDGE },
  { from: 11, to: 3, label: 'native_context', typeIdx: INTERNAL_EDGE },
];

const DETACHED_STATE_SNAPSHOT_ID = 'snap-detached-state';
const DETACHED_STATE_NODES: FixtureNode[] = [
  { id: 1, name: '(GC roots)', typeIdx: 8, selfSize: 0 },
  { id: 2, name: 'Widget', typeIdx: 3, selfSize: 10, detachedness: 2 },
  { id: 3, name: 'Payload', typeIdx: 3, selfSize: 5 },
  { id: 4, name: 'Detached HTMLSpanElement', typeIdx: 3, selfSize: 10, detachedness: 1 },
  { id: 5, name: 'AttachedPayload', typeIdx: 3, selfSize: 5 },
];
const DETACHED_STATE_EDGES: FixtureEdge[] = [
  { from: 1, to: 2, label: 'detached' },
  { from: 2, to: 3, label: 'payload' },
  { from: 1, to: 4, label: 'named' },
  { from: 4, to: 5, label: 'payload' },
];

const EVENT_HANDLER_SNAPSHOT_ID = 'snap-event-handler';
const EVENT_HANDLER_NODES: FixtureNode[] = [
  { id: 1, name: '(GC roots)', typeIdx: 8, selfSize: 0 },
  { id: 2, name: 'V8EventListener', typeIdx: 7, selfSize: 10 },
  { id: 3, name: 'auditClickHandler', typeIdx: 5, selfSize: 10 },
  { id: 4, name: 'RetainedByHandler', typeIdx: 3, selfSize: 20 },
];
const EVENT_HANDLER_EDGES: FixtureEdge[] = [
  { from: 1, to: 2, label: 'listener' },
  { from: 2, to: 3, label: '1', typeIdx: 1 },
  { from: 3, to: 4, label: 'captured' },
];

const EVENT_HANDLER_CODE_SNAPSHOT_ID = 'snap-event-handler-code';
const EVENT_HANDLER_CODE_NODES: FixtureNode[] = [
  { id: 1, name: '(GC roots)', typeIdx: 8, selfSize: 0 },
  { id: 2, name: 'V8EventListener', typeIdx: 7, selfSize: 10 },
  { id: 3, name: 'FrameworkWrapper', typeIdx: 3, selfSize: 10 },
  { id: 4, name: 'wrappedHandler', typeIdx: 5, selfSize: 10 },
  { id: 5, name: 'WrappedCode', typeIdx: 4, selfSize: 10 },
  { id: 6, name: 'RetainedByWrappedHandler', typeIdx: 3, selfSize: 20 },
];
const EVENT_HANDLER_CODE_EDGES: FixtureEdge[] = [
  { from: 1, to: 2, label: 'listener' },
  { from: 2, to: 3, label: '1', typeIdx: 1 },
  { from: 3, to: 4, label: 'handler' },
  { from: 4, to: 5, label: 'code' },
  { from: 5, to: 6, label: 'captured' },
];

/** Build a minimal standard-format V8 snapshot from the fixture arrays. */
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
  const hasDetachedness = nodes.some((node) => node.detachedness !== undefined);
  const nodeStride = hasDetachedness ? 7 : 6;
  nodes.forEach((node, index) => {
    offsetById.set(node.id, index * nodeStride);
    flatNodes.push(
      node.typeIdx,
      stringIndex(node.name),
      node.id,
      node.selfSize,
      edgeCounts.get(node.id) ?? 0,
      0,
    );
    if (hasDetachedness) flatNodes.push(node.detachedness ?? 0);
  });

  // V8 snapshots list edges grouped by their source node; the parser relies on
  // that ordering to attribute edge counts.
  const nodeOrdinal = new Map(nodes.map((node, index) => [node.id, index] as const));
  const orderedEdges = edges.toSorted(
    (left, right) => (nodeOrdinal.get(left.from) ?? 0) - (nodeOrdinal.get(right.from) ?? 0),
  );
  const flatEdges: number[] = [];
  for (const edge of orderedEdges) {
    const typeIdx = edge.typeIdx ?? 2;
    // Element/hidden edges store a numeric index in name_or_index; property
    // and internal edges store a string-table index.
    const labelValue =
      (typeIdx === 1 || typeIdx === 4) && /^\d+$/.test(edge.label)
        ? Number(edge.label)
        : stringIndex(edge.label);
    flatEdges.push(typeIdx, labelValue, offsetById.get(edge.to) ?? 0);
  }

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
          ...(hasDetachedness ? ['detachedness'] : []),
        ],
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

describe('heap tool argument parity', () => {
  let handlers: V8InspectorHandlers;
  let tempDir: string;

  async function call(toolName: string, args: Record<string, unknown>) {
    const response = (await handlers.handle(toolName, args)) as ToolResponse;
    return parseJson<Record<string, unknown>>(getResponseText(response));
  }

  beforeEach(async () => {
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
    tempDir = await mkdtemp(join(tmpdir(), 'v8-heap-parity-'));
  });

  afterEach(async () => {
    clearSnapshotCache();
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('byte-size ranges', () => {
    it('parses minimum, inclusive, open-lower, and open-upper forms', () => {
      expect(parseByteSizeRange('10KB')).toEqual({ min: 10 * 1024 });
      expect(parseByteSizeRange('1MB-2MB')).toEqual({ min: 1024 * 1024, max: 2 * 1024 * 1024 });
      expect(parseByteSizeRange('-1MB')).toEqual({ min: 0, max: 1024 * 1024 });
      expect(parseByteSizeRange('1MB-')).toEqual({ min: 1024 * 1024 });
      expect(parseByteSizeRange('512')).toEqual({ min: 512 });
    });

    it('rejects malformed and inverted ranges', () => {
      expect(() => parseByteSizeRange('10XB')).toThrow();
      expect(() => parseByteSizeRange('1-2-3')).toThrow();
      expect(() => parseByteSizeRange('2MB-1MB')).toThrow();
      expect(() => parseByteSizeRange('')).toThrow();
    });

    it('tests inclusivity of both bounds', () => {
      const range = parseByteSizeRange('1KB-2KB');
      expect(sizeInRange(1024, range)).toBe(true);
      expect(sizeInRange(2048, range)).toBe(true);
      expect(sizeInRange(1023, range)).toBe(false);
      expect(sizeInRange(2049, range)).toBe(false);
    });

    it('filters query results by retainedSize and selfSize ranges', async () => {
      const retained = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        className: '^(Widget|Detached HTMLDivElement)$',
        retainedSize: '30-50',
      });
      expect((retained['nodes'] as Array<{ id: number }>).map((node) => node.id)).toEqual([4, 3]);

      const self = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        className: '^A+$',
        selfSize: '-20',
      });
      expect((self['nodes'] as Array<{ id: number }>).map((node) => node.id)).toEqual([5]);
    });
  });

  describe('maxNameLength', () => {
    it('truncates names in class and query responses', async () => {
      const query = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        className: '^A+$',
        maxNameLength: 10,
      });
      expect((query['nodes'] as Array<{ name: string }>)[0]?.name).toBe(`${'A'.repeat(10)}…`);

      const classes = await call('v8_heap_class_nodes', {
        snapshotId: SNAPSHOT_ID,
        className: LONG_NAME,
        maxNameLength: 5,
      });
      expect((classes['nodes'] as Array<{ name: string }>)[0]?.name).toBe('AAAAA…');
    });

    it('rejects a non-positive maxNameLength', async () => {
      const body = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        maxNameLength: 0,
      });
      expect(body['success']).toBe(false);
      expect(body['code']).toBe('VALIDATION');
    });
  });

  describe('filterName', () => {
    it('keeps objects retained behind detached DOM nodes', async () => {
      const body = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        filterName: 'objectsRetainedByDetachedDomNodes',
      });
      expect(body['filterName']).toBe('objectsRetainedByDetachedDomNodes');
      expect((body['nodes'] as Array<{ id: number }>).map((node) => node.id)).toEqual([3, 5]);
      expect(body['limitations']).toBeInstanceOf(Array);
    });

    it('applies filterName together with the class selector', async () => {
      const body = await call('v8_heap_class_nodes', {
        snapshotId: SNAPSHOT_ID,
        className: 'Detached HTMLDivElement',
        filterName: 'objectsRetainedByDetachedDomNodes',
      });
      expect(body['total']).toBe(1);
      expect((body['nodes'] as Array<{ id: number }>)[0]?.id).toBe(3);
    });

    it('keeps context-retained objects for the contexts filter', async () => {
      const body = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        filterName: 'objectsRetainedByContexts',
      });
      expect((body['nodes'] as Array<{ id: number }>).map((node) => node.id)).toEqual([2]);
      expect(body).not.toHaveProperty('limitations');
    });

    it('uses the exact detachedness field when the snapshot provides it', async () => {
      const chunk = buildSnapshot(DETACHED_STATE_NODES, DETACHED_STATE_EDGES);
      storeSnapshot({
        id: DETACHED_STATE_SNAPSHOT_ID,
        chunks: [chunk],
        capturedAt: new Date(1_700_000_000_000).toISOString(),
        sizeBytes: chunk.length,
      });

      const body = await call('v8_heap_query_objects', {
        snapshotId: DETACHED_STATE_SNAPSHOT_ID,
        filterName: 'objectsRetainedByDetachedDomNodes',
      });
      expect((body['nodes'] as Array<{ id: number }>).map((node) => node.id)).toEqual([2, 3]);
      expect(body).not.toHaveProperty('limitations');
    });

    it('marks the callback node behind V8EventListener', async () => {
      const chunk = buildSnapshot(EVENT_HANDLER_NODES, EVENT_HANDLER_EDGES);
      storeSnapshot({
        id: EVENT_HANDLER_SNAPSHOT_ID,
        chunks: [chunk],
        capturedAt: new Date(1_700_000_000_000).toISOString(),
        sizeBytes: chunk.length,
      });

      const body = await call('v8_heap_query_objects', {
        snapshotId: EVENT_HANDLER_SNAPSHOT_ID,
        filterName: 'objectsRetainedByEventHandlers',
      });
      expect((body['nodes'] as Array<{ id: number }>).map((node) => node.id)).toEqual([3, 4]);
    });

    it('marks the code-carrying child when the callback is a framework wrapper', async () => {
      const chunk = buildSnapshot(EVENT_HANDLER_CODE_NODES, EVENT_HANDLER_CODE_EDGES);
      storeSnapshot({
        id: EVENT_HANDLER_CODE_SNAPSHOT_ID,
        chunks: [chunk],
        capturedAt: new Date(1_700_000_000_000).toISOString(),
        sizeBytes: chunk.length,
      });

      const body = await call('v8_heap_query_objects', {
        snapshotId: EVENT_HANDLER_CODE_SNAPSHOT_ID,
        filterName: 'objectsRetainedByEventHandlers',
      });
      expect((body['nodes'] as Array<{ id: number }>).map((node) => node.id)).toEqual([4, 5, 6]);
    });

    it('aggregates self sizes by native context with shared and unattributed buckets', async () => {
      const chunk = buildSnapshot(NATIVE_CONTEXT_NODES, NATIVE_CONTEXT_EDGES);
      storeSnapshot({
        id: NATIVE_CONTEXT_SNAPSHOT_ID,
        chunks: [chunk],
        capturedAt: new Date(1_700_000_000_000).toISOString(),
        sizeBytes: chunk.length,
      });

      const body = await call('v8_heap_native_context_sizes', {
        snapshotId: NATIVE_CONTEXT_SNAPSHOT_ID,
        includeRetainedSize: false,
      });
      const contexts = body['nativeContexts'] as Array<{
        nodeId: number;
        nodeIndex: number;
        nodeName: string;
        attributedSize: number;
        retainedSize: number;
        selfSize: number;
      }>;
      expect(contexts.map((context) => context.nodeId)).toEqual([2, 3]);
      expect(contexts.map((context) => context.attributedSize)).toEqual([136, 136]);
      expect(contexts.map((context) => context.selfSize)).toEqual([100, 100]);
      expect(contexts.every((context) => context.retainedSize === 0)).toBe(true);
      expect(body['sharedSize']).toBe(10);
      expect(body['noAttributionSize']).toBe(10);
      expect(body['includeRetainedSize']).toBe(false);
    });

    it('reports a limitation when the snapshot has no NativeContext', async () => {
      const body = await call('v8_heap_native_context_sizes', {
        snapshotId: SNAPSHOT_ID,
        includeRetainedSize: false,
      });
      expect(body['nativeContexts']).toEqual([]);
      expect(body['sharedSize']).toBe(0);
      expect(body['noAttributionSize']).toBe(90);
      expect(body['limitations']).toBeInstanceOf(Array);
    });

    it('computes retained sizes when requested', async () => {
      const chunk = buildSnapshot(NATIVE_CONTEXT_NODES, NATIVE_CONTEXT_EDGES);
      storeSnapshot({
        id: NATIVE_CONTEXT_SNAPSHOT_ID,
        chunks: [chunk],
        capturedAt: new Date(1_700_000_000_000).toISOString(),
        sizeBytes: chunk.length,
      });

      const body = await call('v8_heap_native_context_sizes', {
        snapshotId: NATIVE_CONTEXT_SNAPSHOT_ID,
        includeRetainedSize: true,
      });
      const contexts = body['nativeContexts'] as Array<{ retainedSize: number }>;
      expect(body['includeRetainedSize']).toBe(true);
      expect(contexts.length).toBe(2);
      expect(contexts.every((context) => context.retainedSize >= 100)).toBe(true);
    });

    it('returns NOT_FOUND for an unknown snapshot id', async () => {
      const body = await call('v8_heap_native_context_sizes', {
        snapshotId: 'snap-does-not-exist',
      });
      expect(body['success']).toBe(false);
      expect(body['code']).toBe('NOT_FOUND');
    });

    it('attributes objects through map/meta-map chains and marks shared ownership', async () => {
      const chunk = buildSnapshot(NATIVE_CONTEXT_NODES, NATIVE_CONTEXT_EDGES);
      storeSnapshot({
        id: NATIVE_CONTEXT_SNAPSHOT_ID,
        chunks: [chunk],
        capturedAt: new Date(1_700_000_000_000).toISOString(),
        sizeBytes: chunk.length,
      });

      const shared = await call('v8_heap_query_objects', {
        snapshotId: NATIVE_CONTEXT_SNAPSHOT_ID,
        filterName: 'sharedNativeContext',
        sortBy: 'id',
      });
      expect(shared['success']).toBe(true);
      expect((shared['nodes'] as Array<{ id: number }>).map((node) => node.id)).toEqual([6]);
      expect(shared['limitations']).toBeUndefined();

      const unattributed = await call('v8_heap_query_objects', {
        snapshotId: NATIVE_CONTEXT_SNAPSHOT_ID,
        filterName: 'noNativeContext',
        sortBy: 'id',
      });
      expect((unattributed['nodes'] as Array<{ id: number }>).map((node) => node.id)).toEqual([
        1, 7,
      ]);

      const contextA = await call('v8_heap_query_objects', {
        snapshotId: NATIVE_CONTEXT_SNAPSHOT_ID,
        filterName: 'attributedToSpecificNativeContext',
        objectId: 2,
        sortBy: 'id',
      });
      expect((contextA['nodes'] as Array<{ id: number }>).map((node) => node.id)).toEqual([
        2, 4, 8, 9, 12,
      ]);

      const contextB = await call('v8_heap_query_objects', {
        snapshotId: NATIVE_CONTEXT_SNAPSHOT_ID,
        filterName: 'attributedToSpecificNativeContext',
        objectId: 3,
        sortBy: 'id',
      });
      expect((contextB['nodes'] as Array<{ id: number }>).map((node) => node.id)).toEqual([
        3, 5, 10, 11, 13,
      ]);

      const nonContext = await call('v8_heap_query_objects', {
        snapshotId: NATIVE_CONTEXT_SNAPSHOT_ID,
        filterName: 'attributedToSpecificNativeContext',
        objectId: 4,
      });
      expect(nonContext['total']).toBe(0);
      expect((nonContext['limitations'] as string[])[0]).toMatch(/not a NativeContext node/);
    });

    it('requires objectId for specific native-context attribution', async () => {
      const missingObjectId = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        filterName: 'attributedToSpecificNativeContext',
      });
      expect(missingObjectId['success']).toBe(false);
      expect(missingObjectId['code']).toBe('VALIDATION');
    });
  });

  describe('filePath snapshot source', () => {
    it('loads and caches a .heapsnapshot file and returns its generated id', async () => {
      const filePath = join(tempDir, 'parity.heapsnapshot');
      await writeFile(filePath, buildSnapshot(NODES, EDGES), 'utf8');

      const first = await call('v8_heap_query_objects', {
        filePath,
        className: '^Widget$',
      });
      expect(first['success']).toBe(true);
      expect(first['snapshotId']).toMatch(/^heap-file-\d+$/);
      expect((first['nodes'] as Array<{ id: number }>)[0]?.id).toBe(4);

      const second = await call('v8_heap_query_objects', { filePath, className: '^Widget$' });
      expect(second['snapshotId']).toBe(first['snapshotId']);
    });

    it('prefers snapshotId when both snapshotId and filePath are supplied', async () => {
      const otherPath = join(tempDir, 'other.heapsnapshot');
      await writeFile(
        otherPath,
        buildSnapshot([{ id: 1, name: '(GC roots)', typeIdx: 8, selfSize: 0 }], []),
        'utf8',
      );

      const body = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        filePath: otherPath,
        className: '^Widget$',
      });
      expect(body['snapshotId']).toBe(SNAPSHOT_ID);
      expect(body['total']).toBe(1);
    });

    it('fails with NOT_FOUND for a missing file', async () => {
      const body = await call('v8_heap_query_objects', {
        filePath: join(tempDir, 'missing.heapsnapshot'),
      });
      expect(body['success']).toBe(false);
      expect(body['code']).toBe('NOT_FOUND');
    });

    it('requires one of snapshotId or filePath', async () => {
      const body = await call('v8_heap_query_objects', {});
      expect(body['success']).toBe(false);
      expect(body['code']).toBe('VALIDATION');
    });
  });

  describe('pagination aliases and sortBy id', () => {
    it('pages with pageIdx/pageSize and sorts by id', async () => {
      const page = await call('v8_heap_query_objects', {
        snapshotId: SNAPSHOT_ID,
        sortBy: 'id',
        pageIdx: 1,
        pageSize: 2,
      });
      expect(page['sortBy']).toBe('id');
      expect(page['pageIdx']).toBe(1);
      expect(page['pageSize']).toBe(2);
      expect((page['nodes'] as Array<{ id: number }>).map((node) => node.id)).toEqual([3, 4]);
    });

    it('accepts sortBy id on class nodes', async () => {
      const body = await call('v8_heap_class_nodes', {
        snapshotId: SNAPSHOT_ID,
        className: 'Widget',
        sortBy: 'id',
      });
      expect(body['sortBy']).toBe('id');
      expect((body['nodes'] as Array<{ id: number }>)[0]?.id).toBe(4);
    });
  });
});
