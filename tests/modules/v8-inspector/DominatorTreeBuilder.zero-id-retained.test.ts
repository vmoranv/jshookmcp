import { describe, expect, it } from 'vitest';
import { DominatorTreeBuilder } from '@modules/v8-inspector/DominatorTreeBuilder';
import type { ParsedEdge, ParsedNode } from '@modules/v8-inspector/HeapSnapshotParser';

describe('DominatorTreeBuilder nodeId === 0 sentinel fix & retainedSize caching', () => {
  it('computes accurate dominators and retainer chains when a valid node has id 0', () => {
    const nodes: ParsedNode[] = [
      { id: 0, name: 'SyntheticRootZero', selfSize: 10, type: 'synthetic' },
      { id: 1, name: 'BranchA', selfSize: 100, type: 'object' },
      { id: 2, name: 'BranchB', selfSize: 200, type: 'object' },
      { id: 3, name: 'SharedJoin', selfSize: 500, type: 'object' },
    ];
    const edges: ParsedEdge[] = [
      { fromId: 0, toId: 1, nameOrIndex: 'a', type: 'property' },
      { fromId: 0, toId: 2, nameOrIndex: 'b', type: 'property' },
      { fromId: 1, toId: 3, nameOrIndex: 'target', type: 'property' },
      { fromId: 2, toId: 3, nameOrIndex: 'target', type: 'property' },
    ];

    const builder = new DominatorTreeBuilder();
    const tree = builder.buildDominatorTree(nodes, edges);

    expect(tree.nodeId).toBe(0);
    expect(tree.retainedSize).toBe(810);

    // Node 3 is reachable through both 1 and 2, so its immediate dominator must be root 0.
    const chainFromJoin = builder.getRetainerChain(3);
    expect(chainFromJoin.map((entry) => entry.nodeId)).toEqual([3, 0]);
    expect(chainFromJoin[0]?.retainedSize).toBe(500);
    expect(chainFromJoin[1]?.retainedSize).toBe(810);
  });

  it('reports computed retainedSize instead of selfSize along multi-hop retainer chains', () => {
    const nodes: ParsedNode[] = [
      { id: 0, name: 'RootZero', selfSize: 16, type: 'synthetic' },
      { id: 10, name: 'Holder', selfSize: 64, type: 'object' },
      { id: 20, name: 'PayloadBuffer', selfSize: 4096, type: 'array' },
    ];
    const edges: ParsedEdge[] = [
      { fromId: 0, toId: 10, nameOrIndex: 'holder', type: 'property' },
      { fromId: 10, toId: 20, nameOrIndex: 'buf', type: 'property' },
    ];

    const builder = new DominatorTreeBuilder();
    builder.buildDominatorTree(nodes, edges);

    const chain = builder.getRetainerChain(20);
    expect(chain.map((entry) => entry.nodeId)).toEqual([20, 10, 0]);
    expect(chain[0]?.shallowSize).toBe(4096);
    expect(chain[0]?.retainedSize).toBe(4096);
    expect(chain[1]?.shallowSize).toBe(64);
    expect(chain[1]?.retainedSize).toBe(4160);
    expect(chain[2]?.shallowSize).toBe(16);
    expect(chain[2]?.retainedSize).toBe(4176);
  });
});
