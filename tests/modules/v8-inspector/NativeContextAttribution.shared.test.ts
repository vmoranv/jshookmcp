import { describe, expect, it } from 'vitest';
import {
  buildNativeContextAttribution,
  SHARED_NATIVE_CONTEXT,
} from '@modules/v8-inspector/NativeContextAttribution';
import type { ParsedEdge, ParsedNode } from '@modules/v8-inspector/HeapSnapshotParser';

function makeNode(id: number, name: string, type = 'object'): ParsedNode {
  return {
    id,
    name,
    type,
    selfSize: 64,
    edgeCount: 0,
    traceNodeId: 0,
    detachedness: 0,
  } as ParsedNode;
}

function makeEdge(fromId: number, toId: number, nameOrIndex = 'ref'): ParsedEdge {
  return {
    type: 'property',
    nameOrIndex,
    fromId,
    toId,
  } as ParsedEdge;
}

describe('NativeContextAttribution shared ownership BFS propagation', () => {
  it('propagates SHARED_NATIVE_CONTEXT (-2) to downstream nodes retained solely via shared hubs', () => {
    const nodes: ParsedNode[] = [
      makeNode(100, 'system / NativeContext'),
      makeNode(200, 'system / NativeContext'),
      makeNode(300, 'SharedCacheHub'),
      makeNode(400, 'DownstreamPayload'),
    ];
    const edges: ParsedEdge[] = [
      makeEdge(100, 300, 'cache'),
      makeEdge(200, 300, 'cache'),
      makeEdge(300, 400, 'payload'),
    ];

    const result = buildNativeContextAttribution(nodes, edges);
    expect(result.attribution.at(2)).toBe(SHARED_NATIVE_CONTEXT);
    expect(result.attribution.at(3)).toBe(SHARED_NATIVE_CONTEXT);
  });
});
