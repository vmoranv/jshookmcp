import type { Tool } from '@modelcontextprotocol/server';
import type { MCPServerContext } from '@server/MCPServer.context';
import type { DomainManifest, ToolRegistration } from '@server/registry/contracts';
import type { ToolArgs } from '@server/types';
import type { ObjectPropertyInfo } from '@modules/debugger/DebuggerManager.impl.core.class';
import type { DominatorNode } from '@modules/v8-inspector/DominatorTreeBuilder';
import type {
  HeapAnalysisResult,
  HeapSnapshotParser as HeapSnapshotParserType,
  ParsedNode,
} from '@modules/v8-inspector/HeapSnapshotParser';
import { V8InspectorClient } from '@modules/v8-inspector/V8InspectorClient';
import { bindByDepKey } from '@server/registry/bind-helpers';
import { handleSafe, type ToolResponse } from '@server/domains/shared/ResponseBuilder';
import { argString, argStringRequired } from '@server/domains/shared/parse-args';
import { ToolError } from '@errors/ToolError';
import { v8InspectorTools } from '../definitions';
import {
  readByteSizeRange,
  readMaxNameLength,
  resolveHeapFilter,
  resolveHeapSnapshotId,
  resolveSnapshotRef,
  sizeInRange,
  truncateName,
} from './heap-args';
import { getSnapshotCache, handleHeapSnapshotCapture } from './heap-snapshot';
import {
  attachSessionAsPage,
  type CDPSessionLike,
  type TargetSessionResolver,
} from './cdp-session';
import { handleBytecodeExtract } from './bytecode-extract';
import { getSnapshot } from './heap-snapshot';
import {
  deleteAllPersistedSnapshots,
  deletePersistedSnapshot,
  listPersistedSnapshots,
  loadPersistedSnapshot,
} from './snapshot-persistence';
import { resolveArtifactPath } from '@utils/artifacts';
import { getToolRequestContext } from '@server/runtime/ToolRequestContext';
import { cdpLimit } from '@utils/concurrency';

export interface V8InspectorDomainDependencies {
  ctx: MCPServerContext;
  client: V8InspectorClient;
}

function createDebuggerObjectData(properties: ObjectPropertyInfo[]): Record<string, unknown> {
  return {
    kind: 'runtime-object',
    source: 'debugger-session',
    propertyCount: properties.length,
    properties,
  };
}

function requirePageController(
  ctx: MCPServerContext,
): NonNullable<MCPServerContext['pageController']> {
  const pageController = ctx.pageController;
  if (!pageController) {
    throw new Error('PageController not available');
  }
  return pageController;
}

function createV8InspectorClient(ctx: MCPServerContext): V8InspectorClient {
  return new V8InspectorClient(ctx.pageController ? createPageGetter(ctx) : undefined);
}

function createPageGetter(ctx: MCPServerContext): () => Promise<unknown> {
  const pageController = requirePageController(ctx);
  return async () => await pageController.getPage();
}

/**
 * Build a target-aware session resolver. When the browser domain's collector
 * has an attached CDP target (page/worker/service_worker set via
 * browser_attach_cdp_target), CDP-backed v8 tools resolve against THAT
 * session so heap/allocation/WASM/WeakRef state can be captured inside
 * workers, not only the page. Falls back to the page otherwise.
 */
function createTargetSessionResolver(ctx: MCPServerContext): TargetSessionResolver {
  const collector = ctx.collector;
  const resolver: TargetSessionResolver = {
    getPage: ctx.pageController ? createPageGetter(ctx) : undefined,
  };
  if (collector) {
    resolver.getAttachedTargetSession = () =>
      (collector.getAttachedTargetSession() ?? null) as CDPSessionLike | null;
    resolver.getAttachedTargetInfo = () => {
      const info = collector.getAttachedTargetInfo();
      return info
        ? { type: info.type ?? null, url: info.url ?? null, targetId: info.targetId ?? null }
        : null;
    };
  }
  return resolver;
}

/** Truncate every name in a dominator tree without rebuilding its layout. */
function truncateDominatorTree(tree: DominatorNode, maxLength: number): DominatorNode {
  return {
    ...tree,
    name: truncateName(tree.name, maxLength),
    children: tree.children.map((child) => truncateDominatorTree(child, maxLength)),
  };
}

interface AnalyzeHistogramInput {
  readonly parser: HeapSnapshotParserType;
  readonly nodes: ParsedNode[];
  readonly analysis: HeapAnalysisResult;
  readonly filter: ReturnType<typeof resolveHeapFilter>;
  readonly maxNameLength: number;
  readonly topN: number;
  readonly needsRetained: boolean;
}

function buildAnalyzeHistogram(input: AnalyzeHistogramInput): {
  totalObjects: number;
  classHistogram: HeapAnalysisResult['classHistogram'];
} {
  const { parser, nodes, analysis, filter, maxNameLength, topN } = input;
  const classHistogram = analysis.classHistogram.map((entry) => ({
    ...entry,
    className: truncateName(entry.className, maxNameLength),
  }));
  if (filter.filterName === undefined) {
    return {
      totalObjects: analysis.statistics.totalObjects,
      classHistogram: classHistogram.slice(0, topN),
    };
  }

  // Rebuild the histogram over the filtered node set, mirroring analyzeHeap's
  // class key and retained-size rules.
  let retainedSizes: Map<number, number> | undefined;
  if (input.needsRetained) {
    try {
      retainedSizes = parser.computeRetainedSizes();
    } catch {
      retainedSizes = undefined;
    }
  }
  const histogram = new Map<string, { count: number; shallowSize: number; retainedSize: number }>();
  let matched = 0;
  for (const node of nodes) {
    if (filter.matchedIds === undefined || !filter.matchedIds.has(node.id)) continue;
    matched += 1;
    const key = node.name || `(${node.type})`;
    const entry = histogram.get(key) ?? { count: 0, shallowSize: 0, retainedSize: 0 };
    entry.count += 1;
    entry.shallowSize += node.selfSize;
    entry.retainedSize += retainedSizes?.get(node.id) ?? node.selfSize;
    histogram.set(key, entry);
  }
  return {
    totalObjects: matched,
    classHistogram: [...histogram.entries()]
      .map(([className, entry]) => ({
        className: truncateName(className, maxNameLength),
        ...entry,
      }))
      .toSorted((left, right) => right.retainedSize - left.retainedSize)
      .slice(0, topN),
  };
}

export class V8InspectorHandlers {
  private readonly deps: V8InspectorDomainDependencies;
  private readonly currentSnapshotIds = new Map<string, string>();

  constructor(deps: V8InspectorDomainDependencies) {
    this.deps = deps;
  }

  private getCurrentSessionId(): string {
    const sessionId = getToolRequestContext()?.sessionId;
    return typeof sessionId === 'string' && sessionId.trim().length > 0
      ? sessionId.trim()
      : 'default';
  }

  dropSessionState(sessionId: string): void {
    this.currentSnapshotIds.delete(sessionId.trim() || 'default');
  }

