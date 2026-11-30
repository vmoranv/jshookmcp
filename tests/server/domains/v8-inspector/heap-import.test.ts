import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { V8InspectorHandlers } from '@server/domains/v8-inspector/index';
import {
  clearSnapshotCache,
  getSnapshot,
  getSnapshotCache,
} from '@server/domains/v8-inspector/handlers/heap-snapshot';
import { v8InspectorTools } from '@server/domains/v8-inspector/definitions';
import manifest from '@server/domains/v8-inspector/manifest';
import { V8InspectorClient } from '@modules/v8-inspector/V8InspectorClient';
import type { MCPServerContext } from '@server/MCPServer.context';
import type { ToolResponse } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';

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
  { id: 11, name: '42', typeIdx: 6, selfSize: 8 },
  { id: 12, name: 'Detached HTMLDivElement', typeIdx: 3, selfSize: 24 },
];

const EDGES: FixtureEdge[] = [
  { from: 1, to: 2, label: 'child' },
  { from: 1, to: 3, label: 'list' },
  { from: 1, to: 4, label: 'value' },
  { from: 1, to: 11, label: 'count' },
  { from: 2, to: 5, label: 'value' },
  { from: 2, to: 6, label: 'other' },
  { from: 3, to: 9, label: '0' },
  { from: 3, to: 10, label: '1' },
];

const FIXTURE = buildSnapshot(NODES, EDGES);

describe('v8 heap snapshot import', () => {
  let handlers: V8InspectorHandlers;
  let tmpDir: string;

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
    tmpDir = await mkdtemp(join(tmpdir(), 'v8-heap-import-'));
  });

  afterEach(async () => {
    clearSnapshotCache();
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function writeFixture(fileName = 'fixture.heapsnapshot'): Promise<string> {
    const filePath = join(tmpDir, fileName);
    await writeFile(filePath, FIXTURE, 'utf8');
    return filePath;
  }

  it('imports an external snapshot and queries it by the returned id', async () => {
    const filePath = await writeFixture();

    const body = await call('v8_heap_snapshot_import', { filePath });
    expect(body['success']).toBe(true);
    expect(body['snapshotId']).toMatch(/^heap-import-/);
    expect(body['nodeCount']).toBe(NODES.length);
    expect(body['filePath']).toBe(filePath);
    expect(body['persisted']).toBe(false);

    const snapshotId = body['snapshotId'] as string;
    expect(getSnapshot(snapshotId)?.persisted).toBeUndefined();

    const edges = await call('v8_heap_snapshot_edges', { snapshotId, nodeId: 1 });
    expect(edges['success']).toBe(true);
    expect(edges['totalEdges']).toBe(4);

    const analysis = await call('v8_heap_snapshot_analyze', { snapshotId });
    expect(analysis['success']).toBe(true);
    expect(analysis['snapshotId']).toBe(snapshotId);
    const summary = analysis['summary'] as { totalObjects: number };
    expect(summary.totalObjects).toBeGreaterThan(0);
  });

  it('stores the import under a caller-supplied snapshotId', async () => {
    const filePath = await writeFixture();
    const body = await call('v8_heap_snapshot_import', { filePath, snapshotId: 'my-import' });

    expect(body['success']).toBe(true);
    expect(body['snapshotId']).toBe('my-import');
    expect(getSnapshot('my-import')).toBeDefined();
  });

  it('rejects a missing file with NOT_FOUND', async () => {
    const body = await call('v8_heap_snapshot_import', {
      filePath: join(tmpDir, 'does-not-exist.heapsnapshot'),
    });

    expect(body['success']).toBe(false);
    expect(body['code']).toBe('NOT_FOUND');
  });

  it('rejects a directory path with NOT_FOUND', async () => {
    const body = await call('v8_heap_snapshot_import', { filePath: tmpDir });
    expect(body['success']).toBe(false);
    expect(body['code']).toBe('NOT_FOUND');
  });

  it.each([
    ['non-JSON text', 'this is not a heap snapshot'],
    ['malformed JSON', '{"snapshot": {'],
    ['JSON without heap nodes', '{}'],
  ])('rejects %s with VALIDATION', async (_label, content) => {
    const filePath = join(tmpDir, 'invalid.heapsnapshot');
    await writeFile(filePath, content, 'utf8');

    const body = await call('v8_heap_snapshot_import', { filePath });
    expect(body['success']).toBe(false);
    expect(body['code']).toBe('VALIDATION');
    expect(getSnapshotCache().size).toBe(0);
  });

  it('releases an imported snapshot from memory and fails later queries', async () => {
    const filePath = await writeFixture();
    const imported = await call('v8_heap_snapshot_import', { filePath });
    const snapshotId = imported['snapshotId'] as string;

    const released = await call('v8_heap_snapshot_release', { snapshotId });
    expect(released['success']).toBe(true);
    expect(released['snapshotId']).toBe(snapshotId);
    expect(released['released']).toBe(true);
    expect(getSnapshot(snapshotId)).toBeUndefined();

    const followUp = await call('v8_heap_snapshot_edges', { snapshotId, nodeId: 1 });
    expect(followUp['success']).toBe(false);
    expect(followUp['code']).toBe('NOT_FOUND');
  });

  it('reports released:false for an unknown snapshot id', async () => {
    const body = await call('v8_heap_snapshot_release', { snapshotId: 'no-such-snapshot' });

    expect(body['success']).toBe(true);
    expect(body['released']).toBe(false);
    expect(body['snapshotId']).toBe('no-such-snapshot');
  });

  it('requires snapshotId for release', async () => {
    const body = await call('v8_heap_snapshot_release', {});
    expect(body['success']).toBe(false);
    expect(body['code']).toBe('VALIDATION');
  });

  it('registers the import and release tools with their schemas', () => {
    const defined = new Map(v8InspectorTools.map((tool) => [tool.name, tool]));
    const registered = manifest.registrations.map((registration) => registration.tool.name);

    for (const name of ['v8_heap_snapshot_import', 'v8_heap_snapshot_release']) {
      expect(defined.has(name)).toBe(true);
      expect(registered).toContain(name);
    }

    const importTool = defined.get('v8_heap_snapshot_import');
    expect(importTool?.inputSchema.required).toEqual(expect.arrayContaining(['filePath']));
    expect(importTool?.inputSchema.properties).toHaveProperty('snapshotId');

    const releaseTool = defined.get('v8_heap_snapshot_release');
    expect(releaseTool?.inputSchema.required).toEqual(expect.arrayContaining(['snapshotId']));
  });
});
