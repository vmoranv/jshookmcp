/**
 * `v8_heap_native_context_sizes`: aggregate heap self sizes by NativeContext,
 * matching DevTools' `calculateNativeContextSizes` output.
 *
 * Attribution is the same graph pass used by the named filters, so sizes and
 * filter membership cannot disagree.
 */

import { ToolError } from '@errors/ToolError';
import {
  buildNativeContextAttribution,
  calculateNativeContextSizes,
} from '@modules/v8-inspector/NativeContextAttribution';
import { argBool } from '@server/domains/shared/parse-args';
import type { ToolArgs } from '@server/types';
import { resolveHeapSnapshotId } from './heap-args';
import { getSnapshot } from './heap-snapshot';

export async function handleHeapNativeContextSizes(
  args: ToolArgs,
): Promise<Record<string, unknown>> {
  const snapshotId = await resolveHeapSnapshotId(args);
  const snapshot = getSnapshot(snapshotId);
  if (!snapshot) {
    throw new ToolError('NOT_FOUND', `Snapshot ${snapshotId} not found`, {
      details: { snapshotId },
    });
  }

  const { HeapSnapshotParser } = await import('@modules/v8-inspector/HeapSnapshotParser');
  const parser = new HeapSnapshotParser();
  parser.feedChunk(snapshot.chunks);
  const nodes = parser.parseNodes();
  const edges = parser.parseEdges();
  const attribution = buildNativeContextAttribution(nodes, edges);
  const includeRetainedSize = argBool(args, 'includeRetainedSize', true);
  const retainedSizes = includeRetainedSize ? parser.computeRetainedSizes() : undefined;
  const sizes = calculateNativeContextSizes(nodes, attribution, retainedSizes);

  return {
    snapshotId,
    includeRetainedSize,
    ...sizes,
    ...(sizes.nativeContexts.length === 0
      ? { limitations: ['No NativeContext nodes were found in this snapshot.'] }
      : {}),
  };
}
