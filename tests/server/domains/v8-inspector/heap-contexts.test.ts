import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeapContextAnalyzer } from '@modules/v8-inspector/HeapContextAnalyzer';
import type { HeapSnapshotMeta, RawHeapSnapshot } from '@modules/v8-inspector/HeapContextAnalyzer';
import { V8InspectorHandlers } from '@server/domains/v8-inspector/index';
import {
  clearSnapshotCache,
  storeSnapshot,
} from '@server/domains/v8-inspector/handlers/heap-snapshot';
import { v8InspectorTools } from '@server/domains/v8-inspector/definitions';
import { V8InspectorClient } from '@modules/v8-inspector/V8InspectorClient';
import type { MCPServerContext } from '@server/MCPServer.context';
import type { ToolResponse } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';

const SNAPSHOT_ID = 'snap-heap-contexts';

const NODE_TYPES = [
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
  'concatenated string',
  'sliced string',
  'symbol',
  'bigint',
  'object shape',
];
const EDGE_TYPES = ['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak'];

type NodeTypeName = (typeof NODE_TYPES)[number];
type EdgeTypeName = (typeof EDGE_TYPES)[number];

interface FixtureNode {
  id: number;
  name: string;
  type: NodeTypeName;
  selfSize: number;
}

interface FixtureEdge {
  from: number;
  to: number;
  type: EdgeTypeName;
  name: string | number;
}

interface ScopeSpec {
  scriptNodeId: number;
  scopeId: number;
  depth: number;
  variables: string[];
  uses: Array<{ declaringScopeId: number; slotIndex: number }>;
}

interface FixtureOptions {
  includeScopes?: boolean;
  omitUseFields?: boolean;
  nodeFieldOrder?: string[];
  edgeFieldOrder?: string[];
}

const DEFAULT_NODE_FIELDS = ['type', 'name', 'id', 'self_size', 'edge_count', 'detachedness'];
const DEFAULT_EDGE_FIELDS = ['type', 'name_or_index', 'to_node'];

/**
 * Synthesize a small standard-format V8 snapshot with embedded scope metadata,
 * ScopeInfo/context/closure internal links, and one live + two dead captured
 * fields. Node ids double as stable handles for the assertions.
 */
