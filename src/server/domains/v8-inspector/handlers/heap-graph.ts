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
import { argBool, argEnum, argNumber } from '@server/domains/shared/parse-args';
import type { ToolArgs } from '@server/types';
import {
  readByteSizeRange,
  readMaxNameLength,
  readPageWindow,
  resolveHeapSnapshotId,
  sizeInRange,
  truncateName,
  type ByteSizeRange,
} from './heap-args';
import { getSnapshot } from './heap-snapshot';

const DIRECTIONS = new Set(['out', 'in'] as const);
type EdgeDirection = 'out' | 'in';

const EDGE_SORT_FIELDS = new Set(['retainedSize', 'selfSize', 'name'] as const);
type EdgeSortField = 'retainedSize' | 'selfSize' | 'name';

/** V8 node types whose `name` is the string payload (not a constructor name). */
const STRING_NODE_TYPES: Readonly<Record<string, true>> = {
  string: true,
  'concatenated string': true,
  'sliced string': true,
};

/** Node types representing primitive values rather than heap objects. */
const PRIMITIVE_NODE_TYPES: Readonly<Record<string, true>> = {
  number: true,
  string: true,
  boolean: true,
  bigint: true,
  symbol: true,
};

const DEFAULT_EDGE_LIMIT = 100;
const MAX_EDGE_LIMIT = 1000;
const EDGE_PREVIEW_LIMIT = 20;
const DEFAULT_GROUP_LIMIT = 50;
const MAX_GROUP_LIMIT = 500;
const MAX_NODE_IDS_PER_GROUP = 1000;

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
  /** First `maxNodeIds` node ids in scan order; omitted when ids were not requested. */
  nodeIds?: number[];
}

interface EdgeCandidate {
  row: OutgoingEdgeRow | IncomingEdgeRow;
  neighborId: number;
  neighborName: string;
  selfSize: number;
  retainedSize: number;
}

interface EdgeScanOptions {
  readonly nodeId: number;
  readonly direction: EdgeDirection;
  readonly excludePrimitives: boolean;
  readonly minRetainedSize: number;
  readonly retainedRange: ByteSizeRange | undefined;
  readonly selfRange: ByteSizeRange | undefined;
  readonly maxNameLength: number;
}

function computeEdgeSizes(
  parser: HeapSnapshotParserType,
  requested: boolean,
): Map<number, number> | undefined {
  if (!requested) return undefined;
  try {
    return parser.computeRetainedSizes();
  } catch {
    // Fail soft: fall back to shallow sizes for ordering/filtering.
    return new Map();
  }
}

function edgePassesFilters(
  neighbor: ParsedNode | undefined,
  sizes: { selfSize: number; retainedSize: number },
  options: EdgeScanOptions,
): boolean {
  if (
    options.excludePrimitives &&
    neighbor !== undefined &&
    PRIMITIVE_NODE_TYPES[neighbor.type] === true
  ) {
    return false;
  }
  if (options.minRetainedSize > 0 && sizes.retainedSize < options.minRetainedSize) return false;
  if (
    options.retainedRange !== undefined &&
    !sizeInRange(sizes.retainedSize, options.retainedRange)
  ) {
    return false;
  }
  if (options.selfRange !== undefined && !sizeInRange(sizes.selfSize, options.selfRange)) {
    return false;
  }
  return true;
}

function collectEdgeCandidates(
  edges: ParsedEdge[],
  byId: ReadonlyMap<number, ParsedNode>,
  retainedSizes: Map<number, number> | undefined,
  options: EdgeScanOptions,
  paging: { sortBy: EdgeSortField | undefined; offset: number; limit: number },
): { candidates: EdgeCandidate[]; total: number } {
  const candidates: EdgeCandidate[] = [];
  let total = 0;
  for (const edge of edges) {
    const fromMatches = options.direction === 'out' && edge.fromId === options.nodeId;
    const toMatches = options.direction === 'in' && edge.toId === options.nodeId;
    if (!fromMatches && !toMatches) continue;

    const neighborId = options.direction === 'out' ? edge.toId : edge.fromId;
    const neighbor = byId.get(neighborId);
    const selfSize = neighbor?.selfSize ?? 0;
    const retainedSize = retainedSizes?.get(neighborId) ?? selfSize;
    if (!edgePassesFilters(neighbor, { selfSize, retainedSize }, options)) continue;

    total += 1;
    // Without a sort the scan order is stable: skip rows before the page and
    // stop materializing once the page is full.
    if (
      paging.sortBy === undefined &&
      (total - 1 < paging.offset || candidates.length >= paging.limit)
    ) {
      continue;
    }
    const neighborName = neighbor?.name ?? `(unknown:${neighborId})`;
    candidates.push({
      row: buildEdgeRow(edge, truncateName(neighborName, options.maxNameLength), options.direction),
      neighborId,
      neighborName,
      selfSize,
      retainedSize,
    });
  }
  return { candidates, total };
}

