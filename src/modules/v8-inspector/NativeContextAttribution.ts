/**
 * Native-context attribution over a parsed V8 heap snapshot.
 *
 * Ports the algorithm DevTools' heap-snapshot worker uses:
 *
 * 1. Anchor every `NativeContext` node to its own ordinal.
 * 2. Anchor ordinary objects whose `map -> map -> native_context` chain ends at
 *    a NativeContext. V8 maps do not point at their context directly; the
 *    meta-map does, so the two-hop lookup is required.
 * 3. Propagate anchors over strong edges. A node reached by one context keeps
 *    that owner; a second, different owner turns it into SHARED. Weak and
 *    shortcut edges never carry ownership.
 *
 * The result is per-ordinal, matching DevTools' `nativeContext_<nodeIndex>`
 * filter contract. `attributedToSpecificNativeContext` therefore compares
 * against the native context's ordinal, not its heap node id.
 */

import type { ParsedEdge, ParsedNode } from './HeapSnapshotParser';

export const NO_NATIVE_CONTEXT = -1;
export const SHARED_NATIVE_CONTEXT = -2;

export interface NativeContextAttribution {
  /** Owner per node ordinal: a NativeContext ordinal, NO, or SHARED. */
  attribution: Int32Array;
  /** Heap node id -> node ordinal. */
  ordinalById: ReadonlyMap<number, number>;
  /** Ordinals of the NativeContext nodes found in this snapshot. */
  nativeContextOrdinals: readonly number[];
}

interface Adjacency {
  head: Int32Array;
  next: Int32Array;
  target: Int32Array;
}

function isNativeContextName(name: string): boolean {
  const normalized = name.startsWith('Detached ') ? name.slice('Detached '.length) : name;
  return (
    normalized === 'system / NativeContext' || normalized.startsWith('system / NativeContext / ')
  );
}

function buildAdjacency(
  nodes: ParsedNode[],
  edges: ParsedEdge[],
  ordinalById: ReadonlyMap<number, number>,
): Adjacency {
  const head = new Int32Array(nodes.length).fill(-1);
  const next = new Int32Array(edges.length).fill(-1);
  const target = new Int32Array(edges.length).fill(-1);

  for (let index = 0; index < edges.length; index += 1) {
    const edge = edges[index];
    if (!edge || edge.type === 'weak' || edge.type === 'shortcut') continue;
    const fromOrdinal = ordinalById.get(edge.fromId);
    const toOrdinal = ordinalById.get(edge.toId);
    if (fromOrdinal === undefined || toOrdinal === undefined) continue;
    target[index] = toOrdinal;
    next[index] = head[fromOrdinal] ?? -1;
    head[fromOrdinal] = index;
  }

  return { head, next, target };
}

function mergeOwner(current: number, incoming: number): number {
  if (current === SHARED_NATIVE_CONTEXT) return SHARED_NATIVE_CONTEXT;
  if (current === NO_NATIVE_CONTEXT) return incoming;
  return current === incoming ? current : SHARED_NATIVE_CONTEXT;
}

function buildOrdinalById(nodes: ParsedNode[]): Map<number, number> {
  const ordinalById = new Map<number, number>();
  for (let ordinal = 0; ordinal < nodes.length; ordinal += 1) {
    const node = nodes[ordinal];
    if (node) ordinalById.set(node.id, ordinal);
  }
  return ordinalById;
}

interface NativeContextAnchors {
  isNativeContext: Uint8Array;
  nativeContextEdge: Int32Array;
  nativeContextOrdinals: number[];
}

function collectNativeContextAnchors(nodes: ParsedNode[]): NativeContextAnchors {
  const isNativeContext = new Uint8Array(nodes.length);
  const nativeContextEdge = new Int32Array(nodes.length).fill(-1);
  const nativeContextOrdinals: number[] = [];

  for (let ordinal = 0; ordinal < nodes.length; ordinal += 1) {
    const node = nodes[ordinal];
    if (node && isNativeContextName(node.name)) {
      isNativeContext[ordinal] = 1;
      nativeContextOrdinals.push(ordinal);
      nativeContextEdge[ordinal] = ordinal;
    }
  }

  return { isNativeContext, nativeContextEdge, nativeContextOrdinals };
}

function collectInternalAnchors(
  edges: ParsedEdge[],
  ordinalById: ReadonlyMap<number, number>,
  anchors: NativeContextAnchors,
  mapEdge: Int32Array,
): void {
  for (const edge of edges) {
    if (edge.type !== 'internal') continue;
    const fromOrdinal = ordinalById.get(edge.fromId);
    const toOrdinal = ordinalById.get(edge.toId);
    if (fromOrdinal === undefined || toOrdinal === undefined) continue;

    if (
      edge.nameOrIndex === 'native_context' &&
      anchors.isNativeContext[toOrdinal] === 1 &&
      anchors.nativeContextEdge[fromOrdinal] === -1
    ) {
      anchors.nativeContextEdge[fromOrdinal] = toOrdinal;
    } else if (edge.nameOrIndex === 'map' && mapEdge[fromOrdinal] === -1) {
      mapEdge[fromOrdinal] = toOrdinal;
    }
  }
}