function buildContextSnapshot(options: FixtureOptions = {}): RawHeapSnapshot {
  const {
    includeScopes = true,
    omitUseFields = false,
    nodeFieldOrder = DEFAULT_NODE_FIELDS,
    edgeFieldOrder = DEFAULT_EDGE_FIELDS,
  } = options;

  const nodes: FixtureNode[] = [];
  const edges: FixtureEdge[] = [];
  const strings: string[] = [];
  let nextSyntheticId = 100;

  const intern = (value: string): number => {
    const existing = strings.indexOf(value);
    if (existing >= 0) return existing;
    strings.push(value);
    return strings.length - 1;
  };

  const addNode = (id: number, name: string, type: NodeTypeName, selfSize: number): void => {
    nodes.push({ id, name, type, selfSize });
  };
  const addEdge = (from: number, to: number, type: EdgeTypeName, name: string | number): void => {
    edges.push({ from, to, type, name });
  };
  /** Adds a virtual `int` node and returns its id (its value lives one edge away). */
  const addInt = (value: number): number => {
    const intId = nextSyntheticId++;
    const valueId = nextSyntheticId++;
    addNode(intId, 'int', 'number', 4);
    addNode(valueId, String(value), 'number', 4);
    addEdge(intId, valueId, 'internal', 'value');
    return intId;
  };

  // ── Nodes ──
  addNode(1, '(GC roots)', 'synthetic', 0);
  addNode(10, 'system / Script / app.js', 'hidden', 80);
  addNode(11, 'system / WeakFixedArray', 'native', 8);
  addNode(12, 'system / SharedFunctionInfo / outer', 'code', 64);
  addNode(13, 'system / SharedFunctionInfo / inner', 'code', 64);
  addNode(14, 'system / SharedFunctionInfo / dead', 'code', 64);
  addNode(15, 'system / ScopeInfo', 'code', 40);
  addNode(16, 'system / ScopeInfo', 'code', 40);
  addNode(17, 'outer', 'string', 16);

  addNode(20, 'system / Script / other.js', 'hidden', 80);
  addNode(21, 'system / WeakFixedArray', 'native', 8);
  addNode(22, 'system / SharedFunctionInfo / other', 'code', 64);
  addNode(23, 'system / ScopeInfo', 'code', 40);

  addNode(30, 'system / Context / scope @10', 'hidden', 32);
  addNode(31, 'LiveValue', 'object', 10);
  addNode(32, 'DeadValue', 'object', 5000);
  addNode(33, 'system / NativeContext / app', 'native', 100);
  addNode(34, 'system / Context / scope @20', 'hidden', 32);
  addNode(35, 'HugeArray\nWithNewlineAndLongText', 'array', 9000);
  addNode(36, 'DeadObj', 'object', 3000);
  addNode(37, 'system / Context / scope @30', 'hidden', 32);
  addNode(38, 'RefValue', 'object', 100);

  addNode(40, 'inner', 'closure', 32);
  addNode(41, 'dead', 'closure', 32);

  // ── Root reachability ──
  for (const id of [10, 20, 30, 34, 37, 33, 40, 41]) {
    addEdge(1, id, 'internal', 'root');
  }

  // ── Script S and its ScopeInfo/SharedFunctionInfo links ──
  addEdge(10, 11, 'internal', 'infos');
  addEdge(11, 12, 'weak', '1');
  addEdge(11, 13, 'weak', '2');
  addEdge(11, 14, 'weak', '3');
  addEdge(12, 15, 'internal', 'name_or_scope_info');
  addEdge(12, 10, 'internal', 'script');
  addEdge(12, addInt(10), 'internal', 'scope_id');
  addEdge(13, 17, 'internal', 'name_or_scope_info');
  addEdge(13, 10, 'internal', 'script');
  addEdge(13, addInt(11), 'internal', 'scope_id');
  addEdge(13, 15, 'internal', 'raw_outer_scope_info_or_feedback_metadata');
  addEdge(14, 16, 'internal', 'name_or_scope_info');
  addEdge(14, 10, 'internal', 'script');
  addEdge(14, addInt(20), 'internal', 'scope_id');

  // ── Script S2 (no embedded scope metadata) ──
  addEdge(20, 21, 'internal', 'infos');
  addEdge(21, 22, 'weak', '1');
  addEdge(22, 23, 'internal', 'name_or_scope_info');
  addEdge(22, 20, 'internal', 'script');
  addEdge(22, addInt(30), 'internal', 'scope_id');

  // ── ScopeInfos ──
  addEdge(15, addInt(10), 'internal', 'scope_id');
  addEdge(15, addInt(40), 'internal', 'start_position');
  addEdge(15, addInt(90), 'internal', 'end_position');
  addEdge(15, 17, 'internal', 'function_name');
  addEdge(16, addInt(20), 'internal', 'scope_id');
  addEdge(16, addInt(100), 'internal', 'start_position');
  addEdge(16, addInt(140), 'internal', 'end_position');
  addEdge(23, addInt(30), 'internal', 'scope_id');
  addEdge(23, addInt(200), 'internal', 'start_position');
  addEdge(23, addInt(240), 'internal', 'end_position');

  // ── Contexts ──
  addEdge(30, 31, 'context', 'live');
  addEdge(30, 32, 'context', 'dead');
  addEdge(30, 15, 'internal', 'scope_info');
  addEdge(30, 33, 'internal', 'previous');

  addEdge(34, 35, 'context', 'unusedAWithAVeryLongVariableName');
  addEdge(34, 36, 'context', 'unusedB');
  addEdge(34, 16, 'internal', 'scope_info');
  addEdge(34, 33, 'internal', 'previous');

  addEdge(37, 38, 'context', 'x');
  addEdge(37, 23, 'internal', 'scope_info');
  addEdge(37, 33, 'internal', 'previous');

  // ── Live closures ──
  addEdge(40, 13, 'internal', 'shared');
  addEdge(40, 30, 'internal', 'context');
  addEdge(41, 14, 'internal', 'shared');
  addEdge(41, 33, 'internal', 'context');

  // ── Flatten nodes ──
  const edgesByFrom = new Map<number, FixtureEdge[]>();
  for (const edge of edges) {
    const bucket = edgesByFrom.get(edge.from) ?? [];
    bucket.push(edge);
    edgesByFrom.set(edge.from, bucket);
  }

  const offsetById = new Map<number, number>();
  const flatNodes: number[] = [];
  for (const [ordinal, node] of nodes.entries()) {
    offsetById.set(node.id, ordinal * nodeFieldOrder.length);
    const record: Record<string, number> = {
      type: NODE_TYPES.indexOf(node.type),
      name: intern(node.name),
      id: node.id,
      self_size: node.selfSize,
      edge_count: (edgesByFrom.get(node.id) ?? []).length,
      detachedness: 0,
    };
    for (const field of nodeFieldOrder) {
      flatNodes.push(record[field] ?? 0);
    }
  }

  // ── Flatten edges (grouped by node order) ──
  const flatEdges: number[] = [];
  for (const node of nodes) {
    for (const edge of edgesByFrom.get(node.id) ?? []) {
      const record: Record<string, number> = {
        type: EDGE_TYPES.indexOf(edge.type),
        name_or_index: typeof edge.name === 'number' ? edge.name : intern(edge.name),
        to_node: offsetById.get(edge.to) ?? 0,
      };
      for (const field of edgeFieldOrder) {
        flatEdges.push(record[field] ?? 0);
      }
    }
  }

  // ── Embedded scope metadata ──
  const scopeSpecs: ScopeSpec[] = [
    { scriptNodeId: 10, scopeId: -2, depth: 0, variables: [], uses: [] },
    { scriptNodeId: 10, scopeId: 10, depth: 1, variables: ['live', 'dead'], uses: [] },
    {
      scriptNodeId: 10,
      scopeId: 11,
      depth: 2,
      variables: [],
      uses: [{ declaringScopeId: 10, slotIndex: 0 }],
    },
    {
      scriptNodeId: 10,
      scopeId: 20,
      depth: 1,
      variables: ['unusedAWithAVeryLongVariableName', 'unusedB'],
      uses: [],
    },
    { scriptNodeId: 10, scopeId: 21, depth: 2, variables: [], uses: [] },
  ];
  const rawScopes: number[] = [];
  const rawVars: number[] = [];
  const rawUses: number[] = [];
  for (const spec of scopeSpecs) {
    rawScopes.push(
      offsetById.get(spec.scriptNodeId) ?? 0,
      spec.scopeId,
      spec.depth,
      spec.variables.length,
      spec.uses.length,
    );
    for (const variable of spec.variables) {
      rawVars.push(intern(variable));
    }
    for (const use of spec.uses) {
      rawUses.push(use.declaringScopeId, use.slotIndex);
    }
  }

  const meta: HeapSnapshotMeta = {
    node_fields: nodeFieldOrder,
    node_types: nodeFieldOrder.map((field) => {
      if (field === 'type') return NODE_TYPES;
      if (field === 'name') return 'string';
      return 'number';
    }),
    edge_fields: edgeFieldOrder,
    edge_types: edgeFieldOrder.map((field) => {
      if (field === 'type') return EDGE_TYPES;
      if (field === 'name_or_index') return 'string_or_number';
      return 'node';
    }),
  };
  if (includeScopes) {
    meta['scope_fields'] = [
      'script_node_index',
      'scope_id',
      'depth',
      'scope_context_vars_count',
      'scope_uses_count',
    ];
    meta['scope_context_var_fields'] = ['name'];
    if (!omitUseFields) {
      meta['scope_use_fields'] = ['declaring_scope_id', 'slot_index'];
    }
  }

  return {
    snapshot: {
      meta,
      node_count: nodes.length,
      edge_count: edges.length,
    },
    nodes: flatNodes,
    edges: flatEdges,
    strings,
    ...(includeScopes
      ? {
          scopes: rawScopes,
          scope_context_vars: rawVars,
          scope_uses: rawUses,
        }
      : {}),
  };
}