  async handle(toolName: string, args: ToolArgs): Promise<unknown> {
    const dispatchTable: Record<string, (toolArgs: ToolArgs) => Promise<unknown>> = {
      v8_heap_snapshot_capture: (toolArgs) => this.v8_heap_snapshot_capture(toolArgs),
      v8_heap_snapshot_analyze: (toolArgs) => this.v8_heap_snapshot_analyze(toolArgs),
      v8_heap_diff: (toolArgs) => this.v8_heap_diff(toolArgs),
      v8_object_inspect: (toolArgs) => this.v8_object_inspect(toolArgs),
      v8_heap_object_id: (toolArgs) => this.v8_heap_object_id(toolArgs),
      v8_heap_add_inspected_object: (toolArgs) => this.v8_heap_add_inspected_object(toolArgs),
      v8_heap_collect_garbage: (toolArgs) => this.v8_heap_collect_garbage(toolArgs),
      v8_heap_stats: (toolArgs) => this.v8_heap_stats(toolArgs),
      v8_bytecode_extract: (toolArgs) => this.v8_bytecode_extract(toolArgs),
      v8_version_detect: (toolArgs) => this.v8_version_detect(toolArgs),
      v8_heap_find_leaks: (toolArgs) => this.v8_heap_find_leaks(toolArgs),
      v8_heap_retainers: (toolArgs) => this.v8_heap_retainers(toolArgs),
      v8_object_compare: (toolArgs) => this.v8_object_compare(toolArgs),
      v8_wasm_inspect: (toolArgs) => this.v8_wasm_inspect(toolArgs),
      v8_deopt_trace: (toolArgs) => this.v8_deopt_trace(toolArgs),
      v8_turbofan_inspect: (toolArgs) => this.v8_turbofan_inspect(toolArgs),
      v8_function_retained: (toolArgs) => this.v8_function_retained(toolArgs),
      v8_turbofan_graph: (toolArgs) => this.v8_turbofan_graph(toolArgs),
      v8_heap_sampling: (toolArgs) => this.v8_heap_sampling(toolArgs),
      v8_allocation_track: (toolArgs) => this.v8_allocation_track(toolArgs),
      v8_weakrefs_inspect: (toolArgs) => this.v8_weakrefs_inspect(toolArgs),
      v8_heap_snapshot_list: (toolArgs) => this.v8_heap_snapshot_list(toolArgs),
      v8_heap_snapshot_delete: (toolArgs) => this.v8_heap_snapshot_delete(toolArgs),
      v8_heap_snapshot_export: (toolArgs) => this.v8_heap_snapshot_export(toolArgs),
      v8_heap_snapshot_import: (toolArgs) => this.v8_heap_snapshot_import(toolArgs),
      v8_heap_snapshot_release: (toolArgs) => this.v8_heap_snapshot_release(toolArgs),
      v8_heap_snapshot_edges: (toolArgs) => this.v8_heap_snapshot_edges(toolArgs),
      v8_heap_snapshot_node: (toolArgs) => this.v8_heap_snapshot_node(toolArgs),
      v8_heap_duplicate_strings: (toolArgs) => this.v8_heap_duplicate_strings(toolArgs),
      v8_heap_class_nodes: (toolArgs) => this.v8_heap_class_nodes(toolArgs),
      v8_heap_dominators: (toolArgs) => this.v8_heap_dominators(toolArgs),
      v8_heap_retaining_paths: (toolArgs) => this.v8_heap_retaining_paths(toolArgs),
      v8_heap_query_objects: (toolArgs) => this.v8_heap_query_objects(toolArgs),
      v8_heap_analyze_contexts: (toolArgs) => this.v8_heap_analyze_contexts(toolArgs),
      v8_heap_native_context_sizes: (toolArgs) => this.v8_heap_native_context_sizes(toolArgs),
    };

    // Own-property guard: an inherited key ('constructor', 'toString', ...)
    // would resolve to an Object.prototype member instead of a handler.
    const handler = Object.hasOwn(dispatchTable, toolName) ? dispatchTable[toolName] : undefined;
    if (!handler) {
      throw new Error(`Unknown v8-inspector tool: ${toolName}`);
    }
    return handler(args);
  }

  // ── Standard dispatch: heap snapshot capture ──
  async v8_deopt_trace(args: ToolArgs): Promise<unknown> {
    const { handleDeoptTrace } = await import('@server/domains/v8-inspector/handlers/deopt-trace');
    return cdpLimit(() => handleDeoptTrace(args, createTargetSessionResolver(this.deps.ctx)));
  }

  async v8_turbofan_inspect(args: ToolArgs): Promise<unknown> {
    const { handleTurbofanInspect } =
      await import('@server/domains/v8-inspector/handlers/turbofan-inspect');
    return handleTurbofanInspect(args, createTargetSessionResolver(this.deps.ctx));
  }

  async v8_turbofan_graph(args: ToolArgs): Promise<unknown> {
    const { handleTurbofanGraph } =
      await import('@server/domains/v8-inspector/handlers/turbofan-graph');
    return cdpLimit(() => handleTurbofanGraph(args));
  }

