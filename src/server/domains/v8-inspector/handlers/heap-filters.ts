/**
 * DevTools-compatible named filters (`filterName`) for heap-snapshot queries.
 *
 * DevTools defines "objects retained by X" as the nodes that become unreachable
 * when every path through X is cut: it BFS-walks the graph from the GC root and
 * reports the unreached nodes. The filters below reproduce that traversal over
 * `ParsedNode`/`ParsedEdge` data.
 *
 * Native-context attribution (`sharedNativeContext`, `noNativeContext`,
 * `attributedToSpecificNativeContext`) is computed by
 * NativeContextAttribution, which ports the DevTools worker algorithm over the
 * parsed map/native_context edge graph.
 */

import {
  buildNativeContextAttribution,
  NO_NATIVE_CONTEXT,
  SHARED_NATIVE_CONTEXT,
  type NativeContextAttribution,
} from '@modules/v8-inspector/NativeContextAttribution';
import type { ParsedEdge, ParsedNode } from '@modules/v8-inspector/HeapSnapshotParser';

export const HEAP_FILTER_NAMES = new Set([
  'objectsRetainedByDetachedDomNodes',
  'objectsRetainedByConsole',
  'objectsRetainedByEventHandlers',
  'objectsRetainedByContexts',
  'sharedNativeContext',
  'noNativeContext',
  'attributedToSpecificNativeContext',
] as const);

export type HeapFilterName =
  | 'objectsRetainedByDetachedDomNodes'
  | 'objectsRetainedByConsole'
  | 'objectsRetainedByEventHandlers'
  | 'objectsRetainedByContexts'
  | 'sharedNativeContext'
  | 'noNativeContext'
  | 'attributedToSpecificNativeContext';

export interface HeapFilterResolution {
  /** Node ids that pass the filter (empty when the filter is unsupported). */
  matchedIds: Set<number>;
  supported: boolean;
  /** Non-fatal notes about heuristics or unsupported filters. */
  limitations: string[];
}

const DETACHED_DOM_LIMITATION =
  'This snapshot has no detachedness node field; detached DOM nodes are approximated ' +
  'from V8 name markers ("(Detached …)").';

function isContextNode(node: ParsedNode): boolean {
  return node.name === 'system / Context' || node.name.startsWith('system / Context / ');
}

const DOM_LINK_STATE_DETACHED = 2;

