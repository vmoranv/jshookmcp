export { V8InspectorHandlers } from './impl';
export type { V8InspectorDomainDependencies } from './impl';
export { default } from './impl';
export {
  clearSnapshotCache,
  getSnapshot,
  getSnapshotCache,
  storeSnapshot,
  handleHeapSnapshotCapture,
} from './heap-snapshot';
export { handleBytecodeExtract } from './bytecode-extract';
export {
  handleHeapDuplicateStrings,
  handleHeapSnapshotEdges,
  handleHeapSnapshotNode,
} from './heap-graph';
export {
  handleHeapClassNodes,
  handleHeapDominators,
  handleHeapQueryObjects,
  handleHeapRetainingPaths,
} from './heap-query';
export { handleHeapAnalyzeContexts } from './heap-contexts';