  async v8_heap_sampling(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      requirePageController(this.deps.ctx);
      const { handleHeapSampling } =
        await import('@server/domains/v8-inspector/handlers/heap-sampling');
      return cdpLimit(() => handleHeapSampling(args, createTargetSessionResolver(this.deps.ctx)));
    });
  }

  async v8_allocation_track(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      requirePageController(this.deps.ctx);
      const { handleAllocationTrack } =
        await import('@server/domains/v8-inspector/handlers/allocation-track');
      const { getHeapParsePool } =
        await import('@server/domains/v8-inspector/handlers/heap-parse-worker');
      // The tracking heap snapshot can be GB-scale; its JSON.parse + allocation
      // build/sort run in the worker pool, not on the event loop (b1-02).
      return cdpLimit(() =>
        handleAllocationTrack(args, createTargetSessionResolver(this.deps.ctx), getHeapParsePool()),
      );
    });
  }

  async v8_weakrefs_inspect(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      requirePageController(this.deps.ctx);
      const { handleWeakRefsInspect } =
        await import('@server/domains/v8-inspector/handlers/weakrefs-inspect');
      return handleWeakRefsInspect(args, createTargetSessionResolver(this.deps.ctx));
    });
  }

  async v8_function_retained(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const snapshotId = await resolveHeapSnapshotId(args);
      const pattern = argStringRequired(args, 'pattern');
      const maxResults = typeof args.maxResults === 'number' ? args.maxResults : 50;
      // Schema (definitions.ts) advertises a minRetainedSize filter (default 0);
      // previously the handler ignored it, so the tool filtered nothing even
      // when the caller asked for "only objects ≥ N bytes". Pass it through to
      // getRetainedByFunctionName, which already accepts it as its 4th param.
      const minRetainedSize =
        typeof args.minRetainedSize === 'number' && args.minRetainedSize >= 0
          ? args.minRetainedSize
          : 0;
      const maxNameLength = readMaxNameLength(args);
      const snapshot = getSnapshot(snapshotId);
      if (!snapshot) {
        throw new Error(`Snapshot ${snapshotId} not found`);
      }
      const { HeapSnapshotParser } = await import('@modules/v8-inspector/HeapSnapshotParser');
      const { DominatorTreeBuilder } = await import('@modules/v8-inspector/DominatorTreeBuilder');
      const parser = new HeapSnapshotParser();
      parser.feedChunk(snapshot.chunks);
      const builder = new DominatorTreeBuilder();
      const tree = builder.buildDominatorTree(parser.parseNodes(), parser.parseEdges());
      const objects = builder.getRetainedByFunctionName(pattern, tree, maxResults, minRetainedSize);
      for (const object of objects) {
        object.name = truncateName(object.name, maxNameLength);
        for (const step of object.retainerChain) {
          step.name = truncateName(step.name, maxNameLength);
          step.className = truncateName(step.className, maxNameLength);
        }
      }
      return {
        snapshotId,
        pattern,
        objects,
        objectCount: objects.length,
      };
    });
  }

  // ── Heap snapshot handlers ──

  async v8_heap_snapshot_capture(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      requirePageController(this.deps.ctx);
      const getPage = createPageGetter(this.deps.ctx);

      const persist = typeof args.persist === 'boolean' ? args.persist : true;

      const result = await cdpLimit(() =>
        handleHeapSnapshotCapture(args, {
          getPage,
          getSnapshot: () => this.currentSnapshotIds.get(this.getCurrentSessionId()) ?? null,
          setSnapshot: (id: string | null) => {
            const sessionId = this.getCurrentSessionId();
            if (id) this.currentSnapshotIds.set(sessionId, id);
            else this.currentSnapshotIds.delete(sessionId);
          },
          client: this.deps.client,
          persist,
          resolver: createTargetSessionResolver(this.deps.ctx),
          getTargetUrl: persist
            ? async () => {
                try {
                  const page = await getPage();
                  return (page as { url?: () => string })?.url?.() ?? null;
                } catch {
                  return null;
                }
              }
            : undefined,
        }),
      );

      // Only a real CDP capture emits the event: a degraded fallback reports
      // success:false (see CaptureReturn), so downstream consumers never see a
      // `v8:heap_captured` notification for a snapshot that was never taken.
      if (result.success && result.snapshotId) {
        void this.deps.ctx.eventBus.emit('v8:heap_captured', {
          snapshotId: result.snapshotId,
          sizeBytes: result.sizeBytes,
          timestamp: result.capturedAt,
        });
      }

      return result;
    });
  }

  async v8_heap_snapshot_list(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const includeExpired = typeof args.includeExpired === 'boolean' ? args.includeExpired : false;
      const ttlMinutes =
        typeof args.ttlMinutes === 'number' && args.ttlMinutes > 0 ? args.ttlMinutes : 0;
      const ttlMs = ttlMinutes > 0 ? ttlMinutes * 60_000 : 0;

      const memCache = getSnapshotCache();
      const persistedAll = await listPersistedSnapshots(ttlMs > 0 ? { ttlMs } : {});
      const persistedById = new Map(persistedAll.map((p) => [p.id, p]));

      interface ListedSnapshotEntry {
        id: string;
        capturedAt: string;
        sizeBytes: number;
        simulated?: boolean;
        targetUrl?: string | null;
        displayPath?: string;
        inMemory: boolean;
        persisted: boolean;
        expired: boolean;
      }

      const seen = new Set<string>();
      const snapshots: ListedSnapshotEntry[] = [];
      let totalBytes = 0;

      for (const [id, snap] of memCache) {
        seen.add(id);
        const persistedMeta = persistedById.get(id);
        const expired = persistedMeta?.expired ?? false;
        if (!includeExpired && expired) {
          continue;
        }
        const entry: ListedSnapshotEntry = {
          id,
          capturedAt: snap.capturedAt,
          sizeBytes: snap.sizeBytes,
          simulated: snap.simulated,
          inMemory: true,
          persisted: !!snap.persisted || persistedMeta !== undefined,
          expired,
          ...(snap.targetUrl !== null || persistedMeta?.targetUrl !== null
            ? { targetUrl: snap.targetUrl ?? persistedMeta?.targetUrl ?? null }
            : {}),
          ...(snap.persisted?.displayPath ? { displayPath: snap.persisted.displayPath } : {}),
        };
        snapshots.push(entry);
        totalBytes += snap.sizeBytes;
      }

      for (const p of persistedAll) {
        if (seen.has(p.id)) {
          continue;
        }
        if (!includeExpired && p.expired) {
          continue;
        }
        const entry: ListedSnapshotEntry = {
          id: p.id,
          capturedAt: p.capturedAt,
          sizeBytes: p.sizeBytes,
          simulated: p.simulated,
          inMemory: false,
          persisted: true,
          expired: p.expired,
          ...(p.targetUrl !== null ? { targetUrl: p.targetUrl } : {}),
        };
        snapshots.push(entry);
        totalBytes += p.sizeBytes;
      }

      snapshots.sort((a, b) =>
        a.capturedAt < b.capturedAt ? 1 : a.capturedAt > b.capturedAt ? -1 : 0,
      );

      const inMemoryCount = snapshots.filter((s) => s.inMemory).length;
      const persistedCount = snapshots.filter((s) => s.persisted).length;
      const expiredCount = persistedAll.filter((p) => p.expired && !seen.has(p.id)).length;

      return {
        snapshots,
        count: snapshots.length,
        totalBytes,
        expiredCount: includeExpired ? persistedAll.filter((p) => p.expired).length : expiredCount,
        inMemoryCount,
        persistedCount,
      };
    });
  }

  async v8_heap_snapshot_delete(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const deleteAll = typeof args.deleteAll === 'boolean' ? args.deleteAll : false;

      if (deleteAll) {
        const disk = await deleteAllPersistedSnapshots();
        // Also clear the in-memory cache so stale entries don't linger.
        const cache = getSnapshotCache();
        let cacheCount = 0;
        for (const [id, snap] of cache) {
          if (snap.persisted) {
            cache.delete(id);
            cacheCount += 1;
          }
        }
        return {
          deleteAll: true,
          deletedCount: disk.deletedCount,
          freedBytes: disk.freedBytes,
          cacheEntriesDropped: cacheCount,
        };
      }

      const snapshotId = argStringRequired(args, 'snapshotId');
      const disk = await deletePersistedSnapshot(snapshotId);
      const cache = getSnapshotCache();
      let cacheDropped = false;
      if (cache.has(snapshotId)) {
        cache.delete(snapshotId);
        cacheDropped = true;
      }

      return {
        snapshotId,
        deleted: disk.deleted,
        freedBytes: disk.freedBytes,
        cacheDropped,
      };
    });
  }

  async v8_heap_snapshot_export(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const snapshotId = argStringRequired(args, 'snapshotId');

      // Resolve snapshot data — in-memory first, then try disk.
      let chunks: string[];
      const inMem = getSnapshot(snapshotId);
      if (inMem) {
        chunks = inMem.chunks;
      } else {
        const loaded = await loadPersistedSnapshot(snapshotId);
        if (!loaded) {
          throw new Error(`Snapshot ${snapshotId} not found (in-memory or persisted)`);
        }
        chunks = loaded.chunks;
      }

      const { absolutePath, displayPath } = await resolveArtifactPath({
        category: 'heap-snapshots',
        toolName: 'v8_heap_snapshot_export',
        target: snapshotId,
        ext: 'heapsnapshot',
      });

      // Concatenate chunks into the full .heapsnapshot JSON and write atomically.
      const body = chunks.join('');
      const { writeFile } = await import('node:fs/promises');
      await writeFile(absolutePath, body, 'utf8');

      return {
        snapshotId,
        absolutePath,
        displayPath,
        sizeBytes: Buffer.byteLength(body, 'utf8'),
      };
    });
  }

  async v8_heap_snapshot_import(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const { handleHeapSnapshotImport } = await import('./heap-import');
      return handleHeapSnapshotImport(args);
    });
  }

  async v8_heap_snapshot_release(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const { handleHeapSnapshotRelease } = await import('./heap-import');
      return handleHeapSnapshotRelease(args);
    });
  }

  async v8_heap_snapshot_edges(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const { handleHeapSnapshotEdges } = await import('./heap-graph');
      return handleHeapSnapshotEdges(args);
    });
  }

  async v8_heap_snapshot_node(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const { handleHeapSnapshotNode } = await import('./heap-graph');
      return handleHeapSnapshotNode(args);
    });
  }

  async v8_heap_duplicate_strings(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const { handleHeapDuplicateStrings } = await import('./heap-graph');
      return handleHeapDuplicateStrings(args);
    });
  }

  async v8_heap_class_nodes(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const { handleHeapClassNodes } = await import('./heap-query');
      return handleHeapClassNodes(args);
    });
  }

  async v8_heap_dominators(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const { handleHeapDominators } = await import('./heap-query');
      return handleHeapDominators(args);
    });
  }

  async v8_heap_retaining_paths(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const { handleHeapRetainingPaths } = await import('./heap-query');
      return handleHeapRetainingPaths(args);
    });
  }

  async v8_heap_query_objects(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const { handleHeapQueryObjects } = await import('./heap-query');
      return handleHeapQueryObjects(args);
    });
  }

  async v8_heap_analyze_contexts(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const { handleHeapAnalyzeContexts } = await import('./heap-contexts');
      return handleHeapAnalyzeContexts(args);
    });
  }

  async v8_heap_native_context_sizes(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const { handleHeapNativeContextSizes } = await import('./heap-native-context-sizes');
      return handleHeapNativeContextSizes(args);
    });
  }

  async v8_heap_snapshot_analyze(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      // Preserve the historical missing-argument message for callers that only
      // used snapshotId; filePath is the new alternative source.
      const snapshotIdArg = args['snapshotId'];
      const filePathArg = args['filePath'];
      if (snapshotIdArg === undefined && filePathArg === undefined) {
        throw new Error('Missing required string argument: "snapshotId"');
      }
      const snapshotId = await resolveHeapSnapshotId(args);
      const snapshot = getSnapshot(snapshotId);
      if (!snapshot) {
        throw new Error(`Snapshot ${snapshotId} not found`);
      }

      // Parse options
      const includeDominatorTree =
        typeof args.includeDominatorTree === 'boolean' ? args.includeDominatorTree : false;
      const dominatorTreeDepth = typeof args.depth === 'number' && args.depth > 0 ? args.depth : 3;
      const includeLeakDetection =
        typeof args.includeLeakDetection === 'boolean' ? args.includeLeakDetection : false;
      const minLeakSize =
        typeof args.minLeakSize === 'number' && args.minLeakSize > 0
          ? args.minLeakSize
          : 1024 * 1024;
      const maxNameLength = readMaxNameLength(args);

      // Lazy-load parser
      const { HeapSnapshotParser } = await import('@modules/v8-inspector/HeapSnapshotParser');
      const parser = new HeapSnapshotParser();

      // Feed chunks to parser
      parser.feedChunk(snapshot.chunks);

      const nodes = parser.parseNodes();
      const edges = parser.parseEdges();
      const filter = resolveHeapFilter(args, nodes, edges);

      // Analyze heap with options
      const analysis = await parser.analyzeHeap(snapshotId, {
        includeDominatorTree,
        dominatorTreeDepth,
        includeLeakDetection,
        minLeakSize,
      });

      // Return top N entries (default 50)
      const topN = typeof args.topN === 'number' && args.topN > 0 ? args.topN : 50;

      const histogram = buildAnalyzeHistogram({
        parser,
        nodes,
        analysis,
        filter,
        maxNameLength,
        topN,
        needsRetained: includeDominatorTree || includeLeakDetection,
      });
      const totalObjects = histogram.totalObjects;
      const classHistogram = histogram.classHistogram;

      const result: {
        snapshotId: string;
        summary: {
          chunkCount: number;
          sizeBytes: number;
          totalObjects: number;
          detachedDOMNodes: number;
        };
        classHistogram: Array<{
          className: string;
          count: number;
          shallowSize: number;
          retainedSize: number;
        }>;
        dominatorTree?: typeof analysis.dominatorTree;
        suspectedLeaks?: typeof analysis.suspectedLeaks;
        parseTimeMs: number;
        filterName?: string;
        filter?: { filterName: string; matchedObjects: number; supported: boolean };
        limitations?: string[];
      } = {
        snapshotId,
        summary: {
          chunkCount: snapshot.chunks.length,
          sizeBytes: snapshot.sizeBytes,
          totalObjects,
          detachedDOMNodes: analysis.statistics.detachedDOMNodes,
        },
        classHistogram,
        parseTimeMs: analysis.metadata.parseTimeMs,
      };

      if (analysis.dominatorTree) {
        result.dominatorTree = truncateDominatorTree(analysis.dominatorTree, maxNameLength);
      }

      if (analysis.suspectedLeaks) {
        result.suspectedLeaks = analysis.suspectedLeaks.map((leak) => ({
          ...leak,
          name: truncateName(leak.name, maxNameLength),
          path: leak.path.map((entry) => truncateName(entry, maxNameLength)),
        }));
      }

      if (filter.filterName !== undefined) {
        result.filterName = filter.filterName;
        result.filter = {
          filterName: filter.filterName,
          matchedObjects: totalObjects,
          supported: filter.supported,
        };
      }
      if (filter.limitations.length > 0) {
        result.limitations = filter.limitations;
      }

      return result;
    });
  }

  async v8_heap_diff(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const hasBefore =
        (typeof args.beforeSnapshotId === 'string' && args.beforeSnapshotId.trim().length > 0) ||
        (typeof args.beforeFilePath === 'string' && args.beforeFilePath.trim().length > 0);
      const hasAfter =
        (typeof args.afterSnapshotId === 'string' && args.afterSnapshotId.trim().length > 0) ||
        (typeof args.afterFilePath === 'string' && args.afterFilePath.trim().length > 0);
      if (!hasBefore || !hasAfter) {
        throw new Error('Both beforeSnapshotId and afterSnapshotId are required');
      }
      const beforeSnapshotId = await resolveSnapshotRef(args, 'beforeSnapshotId', 'beforeFilePath');
      const afterSnapshotId = await resolveSnapshotRef(args, 'afterSnapshotId', 'afterFilePath');
      const maxNameLength = readMaxNameLength(args);

      const beforeSnapshot = getSnapshot(beforeSnapshotId);
      if (!beforeSnapshot) {
        throw new Error(`Snapshot ${beforeSnapshotId} not found`);
      }

      const afterSnapshot = getSnapshot(afterSnapshotId);
      if (!afterSnapshot) {
        throw new Error(`Snapshot ${afterSnapshotId} not found`);
      }

      const topN = typeof args.topN === 'number' && args.topN > 0 ? args.topN : 50;

      // Lazy-load parser and run structural diff
      const { HeapSnapshotParser } = await import('@modules/v8-inspector/HeapSnapshotParser');
      const startTime = Date.now();

      const beforeParser = new HeapSnapshotParser();
      beforeParser.feedChunk(beforeSnapshot.chunks);

      const afterParser = new HeapSnapshotParser();
      afterParser.feedChunk(afterSnapshot.chunks);

      const diffResult = beforeParser.diff(afterParser);
      const parseTimeMs = Date.now() - startTime;

      // Sort by selfSize descending for topN slicing
      const addedSorted = [...diffResult.added].toSorted((a, b) => b.selfSize - a.selfSize);
      const removedSorted = [...diffResult.removed].toSorted((a, b) => b.selfSize - a.selfSize);

      return {
        beforeSnapshotId,
        afterSnapshotId,
        sizeDeltaBytes: afterSnapshot.sizeBytes - beforeSnapshot.sizeBytes,
        sizeDelta: diffResult.sizeDelta,
        addedCount: diffResult.added.length,
        removedCount: diffResult.removed.length,
        added: addedSorted.slice(0, topN).map((n) => ({
          id: n.id,
          name: truncateName(n.name, maxNameLength),
          selfSize: n.selfSize,
          type: n.type,
        })),
        removed: removedSorted.slice(0, topN).map((n) => ({
          id: n.id,
          name: truncateName(n.name, maxNameLength),
          selfSize: n.selfSize,
          type: n.type,
        })),
        parseTimeMs,
      };
    });
  }

  async v8_object_inspect(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const address = argStringRequired(args, 'address');
      let objectData = await this.inspectObjectViaDebugger(address);
      let clientError: string | undefined;

      if (!objectData) {
        try {
          objectData = (await this.deps.client.getObjectByObjectId(address)) ?? undefined;
        } catch (e) {
          // Record the error context instead of silently swallowing it (B4).
          // If the client also yields no data, we surface success:false below.
          clientError = e instanceof Error ? e.message : String(e);
        }
      }

      if (!objectData) {
        // Both debugger and client failed to resolve the address — reflect the
        // real outcome instead of masking it as success:true (B4).
        throw new Error(
          clientError
            ? `Could not inspect object ${address}: ${clientError}`
            : `Could not inspect object ${address}: no data from debugger or Runtime`,
        );
      }

      return { address, objectData };
    });
  }

  async v8_heap_object_id(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const objectId = argString(args, 'objectId')?.trim();
      const expression = argString(args, 'expression')?.trim();
      if (
        (objectId === undefined || objectId.length === 0) ===
        (expression === undefined || expression.length === 0)
      ) {
        throw new ToolError('VALIDATION', 'Provide exactly one of objectId or expression', {
          details: { objectId: objectId ?? null, expression: expression ?? null },
        });
      }

      let runtimeObjectId = objectId;
      let heapSnapshotObjectId: string | null;
      let expressionObjectData: Record<string, unknown> | undefined;
      if (expression !== undefined && expression.length > 0) {
        const mapped = await this.deps.client.getHeapObjectIdFromExpression(
          expression,
          args.inspect === true,
        );
        if (!mapped) {
          throw new Error(
            `Could not evaluate expression and map it to a V8 heap snapshot object: ${expression}`,
          );
        }
        runtimeObjectId = mapped.runtimeObjectId;
        heapSnapshotObjectId = mapped.heapSnapshotObjectId;
        expressionObjectData = mapped.objectData;
      } else {
        heapSnapshotObjectId = await this.deps.client.getHeapObjectId(objectId ?? '');
      }
      if (!heapSnapshotObjectId) {
        throw new Error(
          `Could not map objectId ${objectId ?? expression} to a V8 heap snapshot object`,
        );
      }

      const identity = expression ? { expression, runtimeObjectId } : { objectId: runtimeObjectId };
      if (args.inspect !== true) {
        return { ...identity, heapSnapshotObjectId };
      }

      const objectData =
        expression !== undefined && expression.length > 0
          ? expressionObjectData
          : await this.deps.client.getObjectByObjectId(heapSnapshotObjectId);
      if (!objectData) {
        throw new Error(
          `Mapped ${objectId ?? expression} to ${heapSnapshotObjectId}, but could not inspect it`,
        );
      }
      return { ...identity, heapSnapshotObjectId, objectData };
    });
  }

  async v8_heap_add_inspected_object(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const heapObjectId = argString(args, 'heapObjectId')?.trim();
      const expression = argString(args, 'expression')?.trim();
      const globalName = argString(args, 'globalName')?.trim();
      if (
        (heapObjectId === undefined || heapObjectId.length === 0) ===
        (expression === undefined || expression.length === 0)
      ) {
        throw new ToolError('VALIDATION', 'Provide exactly one of heapObjectId or expression', {
          details: { heapObjectId: heapObjectId ?? null, expression: expression ?? null },
        });
      }

      if (globalName !== undefined && !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(globalName)) {
        throw new ToolError('VALIDATION', 'globalName must be a valid JavaScript identifier', {
          details: { globalName },
        });
      }

      const result = expression
        ? await this.deps.client.addInspectedHeapObject(undefined, expression, globalName)
        : await this.deps.client.addInspectedHeapObject(heapObjectId, undefined, globalName);
      if (!result.added) {
        throw new Error(
          `V8 refused addInspectedHeapObject: ${result.error ?? 'unknown error'}. ` +
            'The object must be reachable, and Runtime object ids must be evaluated in the same CDP session (use expression)',
        );
      }
      return {
        added: true,
        heapObjectId: result.heapObjectId ?? heapObjectId,
        ...(expression ? { expression } : {}),
        consoleExpression: '$0',
        verification: result.verification ?? { verified: false },
        ...(result.globalHandle ? { globalHandle: result.globalHandle } : {}),
      };
    });
  }

  async v8_heap_collect_garbage(_args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const collected = await this.deps.client.collectGarbage();
      if (!collected) {
        throw new Error('V8 garbage collection failed: no CDP session or HeapProfiler error');
      }
      return { collected: true };
    });
  }

  async v8_heap_stats(_args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      requirePageController(this.deps.ctx);

      let heapUsage:
        | { jsHeapSizeUsed: number; jsHeapSizeTotal: number; jsHeapSizeLimit: number }
        | undefined;
      const warnings: string[] = [];
      try {
        heapUsage = await this.deps.client.getHeapUsage();
      } catch (e) {
        // Record the context instead of silently swallowing (B4). The snapshot
        // count is still valid, so this is a partial success with a warning.
        warnings.push(`heapUsage unavailable: ${e instanceof Error ? e.message : String(e)}`);
      }

      return {
        snapshotCount: getSnapshotCache().size,
        ...(heapUsage ? { heapUsage } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    });
  }

  async v8_bytecode_extract(args: ToolArgs): Promise<unknown> {
    const getPage = this.deps.ctx.pageController ? createPageGetter(this.deps.ctx) : undefined;
    return handleBytecodeExtract(args, {
      getPage,
    });
  }

  async v8_version_detect(_args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      if (!this.deps.ctx.pageController) {
        throw new Error(
          'v8_version_detect: PageController not available. Call browser_launch or browser_attach first.',
        );
      }
      const { VersionDetector } = await import('@modules/v8-inspector/VersionDetector');
      const detector = new VersionDetector(createPageGetter(this.deps.ctx));
      const version = await detector.detectV8Version();
      const supportsNativesSyntax = await detector.supportsNativesSyntax();
      return { version, features: { nativesSyntax: supportsNativesSyntax } };
    });
  }

  async v8_heap_find_leaks(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const snapshotId = await resolveHeapSnapshotId(args);
      const snapshot = getSnapshot(snapshotId);
      if (!snapshot) {
        throw new Error(`Snapshot ${snapshotId} not found`);
      }

      const retainedRange = readByteSizeRange(args, 'retainedSize');
      const minRetainedSize =
        retainedRange !== undefined
          ? retainedRange.min
          : typeof args.minRetainedSize === 'number' && args.minRetainedSize > 0
            ? args.minRetainedSize
            : 1024 * 1024;
      const maxResults =
        typeof args.maxResults === 'number' && args.maxResults > 0 ? args.maxResults : 20;
      const maxNameLength = readMaxNameLength(args);

      // Lazy-load parser and builder
      const { HeapSnapshotParser } = await import('@modules/v8-inspector/HeapSnapshotParser');
      const { DominatorTreeBuilder } = await import('@modules/v8-inspector/DominatorTreeBuilder');

      const parser = new HeapSnapshotParser();
      parser.feedChunk(snapshot.chunks);

      const nodes = parser.parseNodes();
      const edges = parser.parseEdges();

      const builder = new DominatorTreeBuilder();
      const tree = builder.buildDominatorTree(nodes, edges);
      const allLeaks = builder.findLeakCandidates(tree, minRetainedSize);
      const applicable =
        retainedRange === undefined
          ? allLeaks
          : allLeaks.filter((leak) => sizeInRange(leak.retainedSize, retainedRange));

      const leakCandidates = applicable.slice(0, maxResults).map((leak) => ({
        nodeId: leak.nodeId,
        name: truncateName(leak.name, maxNameLength),
        reason: leak.reason,
        confidence: leak.confidence,
        retainedSize: leak.retainedSize,
        shallowSize: leak.shallowSize,
        path: leak.path.map((entry) => truncateName(entry, maxNameLength)),
      }));

      return {
        snapshotId,
        leakCandidates,
        totalCandidates: applicable.length,
      };
    });
  }

  async v8_heap_retainers(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const snapshotId = await resolveHeapSnapshotId(args);
      const snapshot = getSnapshot(snapshotId);
      if (!snapshot) {
        throw new Error(`Snapshot ${snapshotId} not found`);
      }
      const maxNameLength = readMaxNameLength(args);

      const nodeIds = Array.isArray(args.nodeIds)
        ? (args.nodeIds.filter(
            (v) => typeof v === 'number' && Number.isFinite(v) && v > 0,
          ) as number[])
        : [];

      if (nodeIds.length === 0) {
        throw new Error('nodeIds must be a non-empty array of positive integers');
      }

      if (nodeIds.length > 100) {
        throw new Error('nodeIds must contain at most 100 entries');
      }

      const maxSteps =
        typeof args.maxSteps === 'number' && args.maxSteps > 0 && args.maxSteps <= 200
          ? args.maxSteps
          : 50;

      const { HeapSnapshotParser } = await import('@modules/v8-inspector/HeapSnapshotParser');
      const { DominatorTreeBuilder } = await import('@modules/v8-inspector/DominatorTreeBuilder');

      const parser = new HeapSnapshotParser();
      parser.feedChunk(snapshot.chunks);

      const nodes = parser.parseNodes();
      const edges = parser.parseEdges();

      const builder = new DominatorTreeBuilder();
      builder.buildDominatorTree(nodes, edges);

      const chains = builder.getRetainerChains(nodeIds, maxSteps);
      for (const chain of Object.values(chains)) {
        for (const step of chain) {
          step.name = truncateName(step.name, maxNameLength);
          step.className = truncateName(step.className, maxNameLength);
        }
      }

      let totalSteps = 0;
      for (const chain of Object.values(chains)) {
        totalSteps += chain.length;
      }

      return {
        snapshotId,
        chains,
        chainCount: Object.keys(chains).length,
        totalTraced: totalSteps,
      };
    });
  }

  async v8_wasm_inspect(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const scriptId =
        typeof args.scriptId === 'string' && args.scriptId.length > 0 ? args.scriptId : undefined;
      const includeStructs = typeof args.includeStructs === 'boolean' ? args.includeStructs : true;

      if (!this.deps.ctx.pageController) {
        // Structured graceful-failure object — success:false survives the
        // handleSafe merge (Object.assign overwrites .ok()'s success:true).
        return {
          success: false,
          modules: [],
          totalModules: 0,
          wasmScripts: [],
          summary: {
            totalWasmModules: 0,
            gcModules: 0,
            nonGcModules: 0,
            hasGcFeature: false,
            hasThreadsFeature: false,
            hasSimdFeature: false,
          },
          wasmGcAvailable: false,
          error: 'PageController not available. Call browser_launch or browser_attach first.',
        };
      }

      const resolver = createTargetSessionResolver(this.deps.ctx);
      const attachedSession = resolver.getAttachedTargetSession?.() ?? null;
      let wasmPage: unknown;
      if (attachedSession) {
        // Attached CDP target (worker/SW via browser_attach_cdp_target) — run
        // WASM inspection against that target. The session is collector-owned;
        // attachSessionAsPage wraps it so inspectWasmGc's internal detach is
        // a no-op and the browser attach state survives.
        wasmPage = attachSessionAsPage(attachedSession);
      } else {
        const page = await resolver.getPage?.();
        if (!page) {
          throw new Error('No active page. Call browser_launch or browser_attach first.');
        }
        wasmPage = page;
      }

      const { inspectWasmGc } = await import('@modules/v8-inspector/WasmGcInspector');
      const result = await inspectWasmGc(wasmPage, { scriptId, includeStructs });

      return {
        success: result.success,
        modules: result.modules,
        totalModules: result.totalModules,
        wasmScripts: result.wasmScripts,
        summary: result.summary,
        wasmGcAvailable: result.wasmGcAvailable,
        ...(includeStructs && result.structs.length > 0 ? { structs: result.structs } : {}),
      };
    });
  }

  async v8_object_compare(args: ToolArgs): Promise<ToolResponse> {
    return handleSafe(async () => {
      const { objectIds, hasAnotherSnapshot, anotherObjectIds, minDeltaBytes } =
        parseObjectCompareArgs(args);
      const snapshotId = await resolveHeapSnapshotId(args);
      const maxNameLength = readMaxNameLength(args);
      const anotherSnapshotId = hasAnotherSnapshot
        ? await resolveSnapshotRef(args, 'anotherSnapshotId', 'anotherFilePath')
        : undefined;
      const snapshot = getSnapshot(snapshotId);
      if (!snapshot) {
        throw new Error(`Snapshot ${snapshotId} not found`);
      }
      if (anotherSnapshotId && !getSnapshot(anotherSnapshotId)) {
        throw new Error(`Snapshot ${anotherSnapshotId} not found`);
      }

      const primary = await parseSnapshotMaps(snapshot.chunks);

      // ── Secondary snapshot ──
      const secondary = anotherSnapshotId
        ? await parseSnapshotMaps(getSnapshot(anotherSnapshotId)!.chunks)
        : undefined;

      // ── Resolve + compare ──
      const { pairs, skipped } = buildComparePairs({
        primary,
        secondary,
        objectIds,
        anotherObjectIds,
        minDeltaBytes,
      });

      pairs.sort((a, b) => Math.abs(b.delta.retainedSize) - Math.abs(a.delta.retainedSize));
      for (const pair of pairs) {
        pair.objectA.name = truncateName(pair.objectA.name, maxNameLength);
        pair.objectB.name = truncateName(pair.objectB.name, maxNameLength);
      }

      return {
        snapshotId,
        ...(anotherSnapshotId ? { anotherSnapshotId } : {}),
        pairs,
        ...(skipped.length > 0 ? { skippedNodes: skipped } : {}),
        pairCount: pairs.length,
      };
    });
  }

  private async inspectObjectViaDebugger(
    address: string,
  ): Promise<Record<string, unknown> | undefined> {
    const debuggerManager = this.deps.ctx.debuggerManager;
    if (!debuggerManager || typeof debuggerManager.getObjectPropertiesById !== 'function') {
      return undefined;
    }

    try {
      const properties = await debuggerManager.getObjectPropertiesById(address);
      if (!Array.isArray(properties)) {
        return undefined;
      }
      return createDebuggerObjectData(properties);
    } catch {
      return undefined;
    }
  }
}

