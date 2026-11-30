import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

/** chrome-devtools-mcp-compatible heap-snapshot filter names. */
const HEAP_FILTER_VALUES = [
  'objectsRetainedByDetachedDomNodes',
  'objectsRetainedByConsole',
  'objectsRetainedByEventHandlers',
  'objectsRetainedByContexts',
  'sharedNativeContext',
  'noNativeContext',
  'attributedToSpecificNativeContext',
] as const;

const SNAPSHOT_SOURCE_DESC =
  'Alternative to snapshotId: a .heapsnapshot path loaded into the snapshot cache on first use.';
const MAX_NAME_LENGTH_DESC = 'Truncate names longer than this (default: 100)';
const FILTER_NAME_DESC =
  'DevTools-compatible filter over retained-object categories, including real native-context ' +
  'attribution (shared, unattributed, or a specific NativeContext node).';
const OBJECT_ID_DESC =
  'NativeContext heap node id; required when filterName is attributedToSpecificNativeContext';

export const v8InspectorTools: Tool[] = [
  tool('v8_heap_snapshot_capture', (t) =>
    t
      .desc(
        'Capture a V8 heap snapshot for offline analysis. The snapshot is persisted to ' +
          'artifacts/heap-snapshots/ (data + sidecar meta) so it survives a server restart; ' +
          'set persist=false to keep it in-memory only. Requires an attached or launched ' +
          'browser page: when no CDP target is reachable the call returns success:false with ' +
          'degraded:true and a size-only placeholder instead of fabricating a snapshot.',
      )
      .boolean('persist', 'Persist to artifacts/heap-snapshots/ (default: true)', {
        default: true,
      })
      .query(),
  ),
  tool('v8_heap_snapshot_analyze', (t) =>
    t
      .desc(
        'Analyze a heap snapshot: class histogram (object count/sizes by constructor), ' +
          'statistics (total objects, detached DOM nodes), optional dominator tree, and leak ' +
          'detection. Accepts a cached snapshotId or a .heapsnapshot filePath; snapshotId wins ' +
          'when both are supplied. filterName applies the DevTools named filters to the histogram.',
      )
      .string('snapshotId', 'Snapshot ID from v8_heap_snapshot_capture, import, or filePath')
      .string('filePath', SNAPSHOT_SOURCE_DESC)
      .number('topN', 'Number of top classes to return in histogram (default: 50)')
      .boolean('includeDominatorTree', 'Include dominator tree in analysis (default: false)')
      .number('depth', 'Dominator tree depth limit (default: 3)')
      .boolean('includeLeakDetection', 'Include memory leak detection (default: false)')
      .number('minLeakSize', 'Minimum leak size in bytes (default: 1MB)')
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, { default: 100, minimum: 1 })
      .enum('filterName', HEAP_FILTER_VALUES, FILTER_NAME_DESC)
      .number('objectId', OBJECT_ID_DESC)
      .query(),
  ),
  tool('v8_heap_diff', (t) =>
    t
      .desc(
        'Compare two heap snapshots to find allocation changes. Each side accepts a cached ' +
          'snapshot id or a .heapsnapshot filePath (the id wins when both are supplied).',
      )
      .string('beforeSnapshotId', 'Baseline snapshot ID')
      .string('beforeFilePath', 'Baseline .heapsnapshot path (alternative to beforeSnapshotId)')
      .string('afterSnapshotId', 'Updated snapshot ID')
      .string('afterFilePath', 'Updated .heapsnapshot path (alternative to afterSnapshotId)')
      .number('topN', 'Number of top added/removed nodes to return (default: 50)')
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, { default: 100, minimum: 1 })
      .query(),
  ),
  tool('v8_object_inspect', (t) =>
    t
      .desc('Inspect a live JS object by objectId with property enumeration.')
      .string('address', 'Runtime objectId or compatible heap object id')
      .required('address')
      .query(),
  ),
  tool('v8_heap_object_id', (t) =>
    t
      .desc(
        'Map a live JavaScript object to the native V8 heap-snapshot object id via ' +
          'HeapProfiler.getHeapObjectId. Pass an expression to evaluate it in the page and map ' +
          'the result in the same CDP session (recommended; Runtime objectIds are session-scoped), ' +
          'or pass an objectId produced by that same session. Set inspect=true to resolve the ' +
          'heap object and return its properties in one call.',
      )
      .string('objectId', 'Runtime objectId from the same CDP session')
      .string(
        'expression',
        'JavaScript expression evaluated in the page; its result is mapped in the same session',
      )
      .boolean('inspect', 'Resolve the heap object and return its properties', { default: false })
      .query(),
  ),
  tool('v8_heap_add_inspected_object', (t) =>
    t
      .desc(
        'Register a live object for console inspection via HeapProfiler.addInspectedHeapObject. ' +
          'Pass an expression to evaluate the object in the page (recommended), or a ' +
          'heapObjectId from v8_heap_object_id. The tool verifies the result by evaluating ' +
          '"$0" with the command-line API in the same session and returns added=true only ' +
          'after CDP acknowledges the registration. `$0` is scoped to that CDP session; ' +
          'pass globalName to also bind the object to globalThis[name], which is verified ' +
          'from a fresh CDP session and survives later tool calls until the page reloads.',
      )
      .string('heapObjectId', 'Heap-snapshot object id from v8_heap_object_id')
      .string(
        'expression',
        'JavaScript expression evaluated in the page; its result is registered and verified',
      )
      .string(
        'globalName',
        'Optional identifier (A-Za-z_$ then A-Za-z0-9_$) to bind the object as globalThis[name]; verified across CDP sessions',
      )
      .openWorld()
      .query(),
  ),
  tool('v8_heap_collect_garbage', (t) =>
    t
      .desc(
        'Run V8 native garbage collection (HeapProfiler.collectGarbage). Use before a baseline ' +
          'heap snapshot or after a stress run so floating garbage does not distort retained sizes.',
      )
      .query(),
  ),
  tool('v8_heap_stats', (t) => t.desc('Report V8 heap statistics: used, total, external.').query()),
  tool('v8_bytecode_extract', (t) =>
    t
      .desc('Extract V8 bytecode for a script by scriptId, with source fallback.')
      .string('scriptId', 'CDP scriptId')
      .number('functionOffset', 'Optional function byte offset')
      .boolean('includeSourceFallback', 'Include source-derived fallback output')
      .required('scriptId')
      .query(),
  ),
  tool('v8_version_detect', (t) =>
    t.desc('Detect V8 engine version, flags, and runtime capabilities.').query(),
  ),
  tool('v8_heap_find_leaks', (t) =>
    t
      .desc(
        'Find suspected memory leaks in a heap snapshot. Returns leak candidates sorted by confidence, ' +
          'including detached DOM nodes, large arrays, closure leaks, and unexpectedly large retained objects. ' +
          'Accepts a cached snapshotId or a .heapsnapshot filePath; snapshotId wins when both are supplied.',
      )
      .string('snapshotId', 'Snapshot ID to analyze')
      .string('filePath', SNAPSHOT_SOURCE_DESC)
      .number('minRetainedSize', 'Minimum retained size in bytes to consider (default: 1MB)')
      .string(
        'retainedSize',
        'Inclusive retained-size range: "10KB" (minimum), "1MB-2MB", "-1MB", or "1MB-"',
      )
      .number('maxResults', 'Maximum number of leak candidates to return (default: 20)')
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, { default: 100, minimum: 1 })
      .query(),
  ),
  tool('v8_heap_retainers', (t) =>
    t
      .desc(
        'Trace retainer chains from suspect leak objects back to GC roots. ' +
          'For each nodeId, walks the immediate-dominator chain to produce a ' +
          '"what keeps it alive" path: leaf → ... → GC root. Each step includes ' +
          'nodeId, name, className, shallowSize, retainedSize, and distance from the leaf. ' +
          'Use after v8_heap_find_leaks or v8_heap_snapshot_analyze to understand ' +
          'why a specific object is not being collected.',
      )
      .string('snapshotId', 'Snapshot ID taken with v8_heap_snapshot_capture')
      .string('filePath', SNAPSHOT_SOURCE_DESC)
      .array(
        'nodeIds',
        { type: 'number' },
        'One or more nodeIds to trace (from leak candidates or class histogram)',
      )
      .number('maxSteps', 'Maximum steps per chain (default: 50)')
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, { default: 100, minimum: 1 })
      .required('nodeIds')
      .query(),
  ),
  tool('v8_deopt_trace', (t) =>
    t
      .desc(
        'Trace V8 deoptimization events during a capture window. ' +
          'Primary path uses CDP Tracing (v8 category, V8.DeoptimizeFrame ' +
          'events — no natives syntax needed, structured reason/type/line ' +
          'data, timestamps aligned with profiler_cpu). Falls back to ' +
          '%TraceDeoptimizations console parsing when Tracing is unavailable ' +
          '(requires V8 natives syntax).',
      )
      .number('durationMs', 'Trace window duration in ms (default: 5000)', {
        default: 5000,
        minimum: 100,
        maximum: 60000,
      })
      .number('maxEvents', 'Maximum deopt events to capture (default: 50)', { default: 50 })
      .boolean('enable', 'Enable deopt tracing (default: true)', { default: true })
      .query(),
  ),
  tool('v8_turbofan_inspect', (t) =>
    t
      .desc(
        'Inspect JIT/TurboFan compilation state for functions in a script. ' +
          'Reports optimization tier (interpreted/maglev/turbofan) with V8 ' +
          'optimization status codes. Supports actions: inspect (default), ' +
          'optimize (%OptimizeFunctionOnNextCall), deoptimize (%DeoptimizeFunction). ' +
          'Requires V8 natives syntax; falls back to heuristic JIT inspection ' +
          'when natives is unavailable.',
      )
      .string('scriptId', 'CDP scriptId to inspect')
      .string('functionName', 'Optional function name filter (substring match)')
      .string(
        'action',
        'Action: inspect (query status), optimize (force optimize), deoptimize (force deopt)',
      )
      .number('topN', 'Maximum functions to inspect (default: 10)', { default: 10 })
      .required('scriptId')
      .query(),
  ),
  tool('v8_turbofan_graph', (t) =>
    t
      .desc(
        'Collect and visualize V8 TurboFan IR (sea-of-nodes / Turboshaft graph). ' +
          'Two modes: (1) Provide JS source code — spawns an isolated V8 child ' +
          'with --trace-turbo to generate IR JSON, then parses nodes, edges, ' +
          'phases, and opcode histogram. (2) Provide a traceDir path to read ' +
          'already-generated turbo-*.json files (e.g. from a browser launched ' +
          'with --trace-turbo). Returns per-function graph summaries with ' +
          'phase-level node/edge counts, sample nodes, and opcode distribution.',
      )
      .string('source', 'JS source code to compile and trace (source mode)')
      .string('traceDir', 'Path to directory containing turbo-*.json files (directory mode)')
      .string(
        'functionName',
        'Optional function name for --trace-turbo-filter (default: anonymous)',
      )
      .string('phaseFilter', 'Optional: only include phases whose name contains this substring')
      .number('maxNodesPerPhase', 'Max sample nodes per phase in output (default: 20)', {
        default: 20,
      })
      .boolean('includePhases', 'Include per-phase breakdown with sample nodes (default: false)', {
        default: false,
      })
      .number('timeoutMs', 'Timeout for isolated V8 process in ms (default: 30000)', {
        default: 30000,
      })
      .boolean('keepTraceDir', 'Keep temp trace directory after parsing (default: false)', {
        default: false,
      })
      .query(),
  ),
  tool('v8_function_retained', (t) =>
    t
      .desc(
        'Find all heap objects retained by functions matching a name pattern. ' +
          'Walks the dominator tree to find objects whose constructor/class name ' +
          'matches the given pattern, then returns each with its retainer chain. ' +
          'Useful for understanding which objects a specific function/class is holding alive. ' +
          'Accepts a cached snapshotId or a .heapsnapshot filePath.',
      )
      .string('snapshotId', 'Snapshot ID taken with v8_heap_snapshot_capture')
      .string('filePath', SNAPSHOT_SOURCE_DESC)
      .string('pattern', 'Substring to match against heap object names (case-insensitive)')
      .number('maxResults', 'Maximum results to return (default: 50)', { default: 50 })
      .number('minRetainedSize', 'Minimum retained size filter in bytes (default: 0)', {
        default: 0,
      })
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, { default: 100, minimum: 1 })
      .required('pattern')
      .query(),
  ),
  tool('v8_object_compare', (t) =>
    t
      .desc(
        'Compare heap objects by shallow/retained size, class name, and property count. ' +
          'Same-snapshot mode (objectIds only) does all-pairs comparison (n-choose-2). ' +
          'Cross-snapshot mode (anotherSnapshotId + anotherObjectIds) does pairwise A[i]↔B[i] comparison. ' +
          'Use to track object growth over time, find memory regression candidates, ' +
          'or compare leaked vs healthy objects of the same class. Both sides accept a ' +
          '.heapsnapshot filePath instead of an id.',
      )
      .string('snapshotId', 'Primary snapshot ID')
      .string('filePath', 'Primary .heapsnapshot path (alternative to snapshotId)')
      .array('objectIds', { type: 'number' }, 'One or more nodeIds to compare (max 50)')
      .string(
        'anotherSnapshotId',
        'Optional: second snapshot ID for cross-snapshot comparison (requires anotherObjectIds)',
      )
      .string(
        'anotherFilePath',
        'Optional: second .heapsnapshot path (alternative to anotherSnapshotId)',
      )
      .array(
        'anotherObjectIds',
        { type: 'number' },
        'Optional: matching nodeIds from the second snapshot (must match objectIds length)',
      )
      .number('minDeltaBytes', 'Minimum delta in bytes to flag as interesting (default: 1024)', {
        default: 1024,
      })
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, { default: 100, minimum: 1 })
      .required('objectIds')
      .query(),
  ),
  tool('v8_wasm_inspect', (t) =>
    t
      .desc(
        'Inspect WebAssembly modules and garbage-collected WASM objects in the page. ' +
          'Discovers .wasm script resources via performance.getEntriesByType, detects WASM GC ' +
          '(struct/array/ref-types) availability, and enumerates feature flags ' +
          '(gc/threads/simd). Supports optional scriptId filter to inspect a specific ' +
          'WASM module. Requires browser/page CDP context. ' +
          'Note: structural type enumeration (includeStructs) requires Chrome ≥ M119 ' +
          'with --enable-features=WebAssemblyGC; absent that, returns gcAvailable flag ' +
          'and script-level summary only.',
      )
      .string(
        'scriptId',
        'Optional: CDP scriptId of a specific WASM module to inspect. Omit for discovery mode.',
      )
      .boolean('includeStructs', 'Include struct type enumeration (default: true)', {
        default: true,
      })
      .query(),
  ),
  tool('v8_heap_sampling', (t) =>
    t
      .desc(
        'Collect a V8 allocation sampling profile via CDP HeapProfiler. ' +
          'Starts sampling for a capture window (default 5s), then returns the aggregated ' +
          'allocation call tree: per-function self/total bytes + sample count, sorted by ' +
          'total bytes allocated. Useful for finding hot allocation sites without a full ' +
          'heap snapshot. Requires browser/page CDP context.',
      )
      .number('durationMs', 'Sampling capture window in ms (default: 5000, max: 60000)', {
        default: 5000,
      })
      .number('topN', 'Number of top allocation sites to return (default: 50)', { default: 50 })
      .number('samplingInterval', 'Allocation sampling interval in bytes (default: 32768)', {
        default: 32768,
        minimum: 256,
        maximum: 1048576,
      })
      .query(),
  ),
  tool('v8_allocation_track', (t) =>
    t
      .desc(
        'Track live V8 allocations via CDP HeapProfiler object tracking. ' +
          'Enables the HeapProfiler, calls startTrackingHeapObjects({ trackAllocations: true }) ' +
          'to collect lastSeenObjectId events for a capture window (default 3s), then ' +
          'stopTrackingHeapObjects (with an explicit takeHeapSnapshot fallback) to return ' +
          'currently-live objects seen during the window with their allocation stack ' +
          '(top frame + size). Useful for finding objects that survive GC during a specific ' +
          'interaction. Requires browser/page CDP context and V8 natives for full stack resolution.',
      )
      .number('durationMs', 'Tracking capture window in ms (default: 3000, max: 30000)', {
        default: 3000,
      })
      .number('topN', 'Number of top live objects to return (default: 50)', { default: 50 })
      .query(),
  ),
  tool('v8_weakrefs_inspect', (t) =>
    t
      .desc(
        'Enumerate WeakRef and FinalizationRegistry instances in the page via Runtime.evaluate. ' +
          'Inspects registered finalization callbacks and live WeakRef targets, reporting ' +
          'how many WeakRefs are dereferenced vs cleared and which FinalizationRegistry ' +
          'callbacks have pending entries. Useful for diagnosing cleanup logic in long-lived ' +
          'pages. Requires browser/page CDP context.',
      )
      .number('scanDepth', 'Prototype chain scan depth for WeakRef discovery (default: 5)', {
        default: 5,
      })
      .query(),
  ),
  tool('v8_heap_snapshot_list', (t) =>
    t
      .desc(
        'List V8 heap snapshots — both in-memory (current session) and persisted to ' +
          'artifacts/heap-snapshots/ (survive a server restart). Reports id, capture time, ' +
          'size, source (in-memory/persisted), simulated flag, and expiry status, plus ' +
          'aggregate stats. Snapshot payloads are NOT returned (only metadata).',
      )
      .boolean('includeExpired', 'Include ttl-expired persisted snapshots (default: false)')
      .number(
        'ttlMinutes',
        'Mark persisted snapshots older than N minutes as expired (default: 0 = no ttl flagging)',
      )
      .query(),
  ),
  tool('v8_heap_snapshot_delete', (t) =>
    t
      .desc(
        'Delete persisted V8 heap snapshot artifact files (.heapsnapshot data + .meta.json ' +
          'sidecar) and drop the matching in-memory cache entry. Use deleteAll=true to remove ' +
          'every persisted snapshot. Does not affect the live V8 heap.',
      )
      .string('snapshotId', 'Snapshot ID to delete')
      .boolean('deleteAll', 'Delete ALL persisted snapshots (snapshotId is ignored when true)')
      .destructive(),
  ),
  tool('v8_heap_snapshot_export', (t) =>
    t
      .desc(
        'Export a heap snapshot as a complete .heapsnapshot JSON file under ' +
          'artifacts/heap-snapshots/, loadable by the Chrome DevTools Memory panel. The file ' +
          'path is returned; the snapshot content is written to disk, not injected into the ' +
          'response (it can be very large).',
      )
      .string('snapshotId', 'Snapshot ID to export (must be in-memory or persisted)')
      .required('snapshotId')
      .query(),
  ),
  tool('v8_heap_snapshot_import', (t) =>
    t
      .desc(
        'Import an external .heapsnapshot file into the in-memory snapshot cache so every ' +
          'heap query tool (analyze/edges/duplicates/retainers/…) accepts the returned ' +
          'snapshotId without a CDP session. Accepts the standard single-JSON-document format ' +
          'written by Chrome DevTools / Node.js and the NDJSON line format. The file is read in ' +
          'place — it is NOT copied into artifacts/ — and is capped at 512 MB. Use ' +
          'v8_heap_snapshot_release to evict it from memory afterwards.',
      )
      .string(
        'filePath',
        'Absolute path to the .heapsnapshot file, or a path relative to the server process cwd',
      )
      .string(
        'snapshotId',
        'Optional snapshot ID to store the import under (default: heap-import-<timestamp>)',
      )
      .required('filePath')
      .query(),
  ),
  tool('v8_heap_snapshot_release', (t) =>
    t
      .desc(
        'Release one heap snapshot from the in-memory cache (the parity equivalent of ' +
          'DevTools close_heapsnapshot). Any persisted artifact is left on disk, so list/export ' +
          'still resolve it; heap query tools fail with NOT_FOUND until it is re-captured or ' +
          're-imported. Returns released:false for an id that is not cached.',
      )
      .string('snapshotId', 'Snapshot ID to evict from the in-memory cache')
      .required('snapshotId'),
  ),
  tool('v8_heap_snapshot_edges', (t) =>
    t
      .desc(
        'List the edges of one node in a captured heap snapshot: outgoing references ' +
          '(direction=out, default) or the incoming references that keep it alive ' +
          '(direction=in). Outgoing rows carry the edge label as toName and the target ' +
          "node's class as toClassName; incoming rows carry fromNodeId/fromName/" +
          'fromClassName. Optional sortBy/excludePrimitives/minRetainedSize/retainedSize/' +
          'selfSize refine large edge sets; pageIdx/pageSize (or limit) paginate them. ' +
          'Reads a cached snapshot or a .heapsnapshot filePath.',
      )
      .string('snapshotId', 'Snapshot ID from v8_heap_snapshot_capture')
      .string('filePath', SNAPSHOT_SOURCE_DESC)
      .number('nodeId', 'Node ID from a class histogram, leak candidate, or retainer chain')
      .enum(
        'direction',
        ['out', 'in'],
        'Edge direction: out (references held by the node, default) or in (references to the node)',
        { default: 'out' },
      )
      .number('limit', 'Maximum edges to return (default 100, max 1000)', {
        default: 100,
        minimum: 1,
        maximum: 1000,
      })
      .number('pageIdx', 'Zero-based page index, where a page holds `limit` rows (default: 0)', {
        default: 0,
        minimum: 0,
      })
      .number('pageSize', 'Rows per page; alias of `limit` (default 100, max 1000)', {
        minimum: 1,
        maximum: 1000,
      })
      .enum(
        'sortBy',
        ['retainedSize', 'selfSize', 'name'],
        'Sort by neighbor retainedSize or selfSize (descending) or neighbor name (ascending); ' +
          'when set, rows also carry selfSize and retainedSize',
      )
      .boolean(
        'excludePrimitives',
        'Exclude edges whose neighbor is a primitive value node (string/number/bigint/…) (default: false)',
      )
      .number(
        'minRetainedSize',
        'Only keep edges whose neighbor retained size is at least this many bytes (default: 0)',
        { minimum: 0 },
      )
      .string(
        'retainedSize',
        'Inclusive neighbor retained-size range: "10KB", "1MB-2MB", "-1MB", or "1MB-"',
      )
      .string(
        'selfSize',
        'Inclusive neighbor self-size range: "10KB", "1MB-2MB", "-1MB", or "1MB-"',
      )
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, { default: 100, minimum: 1 })
      .required('nodeId')
      .readOnly(),
  ),
  tool('v8_heap_snapshot_node', (t) =>
    t
      .desc(
        'Inspect a single heap-snapshot node: name, className, type, shallow and retained ' +
          'size, incoming/outgoing edge counts, the first 20 outgoing edges, and a ' +
          'detachedDOMTree flag derived from the "(Detached …)" name marker. Reads a cached ' +
          'snapshot or a .heapsnapshot filePath.',
      )
      .string('snapshotId', 'Snapshot ID from v8_heap_snapshot_capture')
      .string('filePath', SNAPSHOT_SOURCE_DESC)
      .number('nodeId', 'Node ID to inspect')
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, { default: 100, minimum: 1 })
      .required('nodeId')
      .readOnly(),
  ),
  tool('v8_heap_duplicate_strings', (t) =>
    t
      .desc(
        'Find duplicated string values in a captured heap snapshot. Groups string nodes ' +
          '(string, concatenated string, sliced string) by value, keeps groups with at ' +
          'least minCount occurrences whose individual size is at least minSize bytes, ' +
          'and ranks them by total shallow size. Values longer than maxNameLength are ' +
          'returned as a truncated prefix plus their real length. Set maxNodeIds>0 to ' +
          'include that many node ids per group; offset/pageIdx pages through the ranked ' +
          'groups. Reads a cached snapshot or a .heapsnapshot filePath.',
      )
      .string('snapshotId', 'Snapshot ID from v8_heap_snapshot_capture')
      .string('filePath', SNAPSHOT_SOURCE_DESC)
      .number('minCount', 'Minimum occurrences per value (default 2, min 1)', {
        default: 2,
        minimum: 1,
      })
      .number('minSize', 'Minimum per-occurrence string size in bytes (default 64)', {
        default: 64,
        minimum: 0,
      })
      .number('limit', 'Maximum groups to return (default 50, max 500)', {
        default: 50,
        minimum: 1,
        maximum: 500,
      })
      .number('offset', 'Number of ranked groups to skip (default: 0)', {
        default: 0,
        minimum: 0,
      })
      .number('pageIdx', 'Zero-based page index, where a page holds `limit` groups (default: 0)', {
        default: 0,
        minimum: 0,
      })
      .number('pageSize', 'Groups per page; alias of `limit` (default 50, max 500)', {
        minimum: 1,
        maximum: 500,
      })
      .number(
        'maxNodeIds',
        'Maximum node ids to include per group (default 0 = omit node ids; max 1000)',
        { default: 0, minimum: 0, maximum: 1000 },
      )
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, { default: 100, minimum: 1 })
      .readOnly(),
  ),
  tool('v8_heap_class_nodes', (t) =>
    t
      .desc(
        'List the nodes of one constructor/class in a captured heap snapshot, ranked by ' +
          'retained size (descending). Each row carries id, name, type, shallow size, ' +
          'retained size, and outgoing edge count. Optional sortBy/retainedSize/selfSize/' +
          'filterName refine the set and pageIdx/pageSize paginate it. Match is exact; use ' +
          'v8_heap_query_objects for pattern matching. Reads a cached snapshot or a ' +
          '.heapsnapshot filePath.',
      )
      .string('snapshotId', 'Snapshot ID from v8_heap_snapshot_capture')
      .string('filePath', SNAPSHOT_SOURCE_DESC)
      .string(
        'className',
        'Exact class/constructor name, e.g. "Array" or "Detached HTMLDivElement"',
      )
      .number('minRetainedSize', 'Minimum retained size in bytes (default: 0)', {
        default: 0,
        minimum: 0,
      })
      .string(
        'retainedSize',
        'Inclusive retained-size range: "10KB" (minimum), "1MB-2MB", "-1MB", or "1MB-"',
      )
      .string('selfSize', 'Inclusive self-size range: "10KB", "1MB-2MB", "-1MB", or "1MB-"')
      .enum(
        'sortBy',
        ['retainedSize', 'selfSize', 'name', 'id'],
        'Sort field (default: retainedSize descending)',
        { default: 'retainedSize' },
      )
      .enum('filterName', HEAP_FILTER_VALUES, FILTER_NAME_DESC)
      .number('objectId', OBJECT_ID_DESC)
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, { default: 100, minimum: 1 })
      .number('limit', 'Maximum nodes to return (default 100, max 1000)', {
        default: 100,
        minimum: 1,
        maximum: 1000,
      })
      .number('offset', 'Number of matching nodes to skip (default: 0)', {
        default: 0,
        minimum: 0,
      })
      .number('pageIdx', 'Zero-based page index, where a page holds `limit` rows (default: 0)', {
        default: 0,
        minimum: 0,
      })
      .number('pageSize', 'Rows per page; alias of `limit` (default 100, max 1000)', {
        minimum: 1,
        maximum: 1000,
      })
      .required('className')
      .readOnly(),
  ),
  tool('v8_heap_dominators', (t) =>
    t
      .desc(
        'Walk the immediate-dominator chain for one heap node: each step names the node ' +
          'that immediately dominates the one below it, with shallow/retained size and ' +
          'chainDepth (0 for the queried node). The chain ends at the dominator-tree root ' +
          'and reveals which single owner retains the queried object. Reads a cached snapshot ' +
          'or a .heapsnapshot filePath.',
      )
      .string('snapshotId', 'Snapshot ID from v8_heap_snapshot_capture')
      .string('filePath', SNAPSHOT_SOURCE_DESC)
      .number('nodeId', 'Node ID to trace')
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, { default: 100, minimum: 1 })
      .required('nodeId')
      .readOnly(),
  ),
  tool('v8_heap_retaining_paths', (t) =>
    t
      .desc(
        'Find the shortest reference paths from one heap node back to GC roots using ' +
          'reverse-edge BFS. Paths start at the queried node (empty edgeName) and end at ' +
          'a root; each later entry carries the edge label on the retainer that points at ' +
          'the previous entry. Bounded by maxDepth hops and maxPaths results. Reads a cached ' +
          'snapshot or a .heapsnapshot filePath.',
      )
      .string('snapshotId', 'Snapshot ID from v8_heap_snapshot_capture')
      .string('filePath', SNAPSHOT_SOURCE_DESC)
      .number('nodeId', 'Node ID to trace back to a root')
      .number('maxDepth', 'Maximum reference hops per path (default 10)', {
        default: 10,
        minimum: 1,
      })
      .number('maxPaths', 'Maximum paths to return (default 10)', {
        default: 10,
        minimum: 1,
      })
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, { default: 100, minimum: 1 })
      .required('nodeId')
      .readOnly(),
  ),
  tool('v8_heap_query_objects', (t) =>
    t
      .desc(
        'Search heap-snapshot nodes with combined predicates: className (case-insensitive ' +
          'regular expression), nameIncludes (case-insensitive substring), type, ' +
          'minRetainedSize, retainedSize/selfSize ranges, propertyName (substring matched ' +
          'against outgoing edge labels), isDetached, and the DevTools filterName categories. ' +
          'Results are paginated (limit/offset or pageIdx/pageSize) and sorted by retainedSize ' +
          '(default), selfSize, name, or id. Reads a cached snapshot or a .heapsnapshot filePath.',
      )
      .string('snapshotId', 'Snapshot ID from v8_heap_snapshot_capture')
      .string('filePath', SNAPSHOT_SOURCE_DESC)
      .string('className', 'Case-insensitive regex matched against the node class/name')
      .string('nameIncludes', 'Case-insensitive substring matched against the node name')
      .string('type', 'Exact heap node type, e.g. "object", "closure", or "string"')
      .string(
        'propertyName',
        'Case-insensitive substring matched against outgoing edge labels (property names)',
      )
      .boolean('isDetached', 'true = only detached nodes, false = exclude detached nodes')
      .number('minRetainedSize', 'Minimum retained size in bytes (default: 0)', {
        default: 0,
        minimum: 0,
      })
      .string(
        'retainedSize',
        'Inclusive retained-size range: "10KB" (minimum), "1MB-2MB", "-1MB", or "1MB-"',
      )
      .string('selfSize', 'Inclusive self-size range: "10KB", "1MB-2MB", "-1MB", or "1MB-"')
      .enum(
        'sortBy',
        ['retainedSize', 'selfSize', 'name', 'id'],
        'Sort field: retainedSize or selfSize descending, name/id ascending (default: retainedSize)',
        { default: 'retainedSize' },
      )
      .enum('filterName', HEAP_FILTER_VALUES, FILTER_NAME_DESC)
      .number('objectId', OBJECT_ID_DESC)
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, { default: 100, minimum: 1 })
      .number('limit', 'Maximum nodes to return (default 50, max 1000)', {
        default: 50,
        minimum: 1,
        maximum: 1000,
      })
      .number('offset', 'Number of matching nodes to skip (default: 0)', {
        default: 0,
        minimum: 0,
      })
      .number('pageIdx', 'Zero-based page index, where a page holds `limit` rows (default: 0)', {
        default: 0,
        minimum: 0,
      })
      .number('pageSize', 'Rows per page; alias of `limit` (default 50, max 1000)', {
        minimum: 1,
        maximum: 1000,
      })
      .readOnly(),
  ),
  tool('v8_heap_native_context_sizes', (t) =>
    t
      .desc(
        'Aggregate heap self sizes by V8 NativeContext, matching the DevTools Memory ' +
          'panel native-context breakdown. Returns one row per NativeContext with ' +
          'nodeId/nodeIndex/nodeName, attributedSize (sum of self sizes owned by that ' +
          'context), retainedSize (dominator-tree retained size of the NativeContext node), ' +
          'and selfSize, plus sharedSize (owned by multiple contexts) and noAttributionSize. ' +
          'Uses the same attribution pass as filterName=attributedToSpecificNativeContext, so ' +
          'aggregates and filter results agree. Reads a cached snapshot or a .heapsnapshot ' +
          'filePath.',
      )
      .string('snapshotId', 'Snapshot ID from v8_heap_snapshot_capture')
      .string('filePath', SNAPSHOT_SOURCE_DESC)
      .boolean(
        'includeRetainedSize',
        'Compute dominator-tree retainedSize for each NativeContext (default: true; set false to skip the extra pass)',
        { default: true },
      )
      .readOnly(),
  ),
  tool('v8_heap_analyze_contexts', (t) =>
    t
      .desc(
        'Find closure contexts whose captured fields are dead — variables no live closure can ' +
          'read anymore — and rank them by the retained size of those values. Reads a ' +
          '`.heapsnapshot` file (max 512 MiB, loaded and cached on first use) or a cached ' +
          'imported/captured snapshot; snapshotId wins when both are supplied. Works on ' +
          "V8's embedded scope metadata: scopes are keyed by ScopeInfo node id, contexts are " +
          'filtered by dead-field score and paginated, and scripts whose contexts lack scope ' +
          'metadata are listed separately. Retained-size scores are a ranking heuristic, not ' +
          'reclaimable bytes; response.limitations reports any phase that could not run ' +
          'exactly on this snapshot.',
      )
      .string('filePath', 'Absolute or cwd-relative .heapsnapshot path to read fresh (max 512 MiB)')
      .string(
        'snapshotId',
        'Cached imported/captured snapshot ID (alternative to filePath; wins when both are supplied)',
      )
      .string(
        'retainedSize',
        'Inclusive range for a context dead-field score: "10KB" (minimum), "1MB-2MB", ' +
          '"-1MB", or "1MB-"',
      )
      .number('scopeInfoNodeId', 'Only return contexts declared by this ScopeInfo node id')
      .number('maxNameLength', MAX_NAME_LENGTH_DESC, {
        default: 100,
        minimum: 1,
      })
      .number('pageIdx', 'Zero-based page index (default: 0)', { default: 0, minimum: 0 })
      .number('pageSize', 'Contexts per page (default: 10, max: 100)', {
        default: 10,
        minimum: 1,
        maximum: 100,
      })
      .readOnly(),
  ),
];