function isDetachedDomNode(node: ParsedNode): boolean {
  if (typeof node.detachedness === 'number') {
    return node.detachedness === DOM_LINK_STATE_DETACHED;
  }
  // Older snapshots omit detachedness; fall back to the V8 name marker.
  return /^\(?Detached\b/.test(node.name);
}

function isConsoleEdge(edge: ParsedEdge, from: ParsedNode): boolean {
  return (
    from.type === 'synthetic' &&
    typeof edge.nameOrIndex === 'string' &&
    edge.nameOrIndex.endsWith(' / DevTools console')
  );
}

function isGcRoot(node: ParsedNode): boolean {
  return node.name === '(GC roots)' || node.name === '(GC root)' || node.name === '(GC Roots)';
}

function buildOutgoing(edges: ParsedEdge[]): Map<number, ParsedEdge[]> {
  const outgoing = new Map<number, ParsedEdge[]>();
  for (const edge of edges) {
    const list = outgoing.get(edge.fromId);
    if (list) {
      list.push(edge);
    } else {
      outgoing.set(edge.fromId, [edge]);
    }
  }
  return outgoing;
}

function edgeTargetByLabel(
  outgoing: ReadonlyMap<number, ParsedEdge[]>,
  nodeId: number,
  label: string,
): number | undefined {
  return outgoing.get(nodeId)?.find((edge) => String(edge.nameOrIndex) === label)?.toId;
}

function hasCodeEdge(outgoing: ReadonlyMap<number, ParsedEdge[]>, nodeId: number): boolean {
  return edgeTargetByLabel(outgoing, nodeId, 'code') !== undefined;
}

/**
 * Port of DevTools' V8EventListener analysis: the callback_object_ (element
 * edge "1") either is the handler function itself or wraps it. Mark the node
 * that actually carries the `code` edge, falling back to the callback node.
 */
function collectEventHandlerIds(nodes: ParsedNode[], edges: ParsedEdge[]): Set<number> {
  const outgoing = buildOutgoing(edges);
  const eventHandlerIds = new Set<number>();
  for (const node of nodes) {
    if (node.name !== 'V8EventListener') continue;
    const callbackId = edgeTargetByLabel(outgoing, node.id, '1');
    if (callbackId === undefined) continue;
    if (hasCodeEdge(outgoing, callbackId)) {
      eventHandlerIds.add(callbackId);
      continue;
    }

    let foundChildWithCode = false;
    for (const edge of outgoing.get(callbackId) ?? []) {
      if (hasCodeEdge(outgoing, edge.toId)) {
        eventHandlerIds.add(edge.toId);
        foundChildWithCode = true;
        break;
      }
    }
    if (!foundChildWithCode) eventHandlerIds.add(callbackId);
  }
  return eventHandlerIds;
}

function findRoots(nodes: ParsedNode[], edges: ParsedEdge[]): ParsedNode[] {
  const roots = nodes.filter(isGcRoot);
  if (roots.length > 0) {
    return roots;
  }
  // Fall back to nodes nothing points at; a "-1" synthetic root is the norm.
  const incoming = new Set<number>();
  for (const edge of edges) {
    incoming.add(edge.toId);
  }
  const unattached = nodes.filter((node) => !incoming.has(node.id));
  return unattached.length > 0 ? unattached : nodes.slice(0, 1);
}

interface TraversalFilter {
  blockNode?: (node: ParsedNode) => boolean;
  blockEdge?: (edge: ParsedEdge, from: ParsedNode) => boolean;
}

/**
 * Mark nodes reachable from the GC roots without crossing blocked nodes/edges;
 * the filter result is every node left unmarked.
 */
function collectRetained(
  nodes: ParsedNode[],
  edges: ParsedEdge[],
  filter: TraversalFilter,
): Set<number> {
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  const outgoing = buildOutgoing(edges);
  const visited = new Set<number>();
  const queue: number[] = [];
  for (const root of findRoots(nodes, edges)) {
    visited.add(root.id);
    queue.push(root.id);
  }

  for (let index = 0; index < queue.length; index += 1) {
    const currentId = queue[index]!;
    const current = byId.get(currentId);
    for (const edge of outgoing.get(currentId) ?? []) {
      if (current && filter.blockEdge?.(edge, current)) continue;
      const target = byId.get(edge.toId);
      if (!target || filter.blockNode?.(target)) continue;
      if (visited.has(target.id)) continue;
      visited.add(target.id);
      queue.push(target.id);
    }
  }

  const matchedIds = new Set<number>();
  for (const node of nodes) {
    if (!visited.has(node.id)) {
      matchedIds.add(node.id);
    }
  }
  return matchedIds;
}

function collectAttributionMatches(
  nodes: ParsedNode[],
  attribution: NativeContextAttribution,
  owner: number,
): Set<number> {
  const matchedIds = new Set<number>();
  for (let ordinal = 0; ordinal < nodes.length; ordinal += 1) {
    const node = nodes[ordinal];
    if (node && attribution.attribution[ordinal] === owner) {
      matchedIds.add(node.id);
    }
  }
  return matchedIds;
}

function resolveNativeContextFilter(
  filterName: 'sharedNativeContext' | 'noNativeContext' | 'attributedToSpecificNativeContext',
  nodes: ParsedNode[],
  edges: ParsedEdge[],
  objectId?: number,
): HeapFilterResolution {
  const attribution = buildNativeContextAttribution(nodes, edges);
  const missingContexts = attribution.nativeContextOrdinals.length === 0;

  if (filterName === 'sharedNativeContext') {
    return {
      matchedIds: collectAttributionMatches(nodes, attribution, SHARED_NATIVE_CONTEXT),
      supported: true,
      limitations: missingContexts
        ? ['Snapshot contains no NativeContext nodes; no object can be shared between contexts.']
        : [],
    };
  }

  if (filterName === 'noNativeContext') {
    return {
      matchedIds: collectAttributionMatches(nodes, attribution, NO_NATIVE_CONTEXT),
      supported: true,
      limitations: missingContexts
        ? ['Snapshot contains no NativeContext nodes; every node is unattributed.']
        : [],
    };
  }

  if (objectId === undefined) {
    return {
      matchedIds: new Set<number>(),
      supported: false,
      limitations: ['objectId is required when filterName is attributedToSpecificNativeContext.'],
    };
  }

  const targetOrdinal = attribution.ordinalById.get(objectId);
  if (targetOrdinal === undefined) {
    return {
      matchedIds: new Set<number>(),
      supported: false,
      limitations: [`Node ${objectId} is not present in this snapshot.`],
    };
  }
  if (!attribution.nativeContextOrdinals.includes(targetOrdinal)) {
    return {
      matchedIds: new Set<number>(),
      supported: true,
      limitations: [
        `Node ${objectId} is not a NativeContext node; no objects are attributed to it.`,
      ],
    };
  }

  return {
    matchedIds: collectAttributionMatches(nodes, attribution, targetOrdinal),
    supported: true,
    limitations: [],
  };
}

/**
 * Resolve a `filterName` to the node ids it keeps.
 *
 * `objectId` is only meaningful for `attributedToSpecificNativeContext`; it is
 * the heap node id of a NativeContext node.
 */
export function applyHeapFilter(
  filterName: HeapFilterName,
  nodes: ParsedNode[],
  edges: ParsedEdge[],
  objectId?: number,
): HeapFilterResolution {
  switch (filterName) {
    case 'objectsRetainedByContexts':
      return {
        matchedIds: collectRetained(nodes, edges, { blockNode: isContextNode }),
        supported: true,
        limitations: [],
      };
    case 'objectsRetainedByDetachedDomNodes': {
      const hasDetachednessField = nodes.some((node) => typeof node.detachedness === 'number');
      return {
        matchedIds: collectRetained(nodes, edges, { blockNode: isDetachedDomNode }),
        supported: true,
        limitations: hasDetachednessField ? [] : [DETACHED_DOM_LIMITATION],
      };
    }
    case 'objectsRetainedByConsole':
      return {
        matchedIds: collectRetained(nodes, edges, { blockEdge: isConsoleEdge }),
        supported: true,
        limitations: [],
      };
    case 'objectsRetainedByEventHandlers': {
      const eventHandlerIds = collectEventHandlerIds(nodes, edges);
      return {
        matchedIds: collectRetained(nodes, edges, {
          blockNode: (node) => eventHandlerIds.has(node.id),
        }),
        supported: true,
        limitations: [],
      };
    }
    default:
      return resolveNativeContextFilter(filterName, nodes, edges, objectId);
  }
}