const registrations: ToolRegistration[] = v8InspectorTools.map((toolDef: Tool) => ({
  tool: toolDef,
  domain: 'v8-inspector',
  bind: bindByDepKey<V8InspectorHandlers>('v8InspectorHandlers', (handlers, args) =>
    handlers.handle(toolDef.name, args),
  ),
}));

async function ensure(ctx: MCPServerContext): Promise<V8InspectorHandlers> {
  const client = createV8InspectorClient(ctx);
  const handlers = new V8InspectorHandlers({ ctx, client });
  ctx.v8InspectorHandlers = handlers;
  return handlers;
}

// ── Document-expansion keywords (search retrieval layer) ──
// Query phrases bridging user vocabulary to this tool's vocabulary without
// duplicating name/description tokens. Folded into generated-tool-catalog by
// scripts/generate/domains-index.mjs; weighted SEARCH_SCENE_KEYWORD_WEIGHT.
const SCENE_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  v8_allocation_track: [
    'track memory allocations',
    'sample allocation sites',
    'track the memory allocations',
  ],
  v8_bytecode_extract: [
    'pull the generated bytecode',
    'extract cached bytecode',
    'extract the bytecode',
  ],
  v8_deopt_trace: [
    'why did this function deoptimize',
    'deoptimization reasons',
    'trace the deoptimisation',
  ],
  v8_function_retained: [
    'what keeps this function alive',
    'retained size of fn',
    'retained size of the function',
  ],
  v8_heap_diff: [
    'heap before and after',
    'compare two heap snapshots',
    'diff the two heap snapshots',
  ],
  v8_heap_find_leaks: ['which objects are leaking', 'growing retained set', 'find the memory leak'],
  v8_heap_retainers: ['who references this object', 'retention chain', 'retainer chain'],
  v8_heap_sampling: ['sample heap growth over time', 'allocation profile', 'sample the heap'],
  v8_heap_snapshot_analyze: [
    'analyze the heap dump',
    'break down heap contents',
    'analyse the heap snapshot',
  ],
  v8_heap_snapshot_capture: ['take a heap snapshot', 'dump the heap now', 'take a heap snapshot'],
  v8_heap_snapshot_delete: [
    'remove an old heap snapshot',
    'free snapshot storage',
    'delete a heap snapshot',
  ],
  v8_heap_snapshot_export: [
    'save heap snapshot to file',
    'export the dump',
    'export the heap snapshot',
  ],
  v8_heap_snapshot_list: ['snapshots taken so far', 'list heap dumps', 'list the heap snapshots'],
  v8_heap_stats: ['heap size numbers', 'memory totals by space', 'heap statistics'],
  v8_heap_object_id: [
    'heap snapshot object id',
    'map runtime object to heap object',
    'native heap object id',
  ],
  v8_heap_add_inspected_object: [
    'add inspected heap object',
    'console $x heap object',
    '堆对象添加到控制台',
    'console 引用堆对象',
  ],
  v8_heap_collect_garbage: [
    'force garbage collection',
    'run gc before snapshot',
    'collect floating garbage',
  ],
  v8_object_compare: ['diff two js objects', 'object state delta', 'compare the two objects'],
  v8_object_inspect: [
    'deep inspect this runtime object',
    'look inside the object',
    'inspect the object',
  ],
  v8_turbofan_graph: ['turbofan sea of nodes', 'jit compiler graph', 'turbofan graph'],
  v8_turbofan_inspect: [
    'inspect the optimizing compiler output',
    'jit decisions',
    'inspect the turbofan output',
  ],
  v8_version_detect: ['which v8 version is running', 'engine version fingerprint', 'v8 version'],
  v8_wasm_inspect: [
    'inspect wasm inside v8',
    'wasm module in the engine',
    'wasm running inside v8',
  ],
  v8_weakrefs_inspect: [
    'check weak references',
    'finalization state',
    'inspect the weak references',
  ],
};