function compareEdgeCandidates(
  left: EdgeCandidate,
  right: EdgeCandidate,
  sortBy: EdgeSortField,
): number {
  if (sortBy === 'selfSize') {
    if (left.selfSize !== right.selfSize) return right.selfSize - left.selfSize;
  } else if (sortBy === 'retainedSize' && left.retainedSize !== right.retainedSize) {
    return right.retainedSize - left.retainedSize;
  } else if (sortBy === 'name') {
    const byName = left.neighborName.localeCompare(right.neighborName);
    if (byName !== 0) return byName;
  }
  return right.retainedSize - left.retainedSize || left.neighborId - right.neighborId;
}

function buildEdgeRow(
  edge: ParsedEdge,
  neighborName: string,
  direction: EdgeDirection,
): OutgoingEdgeRow | IncomingEdgeRow {
  if (direction === 'out') {
    return {
      toNodeId: edge.toId,
      toName: String(edge.nameOrIndex),
      toClassName: neighborName,
      type: edge.type,
    };
  }
  return {
    fromNodeId: edge.fromId,
    fromName: String(edge.nameOrIndex),
    fromClassName: neighborName,
    type: edge.type,
  };
}

/**
 * Parsed-parser cache keyed by the snapshot's `chunks` array identity.
 *
 * Bounded by construction: a WeakMap entry dies with the array it is keyed on,
 * and that array is only ever reachable from the snapshot cache entry. When
 * `enforceSnapshotCacheRetention` / `enforceSnapshotRetention` / release evict a
 * snapshot, its chunks array becomes unreachable and the parsed parser goes with
 * it — so a cached parser can never outlive its snapshot or exceed the cache's
 * count/byte budget. `heap-snapshot.ts` re-`set`s an entry after persistence
 * with a spread that keeps the same `chunks` reference, so the cache survives
 * that refresh.
 */
const parserCache = new WeakMap<string[], HeapSnapshotParserType>();

