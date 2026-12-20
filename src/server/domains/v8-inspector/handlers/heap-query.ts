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
import type { ParsedEdge, ParsedNode } from '@modules/v8-inspector/HeapSnapshotParser';
import { argBool, argEnum, argNumber, argStringRequired } from '@server/domains/shared/parse-args';
import type { ToolArgs } from '@server/types';
import { compileSafeRegex } from '@utils/safeRegExp';
import {
  readByteSizeRange,
  readMaxNameLength,
  readPageWindow,
  resolveHeapFilter,
  resolveHeapSnapshotId,
  sizeInRange,
  truncateName,
} from './heap-args';
import { loadParsedHeapSnapshot } from './heap-parser-cache';

const DEFAULT_CLASS_NODE_LIMIT = 100;
const MAX_CLASS_NODE_LIMIT = 1000;
const DEFAULT_QUERY_LIMIT = 50;
const MAX_QUERY_LIMIT = 1000;
const DEFAULT_MAX_DEPTH = 10;
const DEFAULT_MAX_PATHS = 10;
/** Hard cap on BFS expansions so a densely connected heap cannot stall the call. */
const MAX_PATH_EXPANSIONS = 50_000;

const SORT_FIELDS = new Set(['retainedSize', 'selfSize', 'name', 'id'] as const);
type SortField = 'retainedSize' | 'selfSize' | 'name' | 'id';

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

interface PathStepNode {
  readonly id: number;
  readonly edgeName: string;
  readonly depth: number;
  readonly parentIndex: number;
}

const loadSnapshot = loadParsedHeapSnapshot;

function readNodeId(args: ToolArgs): number {
  const value = args['nodeId'];
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ToolError('VALIDATION', 'nodeId must be a positive integer', {
      details: { nodeId: value ?? null },
    });
  }
  return value;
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
  const snapshotId = await resolveHeapSnapshotId(args);
  const className = argStringRequired(args, 'className');
  const minRetainedSize = argNumber(args, 'minRetainedSize', 0);
  const retainedRange = readByteSizeRange(args, 'retainedSize');
  const selfRange = readByteSizeRange(args, 'selfSize');
  const sortBy: SortField = argEnum(args, 'sortBy', SORT_FIELDS, 'retainedSize') ?? 'retainedSize';
  const maxNameLength = readMaxNameLength(args);
  const { limit, offset, pageIdx, pageSize } = readPageWindow(
    args,
    DEFAULT_CLASS_NODE_LIMIT,
    MAX_CLASS_NODE_LIMIT,
  );

  const { parser, nodes, edges } = await loadSnapshot(snapshotId);
  const filter = resolveHeapFilter(args, nodes, edges);
  const matched = parser.getNodesByClassName(className);
  const retainedSizes = parser.computeRetainedSizes();
  const edgeCounts = countOutgoingEdges(edges);
  const floor = Number.isFinite(minRetainedSize) ? minRetainedSize : 0;

  const rows = matched
    .map((node) => toNodeRow(node, retainedSizes, edgeCounts))
    .filter(
      (row) =>
        row.retainedSize >= floor &&
        (retainedRange === undefined || sizeInRange(row.retainedSize, retainedRange)) &&
        (selfRange === undefined || sizeInRange(row.selfSize, selfRange)) &&
        (filter.matchedIds === undefined || filter.matchedIds.has(row.id)),
    )
    .toSorted((left, right) => compareNodeRows(left, right, sortBy));

  return {
    snapshotId,
    className,
    total: rows.length,
    offset,
    limit,
    ...(pageIdx > 0 ? { pageIdx, pageSize } : {}),
    sortBy,
    nodes: rows
      .slice(offset, offset + limit)
      .map((row) => ({ ...row, name: truncateName(row.name, maxNameLength) })),
    ...(filter.filterName !== undefined ? { filterName: filter.filterName } : {}),
    ...(filter.limitations.length > 0 ? { limitations: filter.limitations } : {}),
  };
}

/**
 * Immediate-dominator chain: each step names the node that retains the one
 * below it, ending at the domination-tree root. `chainDepth` is 0 for the
 * queried node.
 */
export async function handleHeapDominators(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = await resolveHeapSnapshotId(args);
  const nodeId = readNodeId(args);
  const maxNameLength = readMaxNameLength(args);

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
      name: truncateName(current.name, maxNameLength),
      selfSize: current.selfSize,
      retainedSize: retainedSizes.get(current.id) ?? current.selfSize,
      chainDepth: chain.length,
    });
    cursor = parentOf.get(cursor);
  }

  return { snapshotId, nodeId: node.id, chain };
}

function toPathEntry(candidate: ParsedNode, edgeName: string, maxNameLength: number): PathEntry {
  return {
    id: candidate.id,
    name: truncateName(candidate.name, maxNameLength),
    className: truncateName(candidate.name, maxNameLength),
    edgeName,
  };
}

