/**
 * Dead captured-field analysis over V8 heap snapshots.
 *
 * This is a port of the Chrome DevTools frontend `ContextAnalyzer` that runs on
 * the raw `.heapsnapshot` JSON document (the shape Chrome/Node write to disk)
 * instead of DevTools' in-memory `HeapSnapshot` model. It answers: which
 * variables captured by closure contexts can no longer be read by any live
 * closure, and how large are the values behind them?
 *
 * The six phases mirror DevTools:
 *   1. Parse the embedded scope metadata (`scopes`, `scope_context_vars`,
 *      `scope_uses` plus their field descriptors under `snapshot.meta`).
 *   2. Scan the heap for scripts, context objects, live closures, finished
 *      module top-level functions, and ScopeInfo -> script attribution.
 *   3. Group live closures by function scope and record the context chains they
 *      can reach.
 *   4. Correlate context objects and their fields with embedded scopes.
 *   5. Classify a field as dead when no live closure can read it.
 *   6. Sort and build the result.
 *
 * Retained sizes come from the same `DominatorTreeBuilder` pass that
 * `HeapSnapshotParser.computeRetainedSizes()` uses. The parser is not reused
 * directly because it discards the raw scope arrays and would JSON-parse the
 * document a second time. When dominator computation is unavailable, retained
 * sizes degrade to self-size sums and a limitation is reported.
 */

import { isRecord } from '@utils/type-guards';
import { DominatorTreeBuilder } from './DominatorTreeBuilder';
import type { DominatorNode } from './DominatorTreeBuilder';
import type { ParsedEdge, ParsedNode } from './HeapSnapshotParser';

// ── Public result types (mirroring DevTools HeapSnapshotModel) ──

export interface ContextField {
  name: string;
  valueNodeIndex: number;
  valueNodeId: number;
  valueName: string;
  valueType: string;
  selfSize: number;
  retainedSize: number;
}

export interface ContextAnalysis {
  contextNodeIndex: number;
  contextNodeId: number;
  retainedSize: number;
  /** Ranking heuristic: sum of retained sizes of the dead fields. */
  deadFieldsRetainedSizeSum: number;
  deadFields: ContextField[];
}

export interface ScopeAnalysis {
  scopeInfoNodeIndex: number;
  scopeInfoNodeId: number;
  scriptNodeIndex: number;
  scriptNodeId: number;
  scriptName: string;
  /** Source name of the scope, when available. */
  scopeName?: string;
  scopeStart: number;
  scopeEnd: number;
  /** Number of context-typed fields in each context belonging to this scope. */
  contextFieldCount: number;
  contexts: ContextAnalysis[];
}

export interface ScriptWithoutScopes {
  scriptNodeIndex: number;
  scriptNodeId: number;
  scriptName: string;
  /** Number of live context instances belonging to this script. */
  contextCount: number;
}

export interface ContextAnalysisResult {
  /** Scopes with dead fields, sorted by their highest-ranked context. */
  scopes: ScopeAnalysis[];
  /** Scripts with contexts that lack embedded scope metadata. */
  scriptsWithoutScopes: ScriptWithoutScopes[];
}

export interface HeapContextAnalysisReport {
  result: ContextAnalysisResult;
  /** Honest notes about phases that could not run exactly on this snapshot. */
  limitations: string[];
}

// ── Raw snapshot document types ──

export interface HeapSnapshotMeta {
  node_fields?: unknown;
  node_types?: unknown;
  edge_fields?: unknown;
  edge_types?: unknown;
  scope_fields?: unknown;
  scope_context_var_fields?: unknown;
  scope_use_fields?: unknown;
  [key: string]: unknown;
}

export interface RawHeapSnapshot {
  snapshot: {
    meta: HeapSnapshotMeta;
    node_count?: unknown;
    edge_count?: unknown;
    [key: string]: unknown;
  };
  nodes: number[];
  edges: number[];
  strings: string[];
  scopes?: number[];
  scope_context_vars?: number[];
  scope_uses?: number[];
  [key: string]: unknown;
}

function isNumberArray(value: unknown): value is number[] {
  // One validating pass instead of `every` + a later re-check on the same array.
  if (!Array.isArray(value)) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    if (typeof value[index] !== 'number') {
      return false;
    }
  }
  return true;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function firstNestedStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  for (const item of value) {
    if (isStringArray(item) && item.length > 0) {
      return item;
    }
  }
  return [];
}

/**
 * Validate and normalize a parsed `.heapsnapshot` document.
 *
 * Accepts the standard single-object format Chrome and Node write. A
 * `profile` wrapper (the DevTools profile object) is unwrapped when present.
 *
 * @throws Error when the value is not a usable V8 heap snapshot.
 */
function normalizeHeapSnapshot(value: unknown): RawHeapSnapshot {
  let candidate = value;
  if (isRecord(candidate) && !isRecord(candidate['snapshot']) && isRecord(candidate['profile'])) {
    candidate = candidate['profile'];
  }
  if (!isRecord(candidate)) {
    throw new Error('Heap snapshot root is not a JSON object');
  }
  const snapshot = candidate['snapshot'];
  if (!isRecord(snapshot) || !isRecord(snapshot['meta'])) {
    throw new Error('Heap snapshot is missing snapshot.meta');
  }
  const nodes = candidate['nodes'];
  const edges = candidate['edges'];
  const strings = candidate['strings'];
  if (!isNumberArray(nodes) || !isNumberArray(edges) || !isStringArray(strings)) {
    throw new Error('Heap snapshot is missing numeric nodes/edges or a strings table');
  }

  const meta = snapshot['meta'] as HeapSnapshotMeta;
  const nodeFields = Array.isArray(meta.node_fields) ? meta.node_fields : [];
  const edgeFields = Array.isArray(meta.edge_fields) ? meta.edge_fields : [];
  for (const field of ['type', 'name', 'id', 'self_size', 'edge_count']) {
    if (!nodeFields.includes(field)) {
      throw new Error(`Heap snapshot meta.node_fields is missing "${field}"`);
    }
  }
  for (const field of ['type', 'name_or_index', 'to_node']) {
    if (!edgeFields.includes(field)) {
      throw new Error(`Heap snapshot meta.edge_fields is missing "${field}"`);
    }
  }

  const normalized: RawHeapSnapshot = {
    snapshot: { ...snapshot, meta },
    nodes,
    edges,
    strings,
  };
  for (const key of ['scopes', 'scope_context_vars', 'scope_uses'] as const) {
    const array = candidate[key];
    if (isNumberArray(array)) {
      normalized[key] = array;
    }
  }
  return normalized;
}