const manifest: DomainManifest<'v8InspectorHandlers', V8InspectorHandlers, 'v8-inspector'> = {
  kind: 'domain-manifest',
  version: 1,
  domain: 'v8-inspector',
  depKey: 'v8InspectorHandlers',
  profiles: ['workflow', 'full'],
  registrations,

  // Document-expansion keywords for the retrieval layer (SCENE_KEYWORDS above).
  sceneKeywords: SCENE_KEYWORDS,

  ensure,
  prerequisites: {
    v8_heap_snapshot_capture: [
      {
        condition: 'Browser must be connected',
        fix: 'Call browser_launch or browser_attach first',
      },
    ],
    v8_heap_snapshot_analyze: [
      {
        condition: 'A snapshotId must be provided',
        fix: 'Capture a heap snapshot before analysis',
      },
    ],
    v8_heap_diff: [
      {
        condition: 'Both snapshot identifiers are required',
        fix: 'Capture before/after snapshots before diffing',
      },
    ],
  },
  toolDependencies: [
    {
      from: 'v8_heap_snapshot_capture',
      to: 'browser_attach',
      relation: 'requires',
      weight: 0.8,
    },
    {
      from: 'v8_object_inspect',
      to: 'v8_heap_snapshot_analyze',
      relation: 'precedes',
      weight: 0.6,
    },
  ],
  workflowRule: {
    patterns: [/v8.*heap/i, /heap.*snapshot/i, /jit/i, /object.*address/i],
    priority: 80,
    tools: [
      'v8_heap_snapshot_capture',
      'v8_heap_snapshot_analyze',
      'v8_object_inspect',
      'v8_heap_stats',
    ],
    hint: 'Capture a heap snapshot, analyze it, then inspect interesting objects by address.',
  },
};