/**
 * Check whether `candidateId` already appears in the ancestor chain ending at `fromIndex`.
 *
 * @param steps - Parent-pointer BFS arena.
 * @param fromIndex - Arena index of the current BFS state.
 * @param candidateId - Heap node ID to test for a cycle.
 * @returns `true` if `candidateId` is already present along the current path.
 */
function hasCycleInAncestors(
  steps: readonly PathStepNode[],
  fromIndex: number,
  candidateId: number,
): boolean {
  let cursor = fromIndex;
  while (cursor >= 0) {
    const step = steps.at(cursor);
    if (!step) break;
    if (step.id === candidateId) return true;
    cursor = step.parentIndex;
  }
  return false;
}

/**
 * Materialize a root-reaching retaining path by backtracking parent pointers from `leafIndex`.
 *
 * @param steps - Parent-pointer BFS arena.
 * @param leafIndex - Arena index of the root-reaching step.
 * @param byId - Map of node IDs to parsed heap nodes.
 * @param maxNameLength - Maximum display length for node names.
 * @returns Canonical dedup key and materialized `RetainingPath` starting at the queried node.
 */
function reconstructRetainingPath(
  steps: readonly PathStepNode[],
  leafIndex: number,
  byId: ReadonlyMap<number, ParsedNode>,
  maxNameLength: number,
): { key: string; retainingPath: RetainingPath } | undefined {
  const chainIndices: number[] = [];
  let cursor = leafIndex;
  while (cursor >= 0) {
    chainIndices.push(cursor);
    const step = steps.at(cursor);
    if (!step) return undefined;
    cursor = step.parentIndex;
  }
  chainIndices.reverse();

  const entries: PathEntry[] = [];
  const keyParts: number[] = [];
  for (const stepIndex of chainIndices) {
    const step = steps.at(stepIndex);
    if (!step) return undefined;
    const parsedNode = byId.get(step.id);
    if (!parsedNode) return undefined;
    entries.push(toPathEntry(parsedNode, step.edgeName, maxNameLength));
    keyParts.push(step.id);
  }
  return {
    key: keyParts.join('>'),
    retainingPath: { path: entries, length: entries.length },
  };
}

/**
 * Shortest reference paths from a node back to GC roots. Paths start at the
 * queried node (`edgeName` is empty) and end at a root; every later entry's
 * `edgeName` is the reference label on the retainer that points at the
 * previous entry.
 *
 * @param args - Raw tool arguments containing `nodeId`, optional `snapshotId`, `maxDepth`, and `maxPaths`.
 * @returns Shortest retaining paths and truncation status.
 */
export async function handleHeapRetainingPaths(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = await resolveHeapSnapshotId(args);
  const nodeId = readNodeId(args);
  const maxDepth = readPositiveInt(args, 'maxDepth', DEFAULT_MAX_DEPTH);
  const maxPaths = readPositiveInt(args, 'maxPaths', DEFAULT_MAX_PATHS);
  const maxNameLength = readMaxNameLength(args);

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
  const steps: PathStepNode[] = [
    {
      id: node.id,
      edgeName: '',
      depth: 0,
      parentIndex: -1,
    },
  ];
  let head = 0;
  let expansions = 0;

  while (head < steps.length && paths.length < maxPaths && expansions < MAX_PATH_EXPANSIONS) {
    const currentIndex = head;
    head += 1;
    const current = steps.at(currentIndex);
    if (!current) break;
    expansions += 1;

    const currentNode = byId.get(current.id);
    if (!currentNode) continue;

    if (isRoot(currentNode)) {
      const reconstructed = reconstructRetainingPath(steps, currentIndex, byId, maxNameLength);
      if (reconstructed && !seenPaths.has(reconstructed.key)) {
        seenPaths.add(reconstructed.key);
        paths.push(reconstructed.retainingPath);
      }
      continue;
    }

    if (current.depth >= maxDepth) continue;

    for (const retainer of retainers.get(current.id) ?? []) {
      if (hasCycleInAncestors(steps, currentIndex, retainer.fromId)) continue;
      if (!byId.has(retainer.fromId)) continue;
      steps.push({
        id: retainer.fromId,
        edgeName: retainer.label,
        depth: current.depth + 1,
        parentIndex: currentIndex,
      });
    }
  }

  return {
    snapshotId,
    nodeId: node.id,
    maxDepth,
    maxPaths,
    paths,
    truncated:
      (paths.length >= maxPaths || expansions >= MAX_PATH_EXPANSIONS) && head < steps.length,
  };
}

/**
 * Compile a user-supplied className regex pattern with ReDoS safety validation.
 *
 * @param className - Case-insensitive regular expression pattern.
 * @returns Validated `RegExp` instance.
 */
function compileClassNamePattern(className: string): RegExp {
  try {
    return compileSafeRegex(className, 'i');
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
  if (sortBy === 'id') {
    return left.id - right.id;
  }
  if (sortBy === 'name') {
    return (
      left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }) || left.id - right.id
    );
  }
  return compareBySizeAndId(left, right, sortBy);
}

