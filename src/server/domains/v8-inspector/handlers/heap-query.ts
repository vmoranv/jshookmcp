/**
 * Heap-snapshot query handlers: class listings, dominator chains, retaining
 * paths, and predicate-filtered object searches.
 *
 * Like heap-graph.ts these are pure reads over the in-memory snapshot cache —
 * no CDP session is created, so they work offline while the snapshot is still
 * cached.
 */

import { ToolError } from '@errors/ToolError';
import type { DominatorNode } from '@modules/v8-inspector/DominatorTreeBuilder';
import type {
  HeapSnapshotParser as HeapSnapshotParserType,
  ParsedEdge,
  ParsedNode,
} from '@modules/v8-inspector/HeapSnapshotParser';
import { argBool, argEnum, argNumber, argStringRequired } from '@server/domains/shared/parse-args';
import type { ToolArgs } from '@server/types';
import { getSnapshot } from './heap-snapshot';

const DEFAULT_CLASS_NODE_LIMIT = 100;
const MAX_CLASS_NODE_LIMIT = 1000;
const DEFAULT_QUERY_LIMIT = 50;
const MAX_QUERY_LIMIT = 1000;
const DEFAULT_MAX_DEPTH = 10;
const DEFAULT_MAX_PATHS = 10;
/** Hard cap on BFS expansions so a densely connected heap cannot stall the call. */
const MAX_PATH_EXPANSIONS = 50_000;

const SORT_FIELDS = new Set(['retainedSize', 'selfSize', 'name'] as const);
type SortField = 'retainedSize' | 'selfSize' | 'name';

interface LoadedSnapshot {
  parser: HeapSnapshotParserType;
  nodes: ParsedNode[];
  edges: ParsedEdge[];
}

interface HeapNodeRow {
  id: number;
  name: string;
  type: string;
  selfSize: number;
  retainedSize: number;
  edgeCount: number;
}

interface PathEntry {
  id: number;
  name: string;
  className: string;
  edgeName: string;
}

interface RetainingPath {
  path: PathEntry[];
  length: number;
}

interface PathQueueItem {
  id: number;
  path: PathEntry[];
  visited: Set<number>;
}

async function loadSnapshot(snapshotId: string): Promise<LoadedSnapshot> {
  const snapshot = getSnapshot(snapshotId);
  if (!snapshot) {
    throw new ToolError('NOT_FOUND', `Snapshot ${snapshotId} not found`, {
      details: { snapshotId },
    });
  }

  const { HeapSnapshotParser } = await import('@modules/v8-inspector/HeapSnapshotParser');
  const parser = new HeapSnapshotParser();
  parser.feedChunk(snapshot.chunks);
  return { parser, nodes: parser.parseNodes(), edges: parser.parseEdges() };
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

function readOffset(args: ToolArgs): number {
  const value = argNumber(args, 'offset', 0);
  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.trunc(value);
}

/** Clamp a positive-integer arg, falling back on absent/invalid input. */
function readPositiveInt(args: ToolArgs, key: string, fallback: number): number {
  const value = argNumber(args, key, fallback);
  if (!Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.trunc(value);
}

function buildById(nodes: ParsedNode[]): Map<number, ParsedNode> {
  return new Map(nodes.map((node) => [node.id, node] as const));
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

function countOutgoingEdges(edges: ParsedEdge[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const edge of edges) {
    counts.set(edge.fromId, (counts.get(edge.fromId) ?? 0) + 1);
  }
  return counts;
}

function toNodeRow(
  node: ParsedNode,
  retainedSizes: ReadonlyMap<number, number>,
  edgeCounts: ReadonlyMap<number, number>,
): HeapNodeRow {
  return {
    id: node.id,
    name: node.name,
    type: node.type,
    selfSize: node.selfSize,
    retainedSize: retainedSizes.get(node.id) ?? node.selfSize,
    edgeCount: edgeCounts.get(node.id) ?? 0,
  };
}

function compareBySizeAndId(
  left: HeapNodeRow,
  right: HeapNodeRow,
  field: 'retainedSize' | 'selfSize',
): number {
  return right[field] - left[field] || left.id - right.id;
}

/**
 * Nodes of one class, ranked by retained size (descending).
 *
 * `className` is matched exactly — use v8_heap_query_objects for pattern
 * matching across classes.
 */
export async function handleHeapClassNodes(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = argStringRequired(args, 'snapshotId');
  const className = argStringRequired(args, 'className');
  const minRetainedSize = argNumber(args, 'minRetainedSize', 0);
  const limit = readLimit(args, DEFAULT_CLASS_NODE_LIMIT, MAX_CLASS_NODE_LIMIT);
  const offset = readOffset(args);

  const { parser, edges } = await loadSnapshot(snapshotId);
  const matched = parser.getNodesByClassName(className);
  const retainedSizes = parser.computeRetainedSizes();
  const edgeCounts = countOutgoingEdges(edges);
  const floor = Number.isFinite(minRetainedSize) ? minRetainedSize : 0;

  const rows = matched
    .map((node) => toNodeRow(node, retainedSizes, edgeCounts))
    .filter((row) => row.retainedSize >= floor)
    .toSorted((left, right) => compareBySizeAndId(left, right, 'retainedSize'));

  return {
    snapshotId,
    className,
    total: rows.length,
    offset,
    limit,
    nodes: rows.slice(offset, offset + limit),
  };
}

/**
 * Immediate-dominator chain: each step names the node that retains the one
 * below it, ending at the domination-tree root. `chainDepth` is 0 for the
 * queried node.
 */
export async function handleHeapDominators(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = argStringRequired(args, 'snapshotId');
  const nodeId = readNodeId(args);

  const { nodes, edges } = await loadSnapshot(snapshotId);
  const byId = buildById(nodes);
  const node = requireNode(byId, nodeId, snapshotId);

  const { DominatorTreeBuilder } = await import('@modules/v8-inspector/DominatorTreeBuilder');
  const tree = new DominatorTreeBuilder().buildDominatorTree(nodes, edges);

  // Dominator tree children point at the nodes they immediately dominate, so
  // one traversal yields both parent links and retained sizes.
  const parentOf = new Map<number, number>();
  const retainedSizes = new Map<number, number>();
  const pending: DominatorNode[] = [tree];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) continue;
    retainedSizes.set(current.nodeId, current.retainedSize);
    for (const child of current.children) {
      parentOf.set(child.nodeId, current.nodeId);
      pending.push(child);
    }
  }

  const chain: Array<{
    id: number;
    name: string;
    selfSize: number;
    retainedSize: number;
    chainDepth: number;
  }> = [];
  const seen = new Set<number>();
  let cursor: number | undefined = node.id;
  while (cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor);
    const current = byId.get(cursor);
    if (!current) break;
    chain.push({
      id: current.id,
      name: current.name,
      selfSize: current.selfSize,
      retainedSize: retainedSizes.get(current.id) ?? current.selfSize,
      chainDepth: chain.length,
    });
    cursor = parentOf.get(cursor);
  }

  return { snapshotId, nodeId: node.id, chain };
}