export default manifest;

interface SnapObject {
  nodeId: number;
  name: string;
  shallowSize: number;
  retainedSize: number;
  propertyCount: number;
}

interface ObjectPair {
  objectA: SnapObject;
  objectB: SnapObject;
  delta: { shallowSize: number; retainedSize: number; propertyCount: number };
  sameClass: boolean;
  classMatch: boolean;
  interesting: boolean;
}

interface ComparePairInput {
  primary: SnapshotMaps;
  secondary: SnapshotMaps | undefined;
  objectIds: number[];
  anotherObjectIds: number[] | undefined;
  minDeltaBytes: number;
}

function resolveSnapObject(
  id: number,
  map: Map<number, { name: string; selfSize: number }>,
  retained: Map<number, number>,
  props: Map<number, number>,
  skipped: number[],
): SnapObject | null {
  const entry = map.get(id);
  if (!entry) {
    skipped.push(id);
    return null;
  }
  return {
    nodeId: id,
    name: entry.name,
    shallowSize: entry.selfSize,
    retainedSize: retained.get(id) ?? entry.selfSize,
    propertyCount: props.get(id) ?? 0,
  };
}

function makeObjectPair(a: SnapObject, b: SnapObject, minDeltaBytes: number): ObjectPair {
  const sameClass = a.name === b.name;
  const shallowDelta = b.shallowSize - a.shallowSize;
  const retainedDelta = b.retainedSize - a.retainedSize;
  return {
    objectA: a,
    objectB: b,
    delta: {
      shallowSize: shallowDelta,
      retainedSize: retainedDelta,
      propertyCount: b.propertyCount - a.propertyCount,
    },
    classMatch: sameClass,
    sameClass,
    interesting:
      Math.abs(shallowDelta) >= minDeltaBytes ||
      Math.abs(retainedDelta) >= minDeltaBytes ||
      !sameClass,
  };
}