function analyze(options: FixtureOptions = {}) {
  return new HeapContextAnalyzer(buildContextSnapshot(options)).analyze();
}

describe('HeapContextAnalyzer', () => {
  it('reports dead captured fields while keeping live fields out of the result', () => {
    const { result } = analyze();

    expect(result.scopes).toHaveLength(2);
    const deadScope = result.scopes[0];
    const liveScope = result.scopes[1];
    expect(deadScope).toBeDefined();
    expect(liveScope).toBeDefined();
    if (!deadScope || !liveScope) return;

    // Context @34 holds two unreachable captures; it outranks Context @30.
    expect(deadScope.scopeInfoNodeId).toBe(16);
    expect(deadScope.scriptName).toBe('app.js');
    expect(deadScope.contextFieldCount).toBe(2);
    expect(deadScope.contexts[0]?.contextNodeId).toBe(34);
    expect(deadScope.contexts[0]?.deadFields.map((field) => field.name)).toEqual([
      'unusedAWithAVeryLongVariableName',
      'unusedB',
    ]);
    expect(deadScope.contexts[0]?.deadFields[0]?.retainedSize).toBe(9000);
    expect(deadScope.contexts[0]?.deadFieldsRetainedSizeSum).toBe(12000);

    // `live` is read by the live `inner` closure through its context chain;
    // only `dead` is reported.
    expect(liveScope.scopeInfoNodeId).toBe(15);
    expect(liveScope.scopeName).toBe('outer');
    expect(liveScope.contexts[0]?.deadFields.map((field) => field.name)).toEqual(['dead']);
    expect(liveScope.contexts[0]?.deadFields[0]?.retainedSize).toBe(5000);

    expect(result.scriptsWithoutScopes).toHaveLength(1);
    expect(result.scriptsWithoutScopes[0]).toMatchObject({
      scriptNodeId: 20,
      scriptName: 'other.js',
      contextCount: 1,
    });
  });

  it('honors arbitrary node_fields / edge_fields ordering', () => {
    const { result } = analyze({
      nodeFieldOrder: ['edge_count', 'name', 'self_size', 'id', 'type', 'detachedness'],
      edgeFieldOrder: ['to_node', 'name_or_index', 'type'],
    });
    expect(result.scopes).toHaveLength(2);
    expect(result.scopes[0]?.contexts[0]?.deadFields.map((field) => field.name)).toEqual([
      'unusedAWithAVeryLongVariableName',
      'unusedB',
    ]);
    expect(result.scopes[1]?.contexts[0]?.deadFields.map((field) => field.name)).toEqual(['dead']);
  });

  it('degrades explicitly when the snapshot has no embedded scope metadata', () => {
    const report = analyze({ includeScopes: false });
    expect(report.result.scopes).toEqual([]);
    expect(report.result.scriptsWithoutScopes.map((script) => script.contextCount)).toEqual([2, 1]);
    expect(report.limitations.join(' ')).toMatch(/no embedded scope metadata/i);
  });

  it('skips classification when use metadata is incomplete instead of guessing', () => {
    const report = analyze({ omitUseFields: true });
    expect(report.result.scopes).toEqual([]);
    expect(report.limitations.join(' ')).toMatch(/incomplete/i);
  });
});

