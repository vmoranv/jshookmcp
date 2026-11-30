/**
 * Heap-snapshot graph queries over the in-memory snapshot cache.
 *
 * These handlers are pure reads over an already-captured snapshot: no CDP
 * session is created, so they work offline as long as the snapshot is still in
 * the cache (v8_heap_snapshot_capture, persist=false keeps it memory-only).
 */

import { ToolError } from '@errors/ToolError';
import type {
  HeapSnapshotParser as HeapSnapshotParserType,
  ParsedEdge,
  ParsedNode,
} from '@modules/v8-inspector/HeapSnapshotParser';
import { argEnum, argNumber, argStringRequired } from '@server/domains/shared/parse-args';
import type { ToolArgs } from '@server/types';
import { getSnapshot } from './heap-snapshot';

const DIRECTIONS = new Set(['out', 'in'] as const);
type EdgeDirection = 'out' | 'in';

/** V8 node types whose `name` is the string payload (not a constructor name). */
const STRING_NODE_TYPES: Readonly<Record<string, true>> = {
  string: true,
  'concatenated string': true,
  'sliced string': true,
};

const DEFAULT_EDGE_LIMIT = 100;
const MAX_EDGE_LIMIT = 1000;
const EDGE_PREVIEW_LIMIT = 20;
const DEFAULT_GROUP_LIMIT = 50;
const MAX_GROUP_LIMIT = 500;
const DEFAULT_VALUE_PREVIEW = 200;

interface OutgoingEdgeRow {
  toNodeId: number;
  /** Edge label: property name, element index, or internal edge name. */
  toName: string;
  /** Target node's class/constructor name (string value for string nodes). */
  toClassName: string;
  type: string;
}

interface IncomingEdgeRow {
  fromNodeId: number;
  /** Edge label on the referring node (the property that holds this node). */
  fromName: string;
  /** Referring node's class/constructor name. */
  fromClassName: string;
  type: string;
}

interface LoadedGraph {
  parser: HeapSnapshotParserType;
  nodes: ParsedNode[];
  edges: ParsedEdge[];
}

interface StringGroup {
  value: string;
  count: number;
  totalSize: number;
}

async function loadGraph(snapshotId: string): Promise<LoadedGraph> {
  const snapshot = getSnapshot(snapshotId);
  if (!snapshot) {
    throw new ToolError('NOT_FOUND', `Snapshot ${snapshotId} not found`, {
      details: { snapshotId },
    });
  }

  // Lazy: the parser is only needed once a snapshotId resolves, matching the
  // domain's convention of keeping heavy parser wiring out of the boot path.
  const { HeapSnapshotParser } = await import('@modules/v8-inspector/HeapSnapshotParser');
  const parser = new HeapSnapshotParser();
  parser.feedChunk(snapshot.chunks);
  return { parser, nodes: parser.parseNodes(), edges: parser.parseEdges() };
}

function requireNode(
  byId: ReadonlyMap<number, ParsedNode>,
  nodeId: number,
  snapshotId: string,
): ParsedNode {
  const node = byId.get(nodeId);
  if (!node) {
    throw new ToolError('NOT_FOUND', `Node ${nodeId} not found in snapshot ${snapshotId}`, {
      details: { snapshotId, nodeId },
    });
  }
  return node;
}

function readNodeId(args: ToolArgs): number {
  const value = args['nodeId'];
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ToolError('VALIDATION', 'nodeId must be a positive integer', {
      details: { nodeId: value ?? null },
    });
  }
  return value;
}