function applyFixedMapOwners(
  nodes: ParsedNode[],
  anchors: NativeContextAnchors,
  mapEdge: Int32Array,
  attribution: Int32Array,
  fixed: Uint8Array,
): void {
  for (let ordinal = 0; ordinal < nodes.length; ordinal += 1) {
    if (anchors.isNativeContext[ordinal] === 1) {
      attribution[ordinal] = ordinal;
      fixed[ordinal] = 1;
      continue;
    }

    const mapOrdinal = mapEdge[ordinal] ?? -1;
    if (mapOrdinal < 0) continue;
    const metaMapOrdinal = mapEdge[mapOrdinal] ?? -1;
    if (metaMapOrdinal < 0) continue;
    const owner = anchors.nativeContextEdge[metaMapOrdinal] ?? -1;
    if (owner >= 0) {
      attribution[ordinal] = owner;
      fixed[ordinal] = 1;
    }
  }
}

function propagateAttribution(
  adjacency: Adjacency,
  attribution: Int32Array,
  fixed: Uint8Array,
): void {
  const queue: number[] = [];
  for (let ordinal = 0; ordinal < fixed.length; ordinal += 1) {
    if (fixed[ordinal] === 1) queue.push(ordinal);
  }

  for (let queueIndex = 0; queueIndex < queue.length; queueIndex += 1) {
    const ordinal = queue[queueIndex];
    if (ordinal === undefined) continue;
    const current = attribution[ordinal] ?? NO_NATIVE_CONTEXT;
    if (current === NO_NATIVE_CONTEXT) continue;

    for (
      let edgeIndex = adjacency.head[ordinal] ?? -1;
      edgeIndex >= 0;
      edgeIndex = adjacency.next[edgeIndex] ?? -1
    ) {
      const childOrdinal = adjacency.target[edgeIndex] ?? -1;
      if (childOrdinal < 0 || childOrdinal === ordinal || fixed[childOrdinal] === 1) continue;
      const merged = mergeOwner(attribution[childOrdinal] ?? NO_NATIVE_CONTEXT, current);
      if (merged === attribution[childOrdinal]) continue;
      attribution[childOrdinal] = merged;
      queue.push(childOrdinal);
    }
  }
}

export function buildNativeContextAttribution(
  nodes: ParsedNode[],
  edges: ParsedEdge[],
): NativeContextAttribution {
  const ordinalById = buildOrdinalById(nodes);
  const anchors = collectNativeContextAnchors(nodes);
  const mapEdge = new Int32Array(nodes.length).fill(-1);
  collectInternalAnchors(edges, ordinalById, anchors, mapEdge);

  const attribution = new Int32Array(nodes.length).fill(NO_NATIVE_CONTEXT);
  const fixed = new Uint8Array(nodes.length);
  applyFixedMapOwners(nodes, anchors, mapEdge, attribution, fixed);

  const adjacency = buildAdjacency(nodes, edges, ordinalById);
  propagateAttribution(adjacency, attribution, fixed);

  return { attribution, ordinalById, nativeContextOrdinals: anchors.nativeContextOrdinals };
}

export interface NativeContextSize {
  nodeId: number;
  /** Zero-based node ordinal in the snapshot's node table. */
  nodeIndex: number;
  nodeName: string;
  /** Sum of self sizes of nodes attributed to this context. */
  attributedSize: number;
  /** Retained size of the NativeContext node itself (0 when not computed). */
  retainedSize: number;
  selfSize: number;
}

export interface NativeContextSizes {
  nativeContexts: NativeContextSize[];
  sharedSize: number;
  noAttributionSize: number;
}

/**
 * Aggregate self sizes by native-context owner, matching DevTools'
 * `calculateNativeContextSizes`. `nativeContexts` follows the snapshot's node
 * order; `sharedSize` and `noAttributionSize` cover all remaining nodes.
 */
export function calculateNativeContextSizes(
  nodes: ParsedNode[],
  attribution: NativeContextAttribution,
  retainedSizes?: ReadonlyMap<number, number>,
): NativeContextSizes {
  const byOrdinal = new Map<number, NativeContextSize>();
  const nativeContexts: NativeContextSize[] = [];

  for (const ordinal of attribution.nativeContextOrdinals) {
    const node = nodes[ordinal];
    if (!node) continue;
    const info: NativeContextSize = {
      nodeId: node.id,
      nodeIndex: ordinal,
      nodeName: node.name,
      attributedSize: 0,
      retainedSize: retainedSizes?.get(node.id) ?? 0,
      selfSize: node.selfSize,
    };
    byOrdinal.set(ordinal, info);
    nativeContexts.push(info);
  }

  let sharedSize = 0;
  let noAttributionSize = 0;
  for (let ordinal = 0; ordinal < nodes.length; ordinal += 1) {
    const selfSize = nodes[ordinal]?.selfSize ?? 0;
    const owner = attribution.attribution[ordinal] ?? NO_NATIVE_CONTEXT;
    if (owner === SHARED_NATIVE_CONTEXT) {
      sharedSize += selfSize;
    } else if (owner === NO_NATIVE_CONTEXT) {
      noAttributionSize += selfSize;
    } else {
      const info = byOrdinal.get(owner);
      if (info) info.attributedSize += selfSize;
    }
  }

  return { nativeContexts, sharedSize, noAttributionSize };
}