interface QueryInputs {
  readonly classNamePattern: RegExp | undefined;
  readonly nameNeedle: string | undefined;
  readonly typeFilter: string | undefined;
  readonly propertyNeedle: string | undefined;
  readonly isDetached: boolean | undefined;
  readonly floor: number;
}

function readQueryInputs(args: ToolArgs): QueryInputs {
  const classNameArg = args['className'];
  if (classNameArg !== undefined && typeof classNameArg !== 'string') {
    throw new ToolError('VALIDATION', 'className must be a string', {
      details: { className: classNameArg ?? null },
    });
  }
  const nameIncludes = args['nameIncludes'];
  const typeArg = args['type'];
  const propertyNameArg = args['propertyName'];
  const minRetainedSize = argNumber(args, 'minRetainedSize', 0);
  return {
    classNamePattern:
      typeof classNameArg === 'string' ? compileClassNamePattern(classNameArg) : undefined,
    nameNeedle: typeof nameIncludes === 'string' ? nameIncludes.toLowerCase() : undefined,
    typeFilter: typeof typeArg === 'string' ? typeArg : undefined,
    propertyNeedle: typeof propertyNameArg === 'string' ? propertyNameArg.toLowerCase() : undefined,
    isDetached: argBool(args, 'isDetached'),
    floor: Number.isFinite(minRetainedSize) ? minRetainedSize : 0,
  };
}

function buildPropertyMatches(
  edges: ParsedEdge[],
  needle: string | undefined,
): Map<number, boolean> | undefined {
  if (needle === undefined) return undefined;
  const matches = new Map<number, boolean>();
  for (const edge of edges) {
    if (matches.get(edge.fromId) === true) continue;
    if (String(edge.nameOrIndex).toLowerCase().includes(needle)) {
      matches.set(edge.fromId, true);
    }
  }
  return matches;
}

function filterQueryRows(
  nodes: ParsedNode[],
  filters: NodeQueryFilters,
  filter: ReturnType<typeof resolveHeapFilter>,
  retainedSizes: Map<number, number>,
  edgeCounts: Map<number, number>,
  inputs: QueryInputs,
  retainedRange: ReturnType<typeof readByteSizeRange>,
  selfRange: ReturnType<typeof readByteSizeRange>,
): HeapNodeRow[] {
  const rows: HeapNodeRow[] = [];
  for (const node of nodes) {
    if (!matchesNodeQuery(node, filters)) continue;
    if (filter.matchedIds !== undefined && !filter.matchedIds.has(node.id)) continue;
    const row = toNodeRow(node, retainedSizes, edgeCounts);
    if (row.retainedSize < inputs.floor) continue;
    if (retainedRange !== undefined && !sizeInRange(row.retainedSize, retainedRange)) continue;
    if (selfRange !== undefined && !sizeInRange(row.selfSize, selfRange)) continue;
    rows.push(row);
  }
  return rows;
}

/**
 * Objects matching every supplied predicate, paginated and sorted.
 *
 * `className` is a case-insensitive regular expression; `nameIncludes` is a
 * case-insensitive substring. `propertyName` matches the labels of the node's
 * outgoing edges.
 */
export async function handleHeapQueryObjects(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = await resolveHeapSnapshotId(args);
  const inputs = readQueryInputs(args);
  const retainedRange = readByteSizeRange(args, 'retainedSize');
  const selfRange = readByteSizeRange(args, 'selfSize');
  const sortBy: SortField = argEnum(args, 'sortBy', SORT_FIELDS, 'retainedSize') ?? 'retainedSize';
  const maxNameLength = readMaxNameLength(args);
  const { limit, offset, pageIdx, pageSize } = readPageWindow(
    args,
    DEFAULT_QUERY_LIMIT,
    MAX_QUERY_LIMIT,
  );

  const { parser, nodes, edges } = await loadSnapshot(snapshotId);
  const filter = resolveHeapFilter(args, nodes, edges);
  const propertyMatches = buildPropertyMatches(edges, inputs.propertyNeedle);
  const retainedSizes = parser.computeRetainedSizes();
  const edgeCounts = countOutgoingEdges(edges);
  const filters: NodeQueryFilters = {
    classNamePattern: inputs.classNamePattern,
    nameNeedle: inputs.nameNeedle,
    typeFilter: inputs.typeFilter,
    isDetached: inputs.isDetached,
    propertyMatches,
  };

  const rows = filterQueryRows(
    nodes,
    filters,
    filter,
    retainedSizes,
    edgeCounts,
    inputs,
    retainedRange,
    selfRange,
  );
  rows.sort((left, right) => compareNodeRows(left, right, sortBy));

  return {
    snapshotId,
    total: rows.length,
    offset,
    limit,
    ...(pageIdx > 0 ? { pageIdx, pageSize } : {}),
    sortBy,
    nodes: rows
      .slice(offset, offset + limit)
      .map((row) => ({ ...row, name: truncateName(row.name, maxNameLength) })),
    ...(filter.filterName !== undefined ? { filterName: filter.filterName } : {}),
    ...(filter.limitations.length > 0 ? { limitations: filter.limitations } : {}),
  };
}
