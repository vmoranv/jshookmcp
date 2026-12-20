import { describe, expect, it } from 'vitest';
import { HeapSnapshotParser } from '@modules/v8-inspector/HeapSnapshotParser';
import { HeapContextAnalyzer } from '@modules/v8-inspector/HeapContextAnalyzer';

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
    const snapshot = buildMinimalStandardSnapshot();
    const withBom = new HeapSnapshotParser('\uFEFF' + snapshot);
    const withoutBom = new HeapSnapshotParser(snapshot);

    expect(withBom.nodeCount).toBe(2);
    expect(withBom.getNodesByClassName('AccountStore')).toHaveLength(1);
    expect(withBom.getAllNodes()).toEqual(withoutBom.getAllNodes());
    expect(withBom.parseEdges()).toEqual(withoutBom.parseEdges());
  });

  it('parses a chunked standard V8 heap snapshot when the first chunk starts with UTF-8 BOM and whitespace', () => {
    const payload = '\uFEFF  \n' + buildMinimalStandardSnapshot();
    const mid = Math.floor(payload.length / 2);
    const parser = new HeapSnapshotParser();
    parser.feedChunk([payload.slice(0, mid), payload.slice(mid)]);

    expect(parser.nodeCount).toBe(2);
    expect(parser.parseEdges()).toHaveLength(1);
  });

  it('parses a BOM-prefixed snapshot in HeapContextAnalyzer', () => {
    const analyzer = new HeapContextAnalyzer('\uFEFF' + buildMinimalStandardSnapshot());
    const report = analyzer.analyze();

    expect(report.result.scriptsWithoutScopes).toEqual([]);
    expect(report.result.scopes).toEqual([]);
  });
});