function readLimit(args: ToolArgs, fallback: number, max: number): number {
  const value = argNumber(args, 'limit', fallback);
  if (!Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.min(Math.trunc(value), max);
}

/** Clamp an integer arg to at least `minimum`, falling back on absent/invalid input. */
function readClampedInt(args: ToolArgs, key: string, fallback: number, minimum: number): number {
  const value = argNumber(args, key, fallback);
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(Math.trunc(value), minimum);
}

function mapOutgoingEdges(
  edges: ParsedEdge[],
  fromId: number,
  byId: ReadonlyMap<number, ParsedNode>,
  limit: number,
): { rows: OutgoingEdgeRow[]; total: number } {
  const rows: OutgoingEdgeRow[] = [];
  let total = 0;
  for (const edge of edges) {
    if (edge.fromId !== fromId) continue;
    total += 1;
    if (rows.length >= limit) continue;
    rows.push({
      toNodeId: edge.toId,
      toName: String(edge.nameOrIndex),
      toClassName: byId.get(edge.toId)?.name ?? `(unknown:${edge.toId})`,
      type: edge.type,
    });
  }
  return { rows, total };
}

function mapIncomingEdges(
  edges: ParsedEdge[],
  toId: number,
  byId: ReadonlyMap<number, ParsedNode>,
  limit: number,
): { rows: IncomingEdgeRow[]; total: number } {
  const rows: IncomingEdgeRow[] = [];
  let total = 0;
  for (const edge of edges) {
    if (edge.toId !== toId) continue;
    total += 1;
    if (rows.length >= limit) continue;
    rows.push({
      fromNodeId: edge.fromId,
      fromName: String(edge.nameOrIndex),
      fromClassName: byId.get(edge.fromId)?.name ?? `(unknown:${edge.fromId})`,
      type: edge.type,
    });
  }
  return { rows, total };
}

/** Mask long string values: prefix only, plus the real length for triage. */
function maskStringValue(value: string): string {
  if (value.length <= DEFAULT_VALUE_PREVIEW) {
    return value;
  }
  return `${value.slice(0, DEFAULT_VALUE_PREVIEW)}… (${value.length} chars)`;
}

/** Outgoing edges of one node, or the incoming edges that reference it. */
export async function handleHeapSnapshotEdges(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = argStringRequired(args, 'snapshotId');
  const nodeId = readNodeId(args);
  const direction: EdgeDirection = argEnum(args, 'direction', DIRECTIONS, 'out') ?? 'out';
  const limit = readLimit(args, DEFAULT_EDGE_LIMIT, MAX_EDGE_LIMIT);

  const { nodes, edges } = await loadGraph(snapshotId);
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  requireNode(byId, nodeId, snapshotId);

  const mapped =
    direction === 'out'
      ? mapOutgoingEdges(edges, nodeId, byId, limit)
      : mapIncomingEdges(edges, nodeId, byId, limit);

  return {
    snapshotId,
    nodeId,
    direction,
    edges: mapped.rows,
    totalEdges: mapped.total,
    truncated: mapped.total > mapped.rows.length,
  };
}

/** Summary of one heap node: sizes, degree counts, and an edge preview. */
export async function handleHeapSnapshotNode(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = argStringRequired(args, 'snapshotId');
  const nodeId = readNodeId(args);

  const { parser, nodes, edges } = await loadGraph(snapshotId);
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  const node = requireNode(byId, nodeId, snapshotId);

  let retainedSize = node.selfSize;
  try {
    const retainedSizes = parser.computeRetainedSizes();
    retainedSize = retainedSizes.get(nodeId) ?? node.selfSize;
  } catch {
    // Fail soft: a malformed dominator graph should not hide the node itself.
  }

  let edgeCount = 0;
  let retainerCount = 0;
  for (const edge of edges) {
    if (edge.fromId === nodeId) edgeCount += 1;
    if (edge.toId === nodeId) retainerCount += 1;
  }

  const preview = mapOutgoingEdges(edges, nodeId, byId, EDGE_PREVIEW_LIMIT);

  return {
    snapshotId,
    nodeId: node.id,
    name: node.name,
    className: node.name,
    type: node.type,
    selfSize: node.selfSize,
    retainedSize,
    retainerCount,
    edgeCount,
    edgesPreview: preview.rows,
    // V8 names detached DOM trees with a "(Detached ...)" marker; anything
    // else is a heuristic-free "false" rather than a guess.
    detachedDOMTree: node.name.toLowerCase().includes('detached'),
  };
}

/** Repeated string values in the snapshot, ranked by total shallow size. */
export async function handleHeapDuplicateStrings(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = argStringRequired(args, 'snapshotId');
  const minCount = readClampedInt(args, 'minCount', 2, 1);
  const minSize = readClampedInt(args, 'minSize', 64, 0);
  const limit = readLimit(args, DEFAULT_GROUP_LIMIT, MAX_GROUP_LIMIT);

  const { nodes } = await loadGraph(snapshotId);

  const grouped = new Map<string, StringGroup>();
  let scanned = 0;
  for (const node of nodes) {
    if (STRING_NODE_TYPES[node.type] !== true) continue;
    scanned += 1;
    if (node.selfSize < minSize) continue;
    const existing = grouped.get(node.name);
    if (existing) {
      existing.count += 1;
      existing.totalSize += node.selfSize;
    } else {
      grouped.set(node.name, { value: node.name, count: 1, totalSize: node.selfSize });
    }
  }

  const qualifying = [...grouped.values()]
    .filter((group) => group.count >= minCount)
    .toSorted(
      (left, right) =>
        right.totalSize - left.totalSize ||
        right.count - left.count ||
        left.value.localeCompare(right.value),
    );

  const groups = qualifying.slice(0, limit).map((group) => ({
    value: maskStringValue(group.value),
    count: group.count,
    totalSize: group.totalSize,
  }));

  return {
    snapshotId,
    groups,
    scanned,
    truncated: qualifying.length > groups.length,
  };
}