async function loadGraph(snapshotId: string): Promise<LoadedGraph> {
  const snapshot = getSnapshot(snapshotId);
  if (!snapshot) {
    throw new ToolError('NOT_FOUND', `Snapshot ${snapshotId} not found`, {
      details: { snapshotId },
    });
  }

  let parser = parserCache.get(snapshot.chunks);
  if (!parser) {
    // Lazy: the parser is only needed once a snapshotId resolves, matching the
    // domain's convention of keeping heavy parser wiring out of the boot path.
    const { HeapSnapshotParser } = await import('@modules/v8-inspector/HeapSnapshotParser');
    parser = new HeapSnapshotParser();
    parser.feedChunk(snapshot.chunks);
    parserCache.set(snapshot.chunks, parser);
  }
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

/** Mask long string values: prefix only, plus the real length for triage. */
function maskStringValue(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, maxLength)}… (${value.length} chars)`;
}

/** Outgoing edges of one node, or the incoming edges that reference it. */
export async function handleHeapSnapshotEdges(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = await resolveHeapSnapshotId(args);
  const nodeId = readNodeId(args);
  const direction: EdgeDirection = argEnum(args, 'direction', DIRECTIONS, 'out') ?? 'out';
  const { limit, offset, pageIdx, pageSize } = readPageWindow(
    args,
    DEFAULT_EDGE_LIMIT,
    MAX_EDGE_LIMIT,
  );
  const excludePrimitives = argBool(args, 'excludePrimitives', false);
  const sortBy: EdgeSortField | undefined = argEnum(args, 'sortBy', EDGE_SORT_FIELDS);
  const minRetainedSize = readClampedInt(args, 'minRetainedSize', 0, 0);
  const retainedRange = readByteSizeRange(args, 'retainedSize');
  const selfRange = readByteSizeRange(args, 'selfSize');
  const maxNameLength = readMaxNameLength(args);

  const { parser, nodes, edges } = await loadGraph(snapshotId);
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  requireNode(byId, nodeId, snapshotId);

  const needsSizes = sortBy !== undefined || minRetainedSize > 0;
  const retainedSizes = computeEdgeSizes(parser, needsSizes);
  const { candidates, total } = collectEdgeCandidates(
    edges,
    byId,
    retainedSizes,
    {
      nodeId,
      direction,
      excludePrimitives,
      minRetainedSize,
      retainedRange,
      selfRange,
      maxNameLength,
    },
    { sortBy, offset, limit },
  );

  if (sortBy !== undefined) {
    candidates.sort((left, right) => compareEdgeCandidates(left, right, sortBy));
  }
  const page = sortBy === undefined ? candidates : candidates.slice(offset, offset + limit);
  const rows = page.map((candidate) =>
    needsSizes
      ? { ...candidate.row, selfSize: candidate.selfSize, retainedSize: candidate.retainedSize }
      : candidate.row,
  );

  return {
    snapshotId,
    nodeId,
    direction,
    edges: rows,
    totalEdges: total,
    truncated: offset + rows.length < total,
    ...(pageIdx > 0 ? { pageIdx, pageSize } : {}),
    ...(sortBy !== undefined ? { sortBy } : {}),
  };
}

/** Summary of one heap node: sizes, degree counts, and an edge preview. */
export async function handleHeapSnapshotNode(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = await resolveHeapSnapshotId(args);
  const nodeId = readNodeId(args);
  const maxNameLength = readMaxNameLength(args);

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
    name: truncateName(node.name, maxNameLength),
    className: truncateName(node.name, maxNameLength),
    type: node.type,
    selfSize: node.selfSize,
    retainedSize,
    retainerCount,
    edgeCount,
    edgesPreview: preview.rows.map((row) => ({
      ...row,
      toName: truncateName(row.toName, maxNameLength),
      toClassName: truncateName(row.toClassName, maxNameLength),
    })),
    // V8 names detached DOM trees with a "(Detached ...)" marker; anything
    // else is a heuristic-free "false" rather than a guess.
    detachedDOMTree: node.name.toLowerCase().includes('detached'),
  };
}

/** Repeated string values in the snapshot, ranked by total shallow size. */
export async function handleHeapDuplicateStrings(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = await resolveHeapSnapshotId(args);
  const minCount = readClampedInt(args, 'minCount', 2, 1);
  const minSize = readClampedInt(args, 'minSize', 64, 0);
  const maxNameLength = readMaxNameLength(args);
  const { limit, offset, pageIdx, pageSize } = readPageWindow(
    args,
    DEFAULT_GROUP_LIMIT,
    MAX_GROUP_LIMIT,
  );
  const maxNodeIds = Math.min(readClampedInt(args, 'maxNodeIds', 0, 0), MAX_NODE_IDS_PER_GROUP);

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
      const ids = existing.nodeIds;
      if (maxNodeIds > 0 && ids !== undefined && ids.length < maxNodeIds) {
        ids.push(node.id);
      }
    } else {
      grouped.set(node.name, {
        value: node.name,
        count: 1,
        totalSize: node.selfSize,
        ...(maxNodeIds > 0 ? { nodeIds: [node.id] } : {}),
      });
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

  const groups = qualifying.slice(offset, offset + limit).map((group) => ({
    value: maskStringValue(group.value, maxNameLength),
    count: group.count,
    totalSize: group.totalSize,
    ...(group.nodeIds !== undefined ? { nodeIds: group.nodeIds } : {}),
  }));

  return {
    snapshotId,
    groups,
    scanned,
    ...(pageIdx > 0 ? { pageIdx, pageSize } : {}),
    truncated: offset + groups.length < qualifying.length,
  };
}