function toPathEntry(candidate: ParsedNode, edgeName: string): PathEntry {
  return {
    id: candidate.id,
    name: candidate.name,
    className: candidate.name,
    edgeName,
  };
}

/**
 * Shortest reference paths from a node back to GC roots. Paths start at the
 * queried node (`edgeName` is empty) and end at a root; every later entry's
 * `edgeName` is the reference label on the retainer that points at the
 * previous entry.
 */
export async function handleHeapRetainingPaths(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = argStringRequired(args, 'snapshotId');
  const nodeId = readNodeId(args);
  const maxDepth = readPositiveInt(args, 'maxDepth', DEFAULT_MAX_DEPTH);
  const maxPaths = readPositiveInt(args, 'maxPaths', DEFAULT_MAX_PATHS);

  const { nodes, edges } = await loadSnapshot(snapshotId);
  const byId = buildById(nodes);
  const node = requireNode(byId, nodeId, snapshotId);

  // Reverse adjacency: for a node, who points at it and through which label.
  const retainers = new Map<number, Array<{ fromId: number; label: string }>>();
  const incomingCounts = new Map<number, number>();
  for (const edge of edges) {
    const label = String(edge.nameOrIndex);
    const list = retainers.get(edge.toId);
    if (list) {
      list.push({ fromId: edge.fromId, label });
    } else {
      retainers.set(edge.toId, [{ fromId: edge.fromId, label }]);
    }
    incomingCounts.set(edge.toId, (incomingCounts.get(edge.toId) ?? 0) + 1);
  }

  const isRoot = (candidate: ParsedNode): boolean =>
    candidate.name === '(GC roots)' ||
    candidate.name === '(GC root)' ||
    (incomingCounts.get(candidate.id) ?? 0) === 0;

  const paths: RetainingPath[] = [];
  const seenPaths = new Set<string>();
  const queue: PathQueueItem[] = [
    {
      id: node.id,
      path: [toPathEntry(node, '')],
      visited: new Set([node.id]),
    },
  ];
  let expansions = 0;

  while (queue.length > 0 && paths.length < maxPaths && expansions < MAX_PATH_EXPANSIONS) {
    const current = queue.shift();
    if (!current) break;
    expansions += 1;

    const currentNode = byId.get(current.id);
    if (!currentNode) continue;

    if (isRoot(currentNode)) {
      const key = current.path.map((entry) => entry.id).join('>');
      if (!seenPaths.has(key)) {
        seenPaths.add(key);
        paths.push({ path: current.path, length: current.path.length });
      }
      continue;
    }

    // `path.length - 1` is the number of hops taken so far.
    if (current.path.length - 1 >= maxDepth) continue;

    for (const retainer of retainers.get(current.id) ?? []) {
      if (current.visited.has(retainer.fromId)) continue;
      const retainerNode = byId.get(retainer.fromId);
      if (!retainerNode) continue;
      const nextPath = [...current.path, toPathEntry(retainerNode, retainer.label)];
      const nextVisited = new Set(current.visited);
      nextVisited.add(retainer.fromId);
      queue.push({ id: retainer.fromId, path: nextPath, visited: nextVisited });
    }
  }

  return {
    snapshotId,
    nodeId: node.id,
    maxDepth,
    maxPaths,
    paths,
    truncated: paths.length >= maxPaths && queue.length > 0,
  };
}