/** Parse a `.heapsnapshot` JSON document and validate its core structure. */
function parseHeapSnapshotText(text: string): RawHeapSnapshot {
  // Strip a leading UTF-8 BOM: `JSON.parse` rejects U+FEFF, and snapshot files
  // written on Windows commonly start with one.
  const json = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(
      `Heap snapshot is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return normalizeHeapSnapshot(parsed);
}

// ── Brand-free internal types ──

interface EmbeddedScope {
  scriptNodeIndex: number;
  scopeId: number;
  parent?: EmbeddedScope;
  children: EmbeddedScope[];
  variables: VariableDefinition[];
}

interface VariableDefinition {
  name: string;
  slotIndex: number;
  uses: EmbeddedScope[];
}

interface ScriptInfo {
  name: string;
  nodeId: number;
}

interface MatchedContext {
  contextNodeIndex: number;
  contextNodeId: number;
  fieldValueNodeIndexes: number[];
}

interface ScopeAccumulator {
  scopeInfoNodeIndex: number;
  scopeInfoNodeId: number;
  scriptNodeIndex: number;
  scriptNodeId: number;
  scriptName: string;
  scopeName?: string;
  scopeStart: number;
  scopeEnd: number;
  scope: EmbeddedScope;
  fieldNames: string[];
  contexts: MatchedContext[];
}

interface LiveClosure {
  ownerNodeIndex: number;
  contextNodeIndex: number;
  scriptNodeIndex: number;
  scopeId: number;
}

interface LiveFunction {
  contextNodeIndexes: Set<number>;
}

interface ContextNodeInfo {
  contextNodeIndex: number;
  contextNodeId: number;
  scopeInfoNodeIndex: number;
}

interface HeapScan {
  scripts: Map<number, ScriptInfo>;
  contextNodes: ContextNodeInfo[];
  liveClosures: LiveClosure[];
  finishedModuleFunctionNodeIndexes: Set<number>;
  /**
   * Maps a ScopeInfo node index to the script it belongs to. `undefined` is a
   * memoized failed lookup; an absent entry means "not resolved yet".
   */
  scopeInfoScriptNodeIndexes: Map<number, number | undefined>;
}

// ── Snapshot node/edge views ──

class SnapshotNode {
  readonly view: SnapshotView;
  nodeIndex: number;

  constructor(view: SnapshotView, nodeIndex: number) {
    this.view = view;
    this.nodeIndex = nodeIndex;
  }

  ordinal(): number {
    return this.nodeIndex / this.view.nodeFieldCount;
  }

  rawType(): number {
    return this.view.nodes[this.nodeIndex + this.view.nodeTypeOffset] ?? 0;
  }

  type(): string {
    return this.view.nodeTypes[this.rawType()] ?? `type_${this.rawType()}`;
  }

  rawNameIndex(): number {
    return this.view.nodes[this.nodeIndex + this.view.nodeNameOffset] ?? 0;
  }

  rawName(): string {
    return this.view.strings[this.rawNameIndex()] ?? String(this.rawNameIndex());
  }

  name(): string {
    return this.rawName();
  }

  id(): number {
    return this.view.nodes[this.nodeIndex + this.view.nodeIdOffset] ?? 0;
  }

  selfSize(): number {
    return this.view.nodes[this.nodeIndex + this.view.nodeSelfSizeOffset] ?? 0;
  }

  edges(): EdgeCursor {
    const ordinal = this.ordinal();
    return new EdgeCursor(
      this.view,
      this.view.firstEdgeIndexes[ordinal] ?? 0,
      this.view.firstEdgeIndexes[ordinal + 1] ?? 0,
    );
  }

  findInternalEdgeTarget(name: string): SnapshotNode | undefined {
    for (const iterator = this.edges(); iterator.hasNext(); iterator.next()) {
      const edge = iterator.item();
      if (edge.type() === 'internal' && edge.name() === name) {
        return edge.node();
      }
    }
    return undefined;
  }

  nodeValueAsInt(): number | undefined {
    if (this.rawType() !== this.view.nodeNumberType || this.rawName() !== 'int') {
      return undefined;
    }
    const valueNode = this.findInternalEdgeTarget('value');
    if (!valueNode) {
      return undefined;
    }
    const value = Number.parseInt(valueNode.rawName(), 10);
    return Number.isNaN(value) ? undefined : value;
  }

  retainedSize(): number {
    return this.view.retainedSizeOf(this);
  }
}

class SnapshotEdge {
  private readonly view: SnapshotView;
  private readonly edgeIndex: number;

  constructor(view: SnapshotView, edgeIndex: number) {
    this.view = view;
    this.edgeIndex = edgeIndex;
  }

  rawType(): number {
    return this.view.edges[this.edgeIndex + this.view.edgeTypeOffset] ?? 0;
  }

  type(): string {
    return this.view.edgeTypes[this.rawType()] ?? `edge_${this.rawType()}`;
  }

  name(): string {
    const value = this.view.edges[this.edgeIndex + this.view.edgeNameOffset] ?? 0;
    if (this.type() === 'element' || this.type() === 'hidden') {
      return String(value);
    }
    return this.view.strings[value] ?? String(value);
  }

  nodeIndex(): number {
    return this.view.edges[this.edgeIndex + this.view.edgeToNodeOffset] ?? 0;
  }

  node(): SnapshotNode {
    return this.view.createNode(this.nodeIndex());
  }
}

class EdgeCursor {
  private readonly view: SnapshotView;
  private index: number;
  private readonly end: number;

  constructor(view: SnapshotView, index: number, end: number) {
    this.view = view;
    this.index = index;
    this.end = end;
  }

  hasNext(): boolean {
    return this.index < this.end;
  }

  next(): void {
    this.index += this.view.edgeFieldCount;
  }

  item(): SnapshotEdge {
    return new SnapshotEdge(this.view, this.index);
  }
}

/** Byte-offset layout over a raw snapshot plus retained-size access. */
class SnapshotView {
  readonly nodes: number[];
  readonly edges: number[];
  readonly strings: string[];
  readonly nodeFieldCount: number;
  readonly edgeFieldCount: number;
  readonly nodeTypeOffset: number;
  readonly nodeNameOffset: number;
  readonly nodeIdOffset: number;
  readonly nodeSelfSizeOffset: number;
  readonly nodeEdgeCountOffset: number;
  readonly edgeTypeOffset: number;
  readonly edgeNameOffset: number;
  readonly edgeToNodeOffset: number;
  readonly nodeCount: number;
  readonly nodeTypes: string[];
  readonly edgeTypes: string[];
  readonly nodeNumberType: number;
  readonly nodeClosureType: number;
  readonly nodeObjectType: number;
  readonly firstEdgeIndexes: Int32Array;
  readonly meta: HeapSnapshotMeta;

  private retainedById: Map<number, number> | null = null;
  private retainedComputed = false;
  private retainedError: string | null = null;
  private retainedFallbacks = 0;
  private readonly fallbackLimitations: string[] = [];

  constructor(raw: RawHeapSnapshot) {
    this.meta = raw.snapshot.meta;
    const nodeFields = (this.meta.node_fields as string[] | undefined) ?? [];
    const edgeFields = (this.meta.edge_fields as string[] | undefined) ?? [];
    this.nodes = raw.nodes;
    this.edges = raw.edges;
    this.strings = raw.strings;
    this.nodeFieldCount = nodeFields.length;
    this.edgeFieldCount = edgeFields.length;
    this.nodeTypeOffset = nodeFields.indexOf('type');
    this.nodeNameOffset = nodeFields.indexOf('name');
    this.nodeIdOffset = nodeFields.indexOf('id');
    this.nodeSelfSizeOffset = nodeFields.indexOf('self_size');
    this.nodeEdgeCountOffset = nodeFields.indexOf('edge_count');
    this.edgeTypeOffset = edgeFields.indexOf('type');
    this.edgeNameOffset = edgeFields.indexOf('name_or_index');
    this.edgeToNodeOffset = edgeFields.indexOf('to_node');
    this.nodeTypes = firstNestedStringArray(this.meta.node_types);
    this.edgeTypes = firstNestedStringArray(this.meta.edge_types);
    this.nodeNumberType = this.nodeTypes.indexOf('number');
    this.nodeClosureType = this.nodeTypes.indexOf('closure');
    this.nodeObjectType = this.nodeTypes.indexOf('object');
    this.nodeCount = Math.floor(this.nodes.length / this.nodeFieldCount);
    if (this.nodes.length % this.nodeFieldCount !== 0) {
      throw new Error('Heap snapshot nodes array length is not a multiple of node_fields');
    }
    if (this.edges.length % this.edgeFieldCount !== 0) {
      throw new Error('Heap snapshot edges array length is not a multiple of edge_fields');
    }
    this.firstEdgeIndexes = this.computeFirstEdgeIndexes();
  }

  private computeFirstEdgeIndexes(): Int32Array {
    const indexes = new Int32Array(this.nodeCount + 1);
    let edgeFieldIndex = 0;
    for (let ordinal = 0; ordinal < this.nodeCount; ordinal += 1) {
      indexes[ordinal] = edgeFieldIndex * this.edgeFieldCount;
      const nodeIndex = ordinal * this.nodeFieldCount;
      edgeFieldIndex += this.nodes[nodeIndex + this.nodeEdgeCountOffset] ?? 0;
    }
    indexes[this.nodeCount] = edgeFieldIndex * this.edgeFieldCount;
    return indexes;
  }

  createNode(nodeIndex = 0): SnapshotNode {
    return new SnapshotNode(this, nodeIndex);
  }

  isContextObject(node: SnapshotNode): boolean {
    const name = node.rawName();
    return name === 'system / Context' || name.startsWith('system / Context / ');
  }

  retainedSizeOf(node: SnapshotNode): number {
    const retained = this.retainedById?.get(node.id());
    if (retained !== undefined) {
      return retained;
    }
    if (this.retainedById !== null) {
      this.retainedFallbacks += 1;
    }
    return node.selfSize();
  }

  get hasDominatorSizes(): boolean {
    return this.retainedById !== null;
  }

  /** Build retained sizes lazily; only dead-field candidates need them. */
  ensureRetainedSizes(): void {
    if (this.retainedComputed) {
      return;
    }
    this.retainedComputed = true;
    try {
      const ids = new Float64Array(this.nodeCount);
      const parsedNodes = this.buildParsedNodes(ids);
      const parsedEdges = this.buildParsedEdges(ids);
      const tree = new DominatorTreeBuilder().buildDominatorTree(parsedNodes, parsedEdges);
      this.retainedById = collectRetainedSizes(tree);
    } catch (error) {
      this.retainedError = error instanceof Error ? error.message : String(error);
    }
  }

  private buildParsedNodes(ids: Float64Array): ParsedNode[] {
    const parsedNodes: ParsedNode[] = [];
    for (let ordinal = 0; ordinal < this.nodeCount; ordinal += 1) {
      const nodeIndex = ordinal * this.nodeFieldCount;
      const id = this.nodes[nodeIndex + this.nodeIdOffset] ?? 0;
      ids[ordinal] = id;
      parsedNodes.push({
        id,
        name: this.strings[this.nodes[nodeIndex + this.nodeNameOffset] ?? 0] ?? '',
        selfSize: this.nodes[nodeIndex + this.nodeSelfSizeOffset] ?? 0,
        type: this.nodeTypes[this.nodes[nodeIndex + this.nodeTypeOffset] ?? 0] ?? '',
      });
    }
    return parsedNodes;
  }

  private buildParsedEdges(ids: Float64Array): ParsedEdge[] {
    const parsedEdges: ParsedEdge[] = [];
    for (let ordinal = 0; ordinal < this.nodeCount; ordinal += 1) {
      const fromId = ids[ordinal] ?? 0;
      const start = this.firstEdgeIndexes[ordinal] ?? 0;
      const end = this.firstEdgeIndexes[ordinal + 1] ?? start;
      for (let edgeIndex = start; edgeIndex < end; edgeIndex += this.edgeFieldCount) {
        const toNodeIndex = this.edges[edgeIndex + this.edgeToNodeOffset] ?? 0;
        const toOrdinal = Math.floor(toNodeIndex / this.nodeFieldCount);
        if (toOrdinal < 0 || toOrdinal >= this.nodeCount) {
          continue;
        }
        const typeIndex = this.edges[edgeIndex + this.edgeTypeOffset] ?? 0;
        const edgeType = this.edgeTypes[typeIndex] ?? '';
        const nameValue = this.edges[edgeIndex + this.edgeNameOffset] ?? 0;
        parsedEdges.push({
          fromId,
          toId: ids[toOrdinal] ?? 0,
          nameOrIndex:
            edgeType === 'element' || edgeType === 'hidden'
              ? nameValue
              : (this.strings[nameValue] ?? nameValue),
          type: edgeType,
        });
      }
    }
    return parsedEdges;
  }

  takeLimitations(): string[] {
    const limitations = [...this.fallbackLimitations];
    if (this.retainedError !== null) {
      limitations.push(
        `Dominator-tree retained sizes are unavailable (${this.retainedError}); ` +
          'reported retained sizes and dead-field scores fall back to self-size sums, ' +
          'which are a ranking heuristic rather than reclaimable bytes.',
      );
    } else if (this.retainedFallbacks > 0) {
      limitations.push(
        `Retained size was unavailable for ${this.retainedFallbacks} node lookup(s); ` +
          'their self size was used instead.',
      );
    }
    return limitations;
  }

  addLimitation(note: string): void {
    this.fallbackLimitations.push(note);
  }
}

// V8's `JSGeneratorObject::kGeneratorClosed`: the generator has finished and cannot be resumed.
const GENERATOR_CLOSED = -1;

// V8's instance types of `JSGeneratorObject` and its subclasses.
const GENERATOR_INSTANCE_TYPE_NAMES: Readonly<Record<string, true>> = {
  JS_GENERATOR_OBJECT_TYPE: true,
  JS_ASYNC_FUNCTION_OBJECT_TYPE: true,
  JS_ASYNC_GENERATOR_OBJECT_TYPE: true,
};

// -2 is the outermost scope of a script (script, eval, or module scope).
function isScriptRootScopeId(scopeId: number): boolean {
  return scopeId === -2;
}

// ── Analyzer ──

interface ParsedScopes {
  scopesByScript: Map<number, Map<number, EmbeddedScope>>;
}

interface ScopeOffsets {
  scriptNodeIndex: number;
  scopeId: number;
  depth: number;
  varsCount: number;
  usesCount: number;
  varName: number;
  useDeclaringScopeId: number;
  useSlotIndex: number;
}

interface ScopeLayout {
  rawScopes: number[];
  rawVars: number[];
  rawUses: number[];
  scopeStride: number;
  varStride: number;
  useStride: number;
  offsets: ScopeOffsets;
}

interface PendingDeadField {
  name: string;
  valueNodeIndex: number;
}

interface PendingContext {
  context: MatchedContext;
  deadFields: PendingDeadField[];
}

interface PendingScope {
  scope: ScopeAccumulator;
  contexts: PendingContext[];
}

export class HeapContextAnalyzer {
  private readonly view: SnapshotView;
  private readonly raw: RawHeapSnapshot;
  private readonly scopeFields: string[];
  private readonly varFields: string[];
  private readonly useFields: string[];

  constructor(input: string | RawHeapSnapshot) {
    this.raw =
      typeof input === 'string' ? parseHeapSnapshotText(input) : normalizeHeapSnapshot(input);
    this.view = new SnapshotView(this.raw);
    const meta = this.raw.snapshot.meta;
    this.scopeFields = Array.isArray(meta.scope_fields) ? (meta.scope_fields as string[]) : [];
    this.varFields = Array.isArray(meta.scope_context_var_fields)
      ? (meta.scope_context_var_fields as string[])
      : [];
    this.useFields = Array.isArray(meta.scope_use_fields)
      ? (meta.scope_use_fields as string[])
      : [];
  }

  analyze(): HeapContextAnalysisReport {
    // (1) Parse embedded scope metadata.
    const parsedScopes = this.parseEmbeddedScopes();

    // (2) Scan the heap.
    const scan = this.scanHeap();

    // (3) Group live closures by function scope and context chains.
    const liveFunctionsByScript = this.buildLiveFunctions(
      scan.liveClosures,
      scan.finishedModuleFunctionNodeIndexes,
    );

    // (4) Correlate contexts with embedded scopes.
    const { scopes, scriptsWithoutScopes } = this.correlateContextsWithScopes(
      scan,
      parsedScopes.scopesByScript,
    );

    // (5) Classify fields.
    const scopeAnalyses = this.classifyFields(scopes, liveFunctionsByScript);

    // (6) Sort dead fields, contexts, and scopes.
    const result = sortAndBuildResult(scopeAnalyses, scriptsWithoutScopes);

    if (scriptsWithoutScopes.length > 0) {
      this.view.addLimitation(
        `${scriptsWithoutScopes.length} script(s) have live contexts but no embedded scope ` +
          'metadata for them; those contexts are listed under scriptsWithoutScopes and their ' +
          'fields were not classified.',
      );
    }
    const matchedContextCount = [...scopes.values()].reduce(
      (count, scope) => count + scope.contexts.length,
      0,
    );
    const accountedContextCount =
      matchedContextCount +
      scriptsWithoutScopes.reduce((count, script) => count + script.contextCount, 0);
    if (accountedContextCount < scan.contextNodes.length) {
      this.view.addLimitation(
        `${scan.contextNodes.length - accountedContextCount} live context object(s) could not ` +
          'be attributed to a script/embedded scope (for example a root-scope context with no ' +
          'ScopeInfo link) and were skipped.',
      );
    }

    return { result, limitations: this.view.takeLimitations() };
  }

  private parseEmbeddedScopes(): ParsedScopes {
    const scopesByScript = new Map<number, Map<number, EmbeddedScope>>();
    const rawScopes = this.raw.scopes ?? [];
    const rawVars = this.raw.scope_context_vars ?? [];
    const rawUses = this.raw.scope_uses ?? [];

    if (rawScopes.length === 0 || this.scopeFields.length === 0) {
      this.view.addLimitation(
        'Snapshot has no embedded scope metadata (scopes/snapshot.meta.scope_fields); ' +
          'live contexts are listed under scriptsWithoutScopes and no dead fields can be classified.',
      );
      return { scopesByScript };
    }

    const layout = this.buildScopeLayout(rawScopes, rawVars, rawUses);
    if (!layout) {
      return { scopesByScript };
    }

    this.buildScopesFromRecords(layout, scopesByScript);
    this.resolveScopeVariableUses(layout, scopesByScript);
    return { scopesByScript };
  }

  /**
   * Resolves the scope/variable/use field offsets and rejects metadata that
   * cannot be interpreted safely, recording why classification was skipped.
   */
  private buildScopeLayout(
    rawScopes: number[],
    rawVars: number[],
    rawUses: number[],
  ): ScopeLayout | undefined {
    const offsets: ScopeOffsets = {
      scriptNodeIndex: this.scopeFields.indexOf('script_node_index'),
      scopeId: this.scopeFields.indexOf('scope_id'),
      depth: this.scopeFields.indexOf('depth'),
      varsCount: this.scopeFields.indexOf('scope_context_vars_count'),
      usesCount: this.scopeFields.indexOf('scope_uses_count'),
      varName: this.varFields.indexOf('name'),
      useDeclaringScopeId: this.useFields.indexOf('declaring_scope_id'),
      useSlotIndex: this.useFields.indexOf('slot_index'),
    };
    const missing = collectMissingScopeFields(offsets);
    if (missing.length > 0) {
      this.view.addLimitation(
        `Embedded scope metadata is incomplete (missing ${missing.join(', ')}); ` +
          'dead-field classification was skipped because variable reads cannot be resolved safely.',
      );
      return undefined;
    }

    const varStride = this.varFields.length;
    const useStride = this.useFields.length;
    if (varStride === 0 && rawVars.length > 0) {
      this.view.addLimitation(
        'Scope variable metadata has entries but no scope_context_var_fields; ' +
          'dead-field classification was skipped.',
      );
      return undefined;
    }
    if (useStride === 0 && rawUses.length > 0) {
      this.view.addLimitation(
        'Scope use metadata has entries but no scope_use_fields; ' +
          'dead-field classification was skipped because live reads cannot be distinguished.',
      );
      return undefined;
    }

    const layout: ScopeLayout = {
      rawScopes,
      rawVars,
      rawUses,
      scopeStride: this.scopeFields.length,
      varStride,
      useStride,
      offsets,
    };
    if (rawScopes.length % layout.scopeStride !== 0) {
      this.view.addLimitation(
        'The scopes array length is not a multiple of scope_fields; trailing bytes were ignored.',
      );
    }
    if (!this.scopeTablesCoverCounts(layout)) {
      return undefined;
    }
    return layout;
  }

  /**
   * A truncated variable/use table would silently turn every captured field
   * into a dead one; refuse to classify instead.
   */
  private scopeTablesCoverCounts(layout: ScopeLayout): boolean {
    let expectedVarEntries = 0;
    let expectedUseEntries = 0;
    for (let i = 0; i + layout.scopeStride <= layout.rawScopes.length; i += layout.scopeStride) {
      expectedVarEntries += layout.rawScopes[i + layout.offsets.varsCount] ?? 0;
      expectedUseEntries += layout.rawScopes[i + layout.offsets.usesCount] ?? 0;
    }
    if (
      expectedVarEntries > 0 &&
      (layout.varStride === 0 || layout.rawVars.length < expectedVarEntries * layout.varStride)
    ) {
      this.view.addLimitation(
        'The scope variable table is empty or truncated relative to scope_context_vars_count; ' +
          'dead-field classification was skipped because variable names cannot be resolved safely.',
      );
      return false;
    }
    if (
      expectedUseEntries > 0 &&
      (layout.useStride === 0 || layout.rawUses.length < expectedUseEntries * layout.useStride)
    ) {
      this.view.addLimitation(
        'The scope use table is empty or truncated relative to scope_uses_count; ' +
          'dead-field classification was skipped because live reads cannot be distinguished.',
      );
      return false;
    }
    return true;
  }

  /** Pass 1: create scopes, variables, and link parents via depth. */
  private buildScopesFromRecords(
    layout: ScopeLayout,
    scopesByScript: Map<number, Map<number, EmbeddedScope>>,
  ): void {
    const { rawScopes, rawVars, offsets, scopeStride, varStride } = layout;
    const strings = this.raw.strings;
    let varOffset = 0;
    let currentScriptNodeIndex: number | undefined;
    const scopeStack: EmbeddedScope[] = [];
    for (let i = 0; i + scopeStride <= rawScopes.length; i += scopeStride) {
      const scriptNodeIndex = rawScopes[i + offsets.scriptNodeIndex] ?? 0;
      const scopeId = rawScopes[i + offsets.scopeId] ?? 0;
      const depth = rawScopes[i + offsets.depth] ?? 0;
      const varsCount = rawScopes[i + offsets.varsCount] ?? 0;

      const variables: VariableDefinition[] = [];
      for (let j = 0; j < varsCount; j += 1) {
        const nameIndex = rawVars[varOffset + j * varStride + offsets.varName] ?? 0;
        variables.push({
          name: strings[nameIndex] ?? String(nameIndex),
          slotIndex: j,
          uses: [],
        });
      }
      varOffset += varsCount * varStride;

      const scope: EmbeddedScope = {
        scriptNodeIndex,
        scopeId,
        children: [],
        variables,
      };

      if (currentScriptNodeIndex !== scriptNodeIndex) {
        currentScriptNodeIndex = scriptNodeIndex;
        scopeStack.length = 0;
      }

      if (depth > 0) {
        const parent = scopeStack[depth - 1];
        if (parent) {
          scope.parent = parent;
          parent.children.push(scope);
        }
      }

      scopeStack[depth] = scope;
      scopeStack.length = depth + 1;

      let scriptScopes = scopesByScript.get(scriptNodeIndex);
      if (!scriptScopes) {
        scriptScopes = new Map<number, EmbeddedScope>();
        scopesByScript.set(scriptNodeIndex, scriptScopes);
      }
      scriptScopes.set(scopeId, scope);
    }
  }

  /** Pass 2: resolve variable uses against the scope tree built in pass 1. */
  private resolveScopeVariableUses(
    layout: ScopeLayout,
    scopesByScript: Map<number, Map<number, EmbeddedScope>>,
  ): void {
    const { rawScopes, rawUses, offsets, scopeStride, useStride } = layout;
    let useOffset = 0;
    for (let i = 0; i + scopeStride <= rawScopes.length; i += scopeStride) {
      const scriptNodeIndex = rawScopes[i + offsets.scriptNodeIndex] ?? 0;
      const scopeId = rawScopes[i + offsets.scopeId] ?? 0;
      const usesCount = rawScopes[i + offsets.usesCount] ?? 0;

      const scope = scopesByScript.get(scriptNodeIndex)?.get(scopeId);
      if (scope) {
        for (let j = 0; j < usesCount; j += 1) {
          const declaringScopeId =
            rawUses[useOffset + j * useStride + offsets.useDeclaringScopeId] ?? 0;
          const slotIndex = rawUses[useOffset + j * useStride + offsets.useSlotIndex] ?? 0;
          const declaringScope = scopesByScript.get(scriptNodeIndex)?.get(declaringScopeId);
          const variable = declaringScope?.variables[slotIndex];
          if (variable && !variable.uses.includes(scope)) {
            variable.uses.push(scope);
          }
        }
      }
      useOffset += usesCount * useStride;
    }
  }

  private scanHeap(): HeapScan {
    const scripts = new Map<number, ScriptInfo>();
    const contextNodes: ContextNodeInfo[] = [];
    const liveClosures: LiveClosure[] = [];
    const finishedModuleFunctionNodeIndexes = new Set<number>();
    const generatorMapNodeIndexes = new Map<number, boolean>();
    const scopeInfoScriptNodeIndexes = new Map<number, number | undefined>();
    const node = this.view.createNode();

    for (
      let nodeIndex = 0;
      nodeIndex < this.view.nodes.length;
      nodeIndex += this.view.nodeFieldCount
    ) {
      node.nodeIndex = nodeIndex;
      const rawName = node.rawName();

      if (rawName.startsWith('system / Script')) {
        this.processScript(scripts, node);
        this.processScriptScopeInfos(scopeInfoScriptNodeIndexes, node);
      } else if (this.view.isContextObject(node)) {
        this.processContext(contextNodes, node);
      } else if (node.rawType() === this.view.nodeClosureType) {
        this.processClosure(liveClosures, node);
      } else if (this.isGeneratorObject(generatorMapNodeIndexes, node)) {
        this.processGeneratorObject(liveClosures, finishedModuleFunctionNodeIndexes, node);
      }
    }

    return {
      scripts,
      contextNodes,
      liveClosures,
      finishedModuleFunctionNodeIndexes,
      scopeInfoScriptNodeIndexes,
    };
  }

  private processScript(scripts: Map<number, ScriptInfo>, node: SnapshotNode): void {
    const rawName = node.rawName();
    const scriptNamePrefix = 'system / Script / ';
    let name = rawName.startsWith(scriptNamePrefix)
      ? rawName.substring(scriptNamePrefix.length)
      : '';
    if (!name) {
      name = node.findInternalEdgeTarget('source_url')?.name() ?? '';
    }
    scripts.set(node.nodeIndex, {
      name,
      nodeId: node.id(),
    });
  }

  private processScriptScopeInfos(
    scopeInfoScriptNodeIndexes: Map<number, number | undefined>,
    scriptNode: SnapshotNode,
  ): void {
    const infos = scriptNode.findInternalEdgeTarget('infos');
    if (!infos) {
      return;
    }

    const scriptNodeIndex = scriptNode.nodeIndex;
    const scopeInfoNode = this.view.createNode();

    // A direct eval script records the scope its eval call appeared in. That
    // scope (and its enclosing scopes) belong to the calling script, so walks
    // from this script's ScopeInfos must stop there, mirroring V8's eval scope
    // chain deserialization boundary.
    const evalFromScopeInfo = scriptNode.findInternalEdgeTarget('eval_from_scope_info');
    const stopAtNodeIndex =
      evalFromScopeInfo?.rawName() === 'system / ScopeInfo'
        ? evalFromScopeInfo.nodeIndex
        : undefined;

    for (const iterator = infos.edges(); iterator.hasNext(); iterator.next()) {
      const info = iterator.item().node();
      const infoName = info.rawName();

      // Besides SharedFunctionInfos, V8 lists the ScopeInfo of the innermost
      // scope with a context around each direct eval call of this script.
      if (infoName === 'system / ScopeInfo') {
        this.attributeScopeInfoChain(
          scopeInfoScriptNodeIndexes,
          info.nodeIndex,
          stopAtNodeIndex,
          scriptNodeIndex,
          scopeInfoNode,
        );
        continue;
      }

      if (!infoName.startsWith('system / SharedFunctionInfo')) {
        continue;
      }

      // A compiled function has its own ScopeInfo in `name_or_scope_info`.
      const scopeInfo = info.findInternalEdgeTarget('name_or_scope_info');
      if (scopeInfo?.rawName() === 'system / ScopeInfo') {
        this.attributeScopeInfoChain(
          scopeInfoScriptNodeIndexes,
          scopeInfo.nodeIndex,
          stopAtNodeIndex,
          scriptNodeIndex,
          scopeInfoNode,
        );
        continue;
      }

      // An uncompiled function has no ScopeInfo of its own; use its enclosing
      // scope's ScopeInfo instead. A script's root function is always compiled.
      const scopeId = info.findInternalEdgeTarget('scope_id')?.nodeValueAsInt();
      if (scopeId === undefined || isScriptRootScopeId(scopeId)) {
        continue;
      }

      const outerScopeInfo = info.findInternalEdgeTarget(
        'raw_outer_scope_info_or_feedback_metadata',
      );
      if (outerScopeInfo?.rawName() === 'system / ScopeInfo') {
        this.attributeScopeInfoChain(
          scopeInfoScriptNodeIndexes,
          outerScopeInfo.nodeIndex,
          stopAtNodeIndex,
          scriptNodeIndex,
          scopeInfoNode,
        );
      }
    }
  }

  private attributeScopeInfoChain(
    scopeInfoScriptNodeIndexes: Map<number, number | undefined>,
    scopeInfoNodeIndex: number,
    stopAtNodeIndex: number | undefined,
    scriptNodeIndex: number,
    scopeInfoNode: SnapshotNode,
  ): void {
    let currentNodeIndex = scopeInfoNodeIndex;
    for (;;) {
      if (currentNodeIndex === stopAtNodeIndex) {
        // The call site of the eval that created this script.
        return;
      }
      if (scopeInfoScriptNodeIndexes.has(currentNodeIndex)) {
        return;
      }
      scopeInfoScriptNodeIndexes.set(currentNodeIndex, scriptNodeIndex);

      scopeInfoNode.nodeIndex = currentNodeIndex;
      // A root scope's outer_scope_info leads into another script.
      if (this.isScriptRootScopeInfo(scopeInfoNode)) {
        return;
      }
      const outerScopeInfo = scopeInfoNode.findInternalEdgeTarget('outer_scope_info');
      if (!outerScopeInfo) {
        return;
      }
      currentNodeIndex = outerScopeInfo.nodeIndex;
    }
  }

  private isScriptRootScopeInfo(node: SnapshotNode): boolean {
    const scopeId = node.findInternalEdgeTarget('scope_id')?.nodeValueAsInt();
    return scopeId !== undefined && isScriptRootScopeId(scopeId);
  }

  private processContext(contextNodes: ContextNodeInfo[], node: SnapshotNode): void {
    const scopeInfoNodeIndex = node.findInternalEdgeTarget('scope_info')?.nodeIndex;
    if (scopeInfoNodeIndex === undefined) {
      return;
    }
    contextNodes.push({
      contextNodeIndex: node.nodeIndex,
      contextNodeId: node.id(),
      scopeInfoNodeIndex,
    });
  }

  private processClosure(liveClosures: LiveClosure[], node: SnapshotNode): void {
    const sharedFunctionInfo = node.findInternalEdgeTarget('shared');
    const closureContext = node.findInternalEdgeTarget('context');
    if (!sharedFunctionInfo || !closureContext) {
      return;
    }
    this.addLiveClosure(liveClosures, node, sharedFunctionInfo, closureContext);
  }

  private addLiveClosure(
    liveClosures: LiveClosure[],
    ownerNode: SnapshotNode,
    sharedFunctionInfo: SnapshotNode,
    contextNode: SnapshotNode,
  ): void {
    const script = sharedFunctionInfo.findInternalEdgeTarget('script');
    if (!script) {
      return;
    }
    const scopeId = sharedFunctionInfo.findInternalEdgeTarget('scope_id')?.nodeValueAsInt();
    if (scopeId !== undefined) {
      liveClosures.push({
        ownerNodeIndex: ownerNode.nodeIndex,
        contextNodeIndex: contextNode.nodeIndex,
        scriptNodeIndex: script.nodeIndex,
        scopeId,
      });
    }
  }

  private processGeneratorObject(
    liveClosures: LiveClosure[],
    finishedModuleFunctionNodeIndexes: Set<number>,
    node: SnapshotNode,
  ): void {
    const continuation = node.findInternalEdgeTarget('continuation')?.nodeValueAsInt();
    const generatorFunction = node.findInternalEdgeTarget('function');
    if (continuation === undefined || generatorFunction?.rawType() !== this.view.nodeClosureType) {
      return;
    }
    const sharedFunctionInfo = generatorFunction.findInternalEdgeTarget('shared');
    if (!sharedFunctionInfo) {
      return;
    }
    if (continuation === GENERATOR_CLOSED) {
      const scopeId = sharedFunctionInfo.findInternalEdgeTarget('scope_id')?.nodeValueAsInt();

      // Only a module's top-level code is both a generator and a root scope.
      if (scopeId !== undefined && isScriptRootScopeId(scopeId)) {
        finishedModuleFunctionNodeIndexes.add(generatorFunction.nodeIndex);
      }
      // A finished generator cannot run again, so it gets no live closure.
      return;
    }
    const generatorContext = node.findInternalEdgeTarget('context');
    if (generatorContext) {
      this.addLiveClosure(liveClosures, node, sharedFunctionInfo, generatorContext);
    }
  }

  private isGeneratorObject(
    generatorMapNodeIndexes: Map<number, boolean>,
    node: SnapshotNode,
  ): boolean {
    if (node.rawType() !== this.view.nodeObjectType) {
      return false;
    }
    const map = node.findInternalEdgeTarget('map');
    if (!map) {
      return false;
    }
    const mapNodeIndex = map.nodeIndex;
    let isGenerator = generatorMapNodeIndexes.get(mapNodeIndex);
    if (isGenerator === undefined) {
      const instanceTypeName = map.findInternalEdgeTarget('instance_type_name')?.rawName();
      isGenerator =
        instanceTypeName !== undefined && GENERATOR_INSTANCE_TYPE_NAMES[instanceTypeName] === true;
      generatorMapNodeIndexes.set(mapNodeIndex, isGenerator);
    }
    return isGenerator;
  }

  private buildLiveFunctions(
    liveClosures: LiveClosure[],
    finishedModuleFunctionNodeIndexes: Set<number>,
  ): Map<number, Map<number, LiveFunction>> {
    const liveFunctionsByScript = new Map<number, Map<number, LiveFunction>>();
    const node = this.view.createNode();

    for (const closure of liveClosures) {
      if (finishedModuleFunctionNodeIndexes.has(closure.ownerNodeIndex)) {
        continue;
      }
      let scriptFunctions = liveFunctionsByScript.get(closure.scriptNodeIndex);
      if (!scriptFunctions) {
        scriptFunctions = new Map<number, LiveFunction>();
        liveFunctionsByScript.set(closure.scriptNodeIndex, scriptFunctions);
      }
      let liveFunction = scriptFunctions.get(closure.scopeId);
      if (!liveFunction) {
        liveFunction = { contextNodeIndexes: new Set() };
        scriptFunctions.set(closure.scopeId, liveFunction);
      }
      let contextNodeIndex: number | undefined = closure.contextNodeIndex;
      while (
        contextNodeIndex !== undefined &&
        !liveFunction.contextNodeIndexes.has(contextNodeIndex)
      ) {
        node.nodeIndex = contextNodeIndex;
        if (!this.view.isContextObject(node)) {
          break;
        }
        liveFunction.contextNodeIndexes.add(contextNodeIndex);
        contextNodeIndex = node.findInternalEdgeTarget('previous')?.nodeIndex;
      }
    }

    return liveFunctionsByScript;
  }

  private correlateContextsWithScopes(
    scan: HeapScan,
    scopesByScript: Map<number, Map<number, EmbeddedScope>>,
  ): { scopes: Map<number, ScopeAccumulator>; scriptsWithoutScopes: ScriptWithoutScopes[] } {
    const scriptsWithoutScopesByScript = new Map<number, ScriptWithoutScopes>();
    const scopes = new Map<number, ScopeAccumulator>();
    const node = this.view.createNode();

    for (const context of scan.contextNodes) {
      const scopeInfoNodeIndex = context.scopeInfoNodeIndex;
      const existingScope = scopes.get(scopeInfoNodeIndex);
      if (existingScope) {
        const fieldValueNodeIndexes: number[] = [];
        node.nodeIndex = context.contextNodeIndex;
        for (const iterator = node.edges(); iterator.hasNext(); iterator.next()) {
          const edge = iterator.item();
          if (edge.type() === 'context') {
            fieldValueNodeIndexes.push(edge.nodeIndex());
          }
        }
        existingScope.contexts.push({
          contextNodeIndex: context.contextNodeIndex,
          contextNodeId: context.contextNodeId,
          fieldValueNodeIndexes,
        });
        continue;
      }

      node.nodeIndex = scopeInfoNodeIndex;
      const scopeId = node.findInternalEdgeTarget('scope_id')?.nodeValueAsInt();
      if (scopeId === undefined) {
        continue;
      }

      const scopeInfoNodeId = node.id();
      const scopeStart = node.findInternalEdgeTarget('start_position')?.nodeValueAsInt() ?? 0;
      const scopeEnd = node.findInternalEdgeTarget('end_position')?.nodeValueAsInt() ?? 0;
      const scopeName = node.findInternalEdgeTarget('function_name')?.name();

      const scriptNodeIndex = this.resolveScopeInfoScriptNodeIndex(
        scan.scopeInfoScriptNodeIndexes,
        scopeInfoNodeIndex,
      );
      const script = scriptNodeIndex !== undefined ? scan.scripts.get(scriptNodeIndex) : undefined;
      if (scriptNodeIndex === undefined || !script) {
        continue;
      }

      const existingScriptWithoutScopes = scriptsWithoutScopesByScript.get(scriptNodeIndex);
      if (existingScriptWithoutScopes) {
        existingScriptWithoutScopes.contextCount += 1;
        continue;
      }

      const embeddedScopes = scopesByScript.get(scriptNodeIndex);
      if (!embeddedScopes) {
        scriptsWithoutScopesByScript.set(scriptNodeIndex, {
          scriptNodeIndex,
          scriptNodeId: script.nodeId,
          scriptName: script.name,
          contextCount: 1,
        });
        continue;
      }

      const embeddedScope = embeddedScopes.get(scopeId);
      if (!embeddedScope) {
        continue;
      }

      const fieldNames: string[] = [];
      const fieldValueNodeIndexes: number[] = [];
      node.nodeIndex = context.contextNodeIndex;
      for (const iterator = node.edges(); iterator.hasNext(); iterator.next()) {
        const edge = iterator.item();
        if (edge.type() === 'context') {
          fieldNames.push(edge.name());
          fieldValueNodeIndexes.push(edge.nodeIndex());
        }
      }

      scopes.set(scopeInfoNodeIndex, {
        scopeInfoNodeIndex,
        scopeInfoNodeId,
        scriptNodeIndex,
        scriptNodeId: script.nodeId,
        scriptName: script.name,
        ...(scopeName !== undefined ? { scopeName } : {}),
        scopeStart,
        scopeEnd,
        scope: embeddedScope,
        fieldNames,
        contexts: [
          {
            contextNodeIndex: context.contextNodeIndex,
            contextNodeId: context.contextNodeId,
            fieldValueNodeIndexes,
          },
        ],
      });
    }

    return { scopes, scriptsWithoutScopes: [...scriptsWithoutScopesByScript.values()] };
  }

  private resolveScopeInfoScriptNodeIndex(
    scopeInfoScriptNodeIndexes: Map<number, number | undefined>,
    scopeInfoNodeIndex: number,
  ): number | undefined {
    if (scopeInfoScriptNodeIndexes.has(scopeInfoNodeIndex)) {
      return scopeInfoScriptNodeIndexes.get(scopeInfoNodeIndex);
    }
    const visited: number[] = [];
    const seen = new Set<number>();
    const node = this.view.createNode();
    let currentNodeIndex = scopeInfoNodeIndex;
    let scriptNodeIndex: number | undefined;
    while (!seen.has(currentNodeIndex)) {
      if (scopeInfoScriptNodeIndexes.has(currentNodeIndex)) {
        scriptNodeIndex = scopeInfoScriptNodeIndexes.get(currentNodeIndex);
        break;
      }
      seen.add(currentNodeIndex);
      visited.push(currentNodeIndex);
      node.nodeIndex = currentNodeIndex;
      if (this.isScriptRootScopeInfo(node)) {
        // This scope belongs to a script of its own; following outer_scope_info
        // would attribute it to the wrong script.
        break;
      }
      const outerScopeInfo = node.findInternalEdgeTarget('outer_scope_info');
      if (!outerScopeInfo) {
        break;
      }
      currentNodeIndex = outerScopeInfo.nodeIndex;
    }
    for (const visitedNodeIndex of visited) {
      scopeInfoScriptNodeIndexes.set(visitedNodeIndex, scriptNodeIndex);
    }
    return scriptNodeIndex;
  }

  private classifyFields(
    scopes: Map<number, ScopeAccumulator>,
    liveFunctionsByScript: Map<number, Map<number, LiveFunction>>,
  ): ScopeAnalysis[] {
    const candidates = this.collectDeadCandidates(scopes, liveFunctionsByScript);
    if (candidates.length === 0) {
      return [];
    }

    this.view.ensureRetainedSizes();
    const node = this.view.createNode();
    const scopeAnalyses: ScopeAnalysis[] = [];
    for (const candidate of candidates) {
      const scopeContexts = candidate.contexts.map((pending) =>
        this.buildContextAnalysis(node, pending),
      );
      scopeAnalyses.push(this.buildScopeAnalysis(candidate.scope, scopeContexts));
    }
    return scopeAnalyses;
  }

  /**
   * Pass 1: decide which fields are dead. Retained sizes are only needed once
   * at least one candidate exists.
   */
  private collectDeadCandidates(
    scopes: Map<number, ScopeAccumulator>,
    liveFunctionsByScript: Map<number, Map<number, LiveFunction>>,
  ): PendingScope[] {
    const candidates: PendingScope[] = [];
    for (const scope of scopes.values()) {
      const contexts: PendingContext[] = [];
      for (const context of scope.contexts) {
        const deadFields: PendingDeadField[] = [];
        for (
          let fieldIndex = 0;
          fieldIndex < context.fieldValueNodeIndexes.length;
          fieldIndex += 1
        ) {
          const fieldName = scope.fieldNames[fieldIndex];
          if (fieldName === undefined) {
            continue;
          }
          const variable = scope.scope.variables.find((candidate) => candidate.name === fieldName);
          if (!variable) {
            // Missing variable definition: nothing to check.
            continue;
          }
          if (
            isVariableUsedInContext(
              liveFunctionsByScript,
              scope.scriptNodeIndex,
              context.contextNodeIndex,
              variable,
            )
          ) {
            continue;
          }
          const valueNodeIndex = context.fieldValueNodeIndexes[fieldIndex];
          if (valueNodeIndex === undefined) {
            continue;
          }
          deadFields.push({ name: fieldName, valueNodeIndex });
        }
        if (deadFields.length > 0) {
          contexts.push({ context, deadFields });
        }
      }
      if (contexts.length > 0) {
        candidates.push({ scope, contexts });
      }
    }
    return candidates;
  }

  private buildContextAnalysis(node: SnapshotNode, pending: PendingContext): ContextAnalysis {
    let deadFieldsRetainedSizeSum = 0;
    const deadFields: ContextField[] = [];
    for (const deadField of pending.deadFields) {
      node.nodeIndex = deadField.valueNodeIndex;
      const retainedSize = node.retainedSize();
      deadFields.push({
        name: deadField.name,
        valueNodeIndex: deadField.valueNodeIndex,
        valueNodeId: node.id(),
        valueName: node.rawName(),
        valueType: node.type(),
        selfSize: node.selfSize(),
        retainedSize,
      });
      deadFieldsRetainedSizeSum += retainedSize;
    }

    node.nodeIndex = pending.context.contextNodeIndex;
    return {
      contextNodeIndex: pending.context.contextNodeIndex,
      contextNodeId: node.id(),
      retainedSize: this.view.hasDominatorSizes
        ? node.retainedSize()
        : contextSelfSizeFallback(node, pending.context.fieldValueNodeIndexes),
      deadFieldsRetainedSizeSum,
      deadFields,
    };
  }

  private buildScopeAnalysis(scope: ScopeAccumulator, contexts: ContextAnalysis[]): ScopeAnalysis {
    return {
      scopeInfoNodeIndex: scope.scopeInfoNodeIndex,
      scopeInfoNodeId: scope.scopeInfoNodeId,
      scriptNodeIndex: scope.scriptNodeIndex,
      scriptNodeId: scope.scriptNodeId,
      scriptName: scope.scriptName,
      ...(scope.scopeName !== undefined ? { scopeName: scope.scopeName } : {}),
      scopeStart: scope.scopeStart,
      scopeEnd: scope.scopeEnd,
      contextFieldCount: scope.fieldNames.length,
      contexts,
    };
  }
}

/**
 * Lists the scope metadata fields whose offsets could not be resolved, using
 * the names reported in the limitation message.
 */
function collectMissingScopeFields(offsets: ScopeOffsets): string[] {
  const missing: string[] = [];
  if (offsets.scriptNodeIndex < 0) missing.push('scope_fields.script_node_index');
  if (offsets.scopeId < 0) missing.push('scope_fields.scope_id');
  if (offsets.depth < 0) missing.push('scope_fields.depth');
  if (offsets.varsCount < 0) missing.push('scope_fields.scope_context_vars_count');
  if (offsets.usesCount < 0) missing.push('scope_fields.scope_uses_count');
  if (offsets.varName < 0) missing.push('scope_context_var_fields.name');
  if (offsets.useDeclaringScopeId < 0) missing.push('scope_use_fields.declaring_scope_id');
  if (offsets.useSlotIndex < 0) missing.push('scope_use_fields.slot_index');
  return missing;
}

/**
 * Flattens a dominator tree into node id -> retained size. Iterative so deep
 * dominator chains cannot overflow the call stack.
 */
function collectRetainedSizes(tree: DominatorNode): Map<number, number> {
  const retainedById = new Map<number, number>();
  const pending = [tree];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) {
      continue;
    }
    retainedById.set(current.nodeId, current.retainedSize);
    pending.push(...current.children);
  }
  return retainedById;
}

/**
 * Conservative self-size sum used only when dominator retained sizes are
 * unavailable: the context's own size plus the self sizes of its field values.
 */
function contextSelfSizeFallback(node: SnapshotNode, fieldValueNodeIndexes: number[]): number {
  let total = node.selfSize();
  for (const fieldValueNodeIndex of fieldValueNodeIndexes) {
    node.nodeIndex = fieldValueNodeIndex;
    total += node.selfSize();
  }
  return total;
}

/**
 * Determines whether a specific allocated Context instance is reachable by any
 * live closure (or an inner function instantiable by a live closure) that reads
 * this variable.
 */
function isVariableUsedInContext(
  liveFunctionsByScript: Map<number, Map<number, LiveFunction>>,
  scriptNodeIndex: number,
  contextNodeIndex: number,
  variable: VariableDefinition,
): boolean {
  const liveFunctionsByScopeId = liveFunctionsByScript.get(scriptNodeIndex);
  if (!liveFunctionsByScopeId) {
    return false;
  }
  for (const usingScope of variable.uses) {
    // Walk up the lexical scope chain from the use site. This covers reads in a
    // live closure itself and in an uninstantiated function enclosed by one:
    // executing the live outer function can instantiate any inner function,
    // giving it access to the outer function's context chain.
    for (let current: EmbeddedScope | undefined = usingScope; current; current = current.parent) {
      const liveFunction = liveFunctionsByScopeId.get(current.scopeId);
      if (liveFunction?.contextNodeIndexes.has(contextNodeIndex)) {
        return true;
      }
    }
  }
  return false;
}

function compareContexts(left: ContextAnalysis, right: ContextAnalysis): number {
  return (
    right.deadFieldsRetainedSizeSum - left.deadFieldsRetainedSizeSum ||
    right.retainedSize - left.retainedSize ||
    left.contextNodeIndex - right.contextNodeIndex
  );
}

function sortAndBuildResult(
  scopeAnalyses: ScopeAnalysis[],
  scriptsWithoutScopes: ScriptWithoutScopes[],
): ContextAnalysisResult {
  for (const scope of scopeAnalyses) {
    for (const context of scope.contexts) {
      context.deadFields.sort((left, right) => right.retainedSize - left.retainedSize);
    }
    scope.contexts.sort(compareContexts);
  }
  scopeAnalyses.sort((left, right) => {
    const leftContext = left.contexts[0];
    const rightContext = right.contexts[0];
    if (!leftContext || !rightContext) {
      return 0;
    }
    return compareContexts(leftContext, rightContext);
  });
  scriptsWithoutScopes.sort((left, right) => left.scriptNodeIndex - right.scriptNodeIndex);
  return { scopes: scopeAnalyses, scriptsWithoutScopes };
}
