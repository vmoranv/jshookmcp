/**
 * Shared parsed-snapshot WeakMap cache for V8 heap-snapshot handlers.
 *
 * Centralizing this cache ensures `heap-graph`, `heap-query`, `heap-import`,
 * and `heap-native-context-sizes` share a single parsed `HeapSnapshotParser`
 * instance per snapshot `chunks` array instead of retaining duplicate parsed
 * object graphs in memory.
 *
 * Bounded by construction: WeakMap entries become collectible as soon as the
 * owning `StoredHeapSnapshot` is evicted or released from `snapshotCache`.
 */

import { ToolError } from '@errors/ToolError';
import type {
  HeapSnapshotParser as HeapSnapshotParserType,
  ParsedEdge,
  ParsedNode,
} from '@modules/v8-inspector/HeapSnapshotParser';
import { getSnapshot } from './heap-snapshot';

export interface LoadedHeapSnapshot {
  readonly parser: HeapSnapshotParserType;
  readonly nodes: ParsedNode[];
  readonly edges: ParsedEdge[];
}

const sharedParserCache = new WeakMap<string[], HeapSnapshotParserType>();

/**
 * Look up an already-parsed `HeapSnapshotParser` for a snapshot `chunks` array.
 */
export function getCachedHeapParser(chunks: string[]): HeapSnapshotParserType | undefined {
  return sharedParserCache.get(chunks);
}

/**
 * Seed or update the shared `HeapSnapshotParser` cache for a `chunks` array.
 */
export function cacheHeapParser(chunks: string[], parser: HeapSnapshotParserType): void {
  sharedParserCache.set(chunks, parser);
}

/**
 * Resolve or lazily parse a `HeapSnapshotParser` for the given `chunks` array.
 */
async function getOrCreateHeapParser(chunks: string[]): Promise<HeapSnapshotParserType> {
  let parser = sharedParserCache.get(chunks);
  if (!parser) {
    const { HeapSnapshotParser } = await import('@modules/v8-inspector/HeapSnapshotParser');
    parser = new HeapSnapshotParser();
    parser.feedChunk(chunks);
    sharedParserCache.set(chunks, parser);
  }
  return parser;
}

/**
 * Look up a cached heap snapshot by `snapshotId` and return its shared parser,
 * parsed nodes, and parsed edges.
 */
export async function loadParsedHeapSnapshot(snapshotId: string): Promise<LoadedHeapSnapshot> {
  const snapshot = getSnapshot(snapshotId);
  if (!snapshot) {
    throw new ToolError('NOT_FOUND', `Snapshot ${snapshotId} not found`, {
      details: { snapshotId },
    });
  }

  const parser = await getOrCreateHeapParser(snapshot.chunks);
  return {
    parser,
    nodes: parser.parseNodes(),
    edges: parser.parseEdges(),
  };
}