function compileClassNamePattern(className: string): RegExp {
  try {
    return new RegExp(className, 'i');
  } catch (error) {
    throw new ToolError('VALIDATION', `Invalid className pattern: ${className}`, {
      details: { className },
      cause: error instanceof Error ? error : undefined,
    });
  }
}

interface NodeQueryFilters {
  readonly classNamePattern: RegExp | undefined;
  readonly nameNeedle: string | undefined;
  readonly typeFilter: string | undefined;
  readonly isDetached: boolean | undefined;
  readonly propertyMatches: Map<number, boolean> | undefined;
}

function matchesNodeQuery(node: ParsedNode, filters: NodeQueryFilters): boolean {
  if (filters.classNamePattern && !filters.classNamePattern.test(node.name)) return false;
  if (filters.nameNeedle !== undefined && !node.name.toLowerCase().includes(filters.nameNeedle)) {
    return false;
  }
  if (filters.typeFilter !== undefined && node.type !== filters.typeFilter) return false;
  if (
    filters.isDetached !== undefined &&
    node.name.toLowerCase().includes('detached') !== filters.isDetached
  ) {
    return false;
  }
  if (filters.propertyMatches && filters.propertyMatches.get(node.id) !== true) return false;
  return true;
}

function compareNodeRows(left: HeapNodeRow, right: HeapNodeRow, sortBy: SortField): number {
  if (sortBy === 'name') {
    return (
      left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }) || left.id - right.id
    );
  }
  return compareBySizeAndId(left, right, sortBy);
}

/**
 * Objects matching every supplied predicate, paginated and sorted.
 *
 * `className` is a case-insensitive regular expression; `nameIncludes` is a
 * case-insensitive substring. `propertyName` matches the labels of the node's
 * outgoing edges.
 */
export async function handleHeapQueryObjects(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = argStringRequired(args, 'snapshotId');
  const classNameArg = args['className'];
  const nameIncludes = args['nameIncludes'];
  const typeArg = args['type'];
  const propertyNameArg = args['propertyName'];
  const isDetached = argBool(args, 'isDetached');
  const minRetainedSize = argNumber(args, 'minRetainedSize', 0);
  const sortBy: SortField = argEnum(args, 'sortBy', SORT_FIELDS, 'retainedSize') ?? 'retainedSize';
  const limit = readLimit(args, DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT);
  const offset = readOffset(args);

  if (classNameArg !== undefined && typeof classNameArg !== 'string') {
    throw new ToolError('VALIDATION', 'className must be a string', {
      details: { className: classNameArg ?? null },
    });
  }
  const classNamePattern =
    typeof classNameArg === 'string' ? compileClassNamePattern(classNameArg) : undefined;
  const nameNeedle = typeof nameIncludes === 'string' ? nameIncludes.toLowerCase() : undefined;
  const typeFilter = typeof typeArg === 'string' ? typeArg : undefined;
  const propertyNeedle =
    typeof propertyNameArg === 'string' ? propertyNameArg.toLowerCase() : undefined;
  const floor = Number.isFinite(minRetainedSize) ? minRetainedSize : 0;

  const { parser, nodes, edges } = await loadSnapshot(snapshotId);

  let propertyMatches: Map<number, boolean> | undefined;
  if (propertyNeedle !== undefined) {
    propertyMatches = new Map<number, boolean>();
    for (const edge of edges) {
      if (propertyMatches.get(edge.fromId) === true) continue;
      if (String(edge.nameOrIndex).toLowerCase().includes(propertyNeedle)) {
        propertyMatches.set(edge.fromId, true);
      }
    }
  }

  const retainedSizes = parser.computeRetainedSizes();
  const edgeCounts = countOutgoingEdges(edges);
  const filters: NodeQueryFilters = {
    classNamePattern,
    nameNeedle,
    typeFilter,
    isDetached,
    propertyMatches,
  };

  const rows: HeapNodeRow[] = [];
  for (const node of nodes) {
    if (!matchesNodeQuery(node, filters)) continue;
    const row = toNodeRow(node, retainedSizes, edgeCounts);
    if (row.retainedSize < floor) continue;
    rows.push(row);
  }

  rows.sort((left, right) => compareNodeRows(left, right, sortBy));

  return {
    snapshotId,
    total: rows.length,
    offset,
    limit,
    sortBy,
    nodes: rows.slice(offset, offset + limit),
  };
}
