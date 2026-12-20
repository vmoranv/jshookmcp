import { describe, expect, it } from 'vitest';
import { HeapSnapshotParser } from '@modules/v8-inspector/HeapSnapshotParser';

function buildMinimalStandardSnapshot(): string {
  return JSON.stringify({
    snapshot: {
      meta: {
        node_fields: ['type', 'name', 'id', 'self_size', 'edge_count'],
        node_types: [['hidden', 'object'], 'string', 'number', 'number', 'number'],
        edge_fields: ['type', 'name_or_index', 'to_node'],
        edge_types: [['property'], 'string_or_number', 'node'],
      },
      node_count: 2,
      edge_count: 1,
    },
    nodes: [0, 0, 1, 0, 1, 1, 1, 2, 128, 0],
    edges: [0, 2, 5],
    strings: ['(root)', 'AccountStore', 'activeUser'],
  });
}

describe('HeapSnapshotParser UTF-8 BOM handling', () => {
  it('parses a standard V8 heap snapshot prefixed with a UTF-8 BOM', () => {
    const rawWithBom = '\uFEFF' + buildMinimalStandardSnapshot();
    const parser = new HeapSnapshotParser(rawWithBom);

    expect(parser.nodeCount).toBe(2);
    expect(parser.getNodesByClassName('AccountStore')).toHaveLength(1);
  });

  it('parses a chunked standard V8 heap snapshot when the first chunk starts with UTF-8 BOM and whitespace', () => {
    const payload = '\uFEFF  \n' + buildMinimalStandardSnapshot();
    const mid = Math.floor(payload.length / 2);
    const parser = new HeapSnapshotParser();
    parser.feedChunk([payload.slice(0, mid), payload.slice(mid)]);

    expect(parser.nodeCount).toBe(2);
    expect(parser.parseEdges()).toHaveLength(1);
  });
});