describe('v8_heap_analyze_contexts handler', () => {
  let handlers: V8InspectorHandlers;
  let tempDir: string;
  let snapshotPath: string;

  async function call(args: Record<string, unknown>) {
    const response = (await handlers.handle('v8_heap_analyze_contexts', args)) as ToolResponse;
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

    tempDir = await mkdtemp(join(tmpdir(), 'v8-heap-contexts-'));
    snapshotPath = join(tempDir, 'snapshot.heapsnapshot');
    await writeFile(snapshotPath, JSON.stringify(buildContextSnapshot()), 'utf8');

    const chunk = JSON.stringify(buildContextSnapshot());
    storeSnapshot({
      id: SNAPSHOT_ID,
      chunks: [chunk],
      capturedAt: new Date(1_700_000_000_000).toISOString(),
      sizeBytes: chunk.length,
    });
  });

  afterEach(async () => {
    clearSnapshotCache();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('is registered with the expected schema defaults', () => {
    const definition = v8InspectorTools.find((tool) => tool.name === 'v8_heap_analyze_contexts');
    expect(definition).toBeDefined();
    const props = definition?.inputSchema.properties as Record<string, unknown>;
    expect(props).toHaveProperty('filePath');
    expect(props).toHaveProperty('snapshotId');
    expect(props).toHaveProperty('retainedSize');
    expect(props).toHaveProperty('scopeInfoNodeId');
    expect(props).toHaveProperty('maxNameLength');
    expect(props).toHaveProperty('pageIdx');
    expect(props).toHaveProperty('pageSize');
    expect((props['maxNameLength'] as { default?: unknown }).default).toBe(100);
    expect((props['pageIdx'] as { default?: unknown }).default).toBe(0);
    expect((props['pageSize'] as { default?: unknown; maximum?: unknown }).default).toBe(10);
    expect((props['pageSize'] as { maximum?: unknown }).maximum).toBe(100);
  });

  it('analyzes a cached snapshot and returns ranked contexts with summary data', async () => {
    const body = await call({ snapshotId: SNAPSHOT_ID });
    expect(body['success']).toBe(true);
    expect(body['snapshotId']).toBe(SNAPSHOT_ID);
    expect(body['summary']).toEqual({
      scopeCount: 2,
      contextCount: 2,
      matchedContextCount: 2,
      totalDeadFields: 3,
      totalDeadSize: 17000,
    });
    expect(body['pagination']).toEqual({ pageIdx: 0, pageSize: 10, total: 2, pages: 1 });
    const contexts = body['contexts'] as Array<Record<string, unknown>>;
    expect(contexts.map((context) => context['contextNodeId'])).toEqual([34, 30]);
    expect(contexts[0]?.['deadFieldsRetainedSizeSum']).toBe(12000);
    expect(contexts[0]?.['deadFields']).toHaveLength(2);
    expect(body['scriptsWithoutScopes']).toEqual([
      {
        scriptNodeId: 20,
        scriptNodeIndex: 54,
        scriptName: 'other.js',
        contextCount: 1,
      },
    ]);
  });

  it('reads a .heapsnapshot file fresh', async () => {
    const body = await call({ filePath: snapshotPath });
    expect(body['success']).toBe(true);
    expect(body['filePath']).toBe(snapshotPath);
    expect((body['contexts'] as unknown[]).length).toBe(2);
  });

  it('filters by scopeInfoNodeId', async () => {
    const body = await call({ snapshotId: SNAPSHOT_ID, scopeInfoNodeId: 16 });
    expect(body['pagination']).toMatchObject({ total: 1, pages: 1 });
    const contexts = body['contexts'] as Array<Record<string, unknown>>;
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.['scopeInfoNodeId']).toBe(16);
    expect(contexts[0]?.['contextNodeId']).toBe(34);
  });

  it('applies a retainedSize score range', async () => {
    const minimum = await call({ snapshotId: SNAPSHOT_ID, retainedSize: '10KB' });
    expect((minimum['contexts'] as unknown[]).length).toBe(1);
    expect((minimum['contexts'] as Array<Record<string, unknown>>)[0]?.['contextNodeId']).toBe(34);

    const bounded = await call({ snapshotId: SNAPSHOT_ID, retainedSize: '1KB-6KB' });
    expect((bounded['contexts'] as Array<Record<string, unknown>>)[0]?.['contextNodeId']).toBe(30);

    const upper = await call({ snapshotId: SNAPSHOT_ID, retainedSize: '-6KB' });
    expect((upper['contexts'] as unknown[]).length).toBe(1);
    expect((upper['contexts'] as Array<Record<string, unknown>>)[0]?.['contextNodeId']).toBe(30);
  });

  it('paginates ranked contexts', async () => {
    const first = await call({ snapshotId: SNAPSHOT_ID, pageSize: 1, pageIdx: 0 });
    expect(first['pagination']).toEqual({ pageIdx: 0, pageSize: 1, total: 2, pages: 2 });
    expect((first['contexts'] as Array<Record<string, unknown>>)[0]?.['contextNodeId']).toBe(34);

    const second = await call({ snapshotId: SNAPSHOT_ID, pageSize: 1, pageIdx: 1 });
    expect((second['contexts'] as Array<Record<string, unknown>>)[0]?.['contextNodeId']).toBe(30);

    const beyond = await call({ snapshotId: SNAPSHOT_ID, pageSize: 1, pageIdx: 9 });
    expect(beyond['contexts']).toEqual([]);
    expect(beyond['pagination']).toEqual({ pageIdx: 9, pageSize: 1, total: 2, pages: 2 });
  });

  it('truncates names with an ellipsis and escapes line breaks', async () => {
    const truncated = await call({ snapshotId: SNAPSHOT_ID, maxNameLength: 12 });
    const fields = (truncated['contexts'] as Array<Record<string, unknown>>)[0]?.[
      'deadFields'
    ] as Array<Record<string, unknown>>;
    expect(fields[0]?.['name']).toBe('unusedAWithA…');
    expect(fields[0]?.['valueName']).toBe('HugeArray\\nWi…');

    const escaped = await call({ snapshotId: SNAPSHOT_ID, maxNameLength: 200 });
    const escapedFields = (escaped['contexts'] as Array<Record<string, unknown>>)[0]?.[
      'deadFields'
    ] as Array<Record<string, unknown>>;
    expect(escapedFields[0]?.['valueName']).toContain('\\n');
    expect(String(escapedFields[0]?.['valueName'])).not.toContain('\n');
  });

  it('reports honest limitations for snapshots without scope metadata', async () => {
    const path = join(tempDir, 'no-scopes.heapsnapshot');
    await writeFile(path, JSON.stringify(buildContextSnapshot({ includeScopes: false })), 'utf8');
    const body = await call({ filePath: path });
    expect(body['success']).toBe(true);
    expect(body['contexts']).toEqual([]);
    expect((body['limitations'] as string[]).join(' ')).toMatch(/no embedded scope metadata/i);
    expect((body['scriptsWithoutScopes'] as unknown[]).length).toBe(2);
  });

  it('returns NOT_FOUND for a missing file or snapshot', async () => {
    const missingFile = await call({ filePath: join(tempDir, 'missing.heapsnapshot') });
    expect(missingFile['success']).toBe(false);
    expect(missingFile['code']).toBe('NOT_FOUND');

    const missingSnapshot = await call({ snapshotId: 'missing-snapshot' });
    expect(missingSnapshot['success']).toBe(false);
    expect(missingSnapshot['code']).toBe('NOT_FOUND');
  });

  it('returns VALIDATION for an invalid snapshot document', async () => {
    const path = join(tempDir, 'invalid.heapsnapshot');
    await writeFile(path, '{not json', 'utf8');
    const body = await call({ filePath: path });
    expect(body['success']).toBe(false);
    expect(body['code']).toBe('VALIDATION');
  });

  it('prefers snapshotId over filePath when both are supplied', async () => {
    const body = await call({ snapshotId: SNAPSHOT_ID, filePath: snapshotPath });
    expect(body['success']).toBe(true);
    expect(body['snapshotId']).toBe(SNAPSHOT_ID);
    expect(body).not.toHaveProperty('filePath');
  });

  it('validates source, range, and page arguments', async () => {
    const cases: Array<Record<string, unknown>> = [
      {},
      { snapshotId: SNAPSHOT_ID, retainedSize: '10XB' },
      { snapshotId: SNAPSHOT_ID, retainedSize: '2MB-1MB' },
      { snapshotId: SNAPSHOT_ID, retainedSize: '1-2-3' },
      { snapshotId: SNAPSHOT_ID, pageIdx: -1 },
      { snapshotId: SNAPSHOT_ID, pageSize: 0 },
      { snapshotId: SNAPSHOT_ID, pageSize: 101 },
      { snapshotId: SNAPSHOT_ID, maxNameLength: 0 },
      { snapshotId: SNAPSHOT_ID, scopeInfoNodeId: 1.5 },
    ];
    for (const args of cases) {
      const body = await call(args);
      expect(body['success'], JSON.stringify(args)).toBe(false);
      expect(body['code'], JSON.stringify(args)).toBe('VALIDATION');
    }
  });
});