function buildComparePairs(input: ComparePairInput): { pairs: ObjectPair[]; skipped: number[] } {
  const { primary, secondary, objectIds, anotherObjectIds, minDeltaBytes } = input;
  const skipped: number[] = [];
  const pairs: ObjectPair[] = [];
  const resolve = (id: number, maps: SnapshotMaps): SnapObject | null =>
    resolveSnapObject(id, maps.map, maps.retained, maps.props, skipped);

  if (secondary !== undefined && anotherObjectIds !== undefined) {
    for (let index = 0; index < objectIds.length; index += 1) {
      const left = resolve(objectIds[index]!, primary);
      const right = resolve(anotherObjectIds[index]!, secondary);
      if (left !== null && right !== null) pairs.push(makeObjectPair(left, right, minDeltaBytes));
    }
    return { pairs, skipped };
  }

  const resolved = objectIds
    .map((id) => resolve(id, primary))
    .filter((object): object is SnapObject => object !== null);
  const includeSelf = resolved.length === 1;
  for (let leftIndex = 0; leftIndex < resolved.length; leftIndex += 1) {
    for (
      let rightIndex = includeSelf ? leftIndex : leftIndex + 1;
      rightIndex < resolved.length;
      rightIndex += 1
    ) {
      pairs.push(makeObjectPair(resolved[leftIndex]!, resolved[rightIndex]!, minDeltaBytes));
    }
  }
  return { pairs, skipped };
}

/** Parsed snapshot lookup maps (nodes/retained/property-counts/name map). */
interface SnapshotMaps {
  nodes: Array<{ id: number; name: string; selfSize: number }>;
  map: Map<number, { name: string; selfSize: number }>;
  retained: Map<number, number>;
  props: Map<number, number>;
}

/** Parse a heap snapshot chunk list into node/retained/property maps.
 * Retained sizes are fail-soft: fall back to selfSize when the dominator
 * tree cannot be built. */
async function parseSnapshotMaps(chunks: string[]): Promise<SnapshotMaps> {
  const { HeapSnapshotParser } = await import('@modules/v8-inspector/HeapSnapshotParser');
  const { DominatorTreeBuilder } = await import('@modules/v8-inspector/DominatorTreeBuilder');
  const parser = new HeapSnapshotParser();
  parser.feedChunk(chunks);
  const nodes = parser.parseNodes();
  const edges = parser.parseEdges();

  const map = new Map<number, { name: string; selfSize: number }>();
  for (const n of nodes) map.set(n.id, { name: n.name, selfSize: n.selfSize });

  const retained = new Map<number, number>();
  try {
    const tree = new DominatorTreeBuilder().buildDominatorTree(nodes, edges);
    (function walk(n: DominatorNode): void {
      retained.set(n.nodeId, n.retainedSize);
      for (const c of n.children) walk(c);
    })(tree);
  } catch {
    for (const n of nodes) retained.set(n.id, n.selfSize);
  }

  const props = new Map<number, number>();
  for (const e of edges) props.set(e.fromId, (props.get(e.fromId) ?? 0) + 1);

  return { nodes, map, retained, props };
}

/** Validated v8_object_compare arguments. */
function parseObjectCompareArgs(args: ToolArgs): {
  objectIds: number[];
  hasAnotherSnapshot: boolean;
  anotherObjectIds: number[] | undefined;
  minDeltaBytes: number;
} {
  const objectIds: number[] | null = Array.isArray(args.objectIds)
    ? (args.objectIds.filter(
        (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0,
      ) as number[])
    : null;
  if (!objectIds || objectIds.length === 0) {
    throw new Error('objectIds must be a non-empty array of positive integers');
  }
  if (objectIds.length > 50) {
    throw new Error('objectIds must contain at most 50 entries');
  }

  const anotherSnapshotId: string | undefined =
    typeof args.anotherSnapshotId === 'string' && args.anotherSnapshotId.length > 0
      ? args.anotherSnapshotId
      : undefined;
  const anotherFilePath: string | undefined =
    typeof args.anotherFilePath === 'string' && args.anotherFilePath.length > 0
      ? args.anotherFilePath
      : undefined;
  const hasAnotherSnapshot = anotherSnapshotId !== undefined || anotherFilePath !== undefined;

  const anotherObjectIds: number[] | undefined = hasAnotherSnapshot
    ? Array.isArray(args.anotherObjectIds)
      ? (args.anotherObjectIds.filter(
          (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0,
        ) as number[])
      : undefined
    : undefined;

  if (hasAnotherSnapshot && !anotherObjectIds) {
    throw new Error('anotherObjectIds is required when anotherSnapshotId is provided');
  }
  if (anotherObjectIds && anotherObjectIds.length !== objectIds.length) {
    throw new Error(
      `anotherObjectIds must have the same length as objectIds (${objectIds.length}), got ${anotherObjectIds.length}`,
    );
  }

  const minDeltaBytes =
    typeof args.minDeltaBytes === 'number' && args.minDeltaBytes >= 0 ? args.minDeltaBytes : 1024;

  return { objectIds, hasAnotherSnapshot, anotherObjectIds, minDeltaBytes };
}
