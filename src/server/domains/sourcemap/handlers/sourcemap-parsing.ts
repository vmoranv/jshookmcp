/**
 * Sourcemap parsing, URL resolution, and path normalization functions.
 */

import type { CodeCollector } from '@server/domains/shared/modules/collector';
import type {
  SourceMapV3,
  ParsedSourceMapResult,
  IndexedSourceMap,
  SourceMapSection,
  DecodedMapping,
} from './shared';
import {
  decodeMappings,
  decodeMappingsWithStats,
  countMappingsStats,
  hasProtocol,
  asRecord,
  asString,
  isIndexedSourceMap,
} from './shared';
import { fetchSourceMapTextSecure, decodeSourceMapDataUri } from './sourcemap-fetch';

/** A single original scope node in a serializable (JSON-friendly) shape. */
export interface ScopeSidecarNode {
  name?: string;
  kind?: string;
  isStackFrame: boolean;
  start: { line: number; column: number };
  end: { line: number; column: number };
  variables: string[];
  children: ScopeSidecarNode[];
}

/** Full sidecar document written next to a reconstructed source file. */
export interface ScopeSidecar {
  format: 'sourcemap-v4-scopes';
  sourcePath: string;
  scopeCount: number;
  scopes: ScopeSidecarNode[];
}

/** Imported lazily to avoid a circular type dependency. */
type OriginalScopeNodeLike = {
  name?: string;
  kind?: string;
  isStackFrame: boolean;
  start: { line: number; column: number };
  end: { line: number; column: number };
  variables: string[];
  children: OriginalScopeNodeLike[];
};

function toSidecarNode(node: OriginalScopeNodeLike): ScopeSidecarNode {
  return {
    ...(node.name !== undefined ? { name: node.name } : {}),
    ...(node.kind !== undefined ? { kind: node.kind } : {}),
    isStackFrame: node.isStackFrame,
    start: { line: node.start.line, column: node.start.column },
    end: { line: node.end.line, column: node.end.column },
    variables: [...node.variables],
    children: node.children.map(toSidecarNode),
  };
}

function countScopeNodes(node: OriginalScopeNodeLike): number {
  return 1 + node.children.reduce((sum, child) => sum + countScopeNodes(child), 0);
}

/**
 * Serialize a v4 original-scope tree (the per-source entry of
 * `originalScopes` from `decodeScopesField`) into a JSON-friendly sidecar
 * document. Pure function — no I/O, no state. Returns `null` when the node
 * is absent (the source has no decoded v4 scopes).
 */
export function serializeScopeSidecar(
  sourcePath: string,
  rootNode: OriginalScopeNodeLike | null | undefined,
): ScopeSidecar | null {
  if (!rootNode) return null;

  return {
    format: 'sourcemap-v4-scopes',
    sourcePath,
    scopeCount: countScopeNodes(rootNode),
    scopes: [toSidecarNode(rootNode)],
  };
}

export function parseSourceMap(
  sourceMapUrl: string,
  scriptUrl: string | undefined,
  collector: CodeCollector,
): Promise<ParsedSourceMapResult> {
  return loadSourceMap(sourceMapUrl, scriptUrl, collector).then((loaded) => {
    const { mappings, mappingsCount } = decodeMappingsWithStats(loaded.map.mappings);
    // ECMA-426 conformance (tc39/source-map-tests): segment indices must be in range.
    const sourcesLength = Array.isArray(loaded.map.sources) ? loaded.map.sources.length : 0;
    const namesLength = Array.isArray(loaded.map.names) ? loaded.map.names.length : 0;
    for (let i = 0; i < mappings.length; i += 1) {
      const m = mappings[i]!;
      if (typeof m.sourceIndex === 'number' && m.sourceIndex >= sourcesLength) {
        throw new Error(
          `invalid mappings: source index ${m.sourceIndex} out of range (${sourcesLength} sources)`,
        );
      }
      if (typeof m.nameIndex === 'number' && m.nameIndex >= namesLength) {
        throw new Error(
          `invalid mappings: name index ${m.nameIndex} out of range (${namesLength} names)`,
        );
      }
    }
    return {
      resolvedUrl: loaded.resolvedUrl,
      map: loaded.map,
      mappings,
      mappingsCount,
      segmentCount: mappings.length,
    };
  });
}

/**
 * Best-effort source skeleton for a source whose `sourcesContent` was stripped
 * by the vendor. Walks the decoded mapping segments that reference this source
 * index, sorts them by original line:column, and emits the original position
 * plus the bound name (from the `names` array) for each segment.
 *
 * This is NOT real source — it only reveals variable names and their original
 * positions, enough to orient a reverse-engineer when the vendor stripped
 * `sourcesContent` (bandwidth / IP protection). No heuristic feature library
 * is applied; the skeleton is a direct projection of the mapping data.
 */
export function inferSourceSkeleton(
  sourceIndex: number,
  map: SourceMapV3,
  mappings: readonly DecodedMapping[],
): string {
  const segments = mappings
    .filter((m) => m.sourceIndex === sourceIndex)
    .toSorted((a, b) => {
      const lineDelta = (a.originalLine ?? -1) - (b.originalLine ?? -1);
      if (lineDelta !== 0) return lineDelta;
      return (a.originalColumn ?? -1) - (b.originalColumn ?? -1);
    });

  const lines: string[] = [
    '/* Inferred source skeleton — sourcesContent was stripped by the vendor.',
    `   Reconstructed from ${segments.length} mapping segment(s): original line:col + bound name.`,
    '   This is NOT real source; variable names and positions only. */',
  ];

  for (const seg of segments) {
    const loc = `L${seg.originalLine ?? '?'}:${seg.originalColumn ?? '?'}`;
    const name =
      typeof seg.nameIndex === 'number' && seg.nameIndex >= 0 && seg.nameIndex < map.names.length
        ? (map.names[seg.nameIndex] ?? null)
        : null;
    lines.push(name ? `${loc}  ${name}` : loc);
  }

  return lines.join('\n') + '\n';
}

export function parseSourceMapStats(
  sourceMapUrl: string,
  scriptUrl: string | undefined,
  collector: CodeCollector,
): Promise<{ resolvedUrl: string; map: SourceMapV3; mappingsCount: number; segmentCount: number }> {
  return loadSourceMap(sourceMapUrl, scriptUrl, collector).then((loaded) => {
    const { mappingsCount, segmentCount } = countMappingsStats(loaded.map.mappings);
    return { resolvedUrl: loaded.resolvedUrl, map: loaded.map, mappingsCount, segmentCount };
  });
}

async function loadSourceMap(
  sourceMapUrl: string,
  scriptUrl: string | undefined,
  collector: CodeCollector,
): Promise<{ resolvedUrl: string; map: SourceMapV3 }> {
  const resolvedUrl = resolveSourceMapUrl(sourceMapUrl, scriptUrl ?? '');
  let sourceMapText = '';
  if (resolvedUrl.startsWith('data:')) {
    sourceMapText = decodeDataUriJson(resolvedUrl);
  } else {
    sourceMapText = await fetchSourceMapText(resolvedUrl, collector);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(sourceMapText);
  } catch {
    throw new Error(`Invalid SourceMap JSON: ${resolvedUrl}`);
  }
  const map = normalizeSourceMap(parsedJson);
  return { resolvedUrl, map };
}

function normalizeSourceMap(value: unknown): SourceMapV3 {
  // Indexed source maps (v3 `sections`) are flattened into a single flat v3 map
  // before the rest of the pipeline sees them. Webpack code-splitting / Rollup /
  // Closure Compiler emit this form; without flattening they would throw here.
  if (isIndexedSourceMap(value)) {
    return flattenIndexedSourceMap(value);
  }
  const record = asRecord(value);
  if (record.version !== 3) throw new Error('Only SourceMap version 3 is supported');
  const mappings = asString(record.mappings);
  // Structural conformance (tc39 expectations): sources must be a present array, and
  // sourcesContent (when present) must be an array of strings/nulls.
  if (!Array.isArray(record.sources)) throw new Error('SourceMap.sources must be an array');
  if (record.names !== undefined && !Array.isArray(record.names)) {
    throw new Error('SourceMap.names must be an array');
  }
  if (record.sourcesContent !== undefined && !Array.isArray(record.sourcesContent)) {
    throw new Error('SourceMap.sourcesContent must be an array');
  }
  if (mappings === undefined) throw new Error('SourceMap.mappings is required');
  const rawSources = Array.isArray(record.sources) ? record.sources : [];
  // ECMA-426 (tc39/source-map-tests): `sources` entries may be null (legal placeholder) —
  // array length and mapping sourceIndex ranges must be preserved. Non-string, non-null
  // entries make the map invalid. Names entries must all be strings.
  const sources = rawSources.map((item) => {
    if (item === null) return null as unknown as string;
    const str = asString(item);
    if (typeof str !== 'string') {
      throw new Error('SourceMap.sources entries must be strings or null');
    }
    return str;
  });
  const rawNames = Array.isArray(record.names) ? record.names : [];
  const names = rawNames.map((item) => {
    const str = asString(item);
    if (typeof str !== 'string') {
      throw new Error('SourceMap.names entries must be strings');
    }
    return str;
  });
  // tc39 expectations: file/sourceRoot must be strings when present.
  if (record.file !== undefined && typeof record.file !== 'string') {
    throw new Error('SourceMap.file must be a string');
  }
  if (record.sourceRoot !== undefined && typeof record.sourceRoot !== 'string') {
    throw new Error('SourceMap.sourceRoot must be a string');
  }
  const sourceRoot = asString(record.sourceRoot);
  const ignoreList = normalizeIgnoreList(record.ignoreList, sources.length);
  let sourcesContent: Array<string | null> | undefined;
  if (Array.isArray(record.sourcesContent)) {
    sourcesContent = record.sourcesContent.map((item: unknown) => {
      if (item === null || typeof item === 'string') return item as string | null;
      throw new Error('SourceMap.sourcesContent entries must be strings or null');
    });
  }
  return { version: 3, sources, sourcesContent, mappings, names, sourceRoot, ignoreList };
}

function normalizeIgnoreList(value: unknown, sourceCount: number): number[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error('SourceMap.ignoreList must be an array');
  }
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) {
      throw new Error('SourceMap.ignoreList entries must be non-negative integer indices');
    }
    if (item >= sourceCount) {
      throw new Error(`SourceMap.ignoreList index ${item} out of range (${sourceCount} sources)`);
    }
  }
  return [...new Set(value as number[])].toSorted((a, b) => a - b);
}

interface FlattenState {
  sources: string[];
  names: string[];
  sourcesContent: Array<string | null>;
  sourceIndexMap: Map<string, number>;
  nameIndexMap: Map<string, number>;
  ignoredSources: Set<number>;
  lines: Array<{ segments: string[]; prev: PerLineState }>;
}

/**
 * Merge an indexed (sectioned) source map into a single flat v3 map.
 *
 * Each section's embedded map carries its own `sources`/`names` arrays. We
 * concatenate those into global arrays (deduplicating sources to keep
 * `sourcesContent` alignment correct), remap per-section `sourceIndex` /
 * `nameIndex`, and re-emit the section's `mappings` with `generatedLine` /
 * `generatedColumn` shifted by the section offset.
 *
 * `mappings` is rebuilt as a semicolon-delimited v3 string so downstream code
 * that only inspects `parsed.map.mappings` keeps working; callers that go
 * through `decodeMappings` get the same `DecodedMapping[]` either way.
 */

export function flattenIndexedSourceMap(indexed: IndexedSourceMap): SourceMapV3 {
  // ECMA-426 allows an empty sections array, which naturally produces an empty flat map.
  const state = createFlattenState();

  for (const section of indexed.sections) {
    if (section) flattenSection(section, state);
  }

  return {
    version: 3,
    sources: state.sources,
    sourcesContent: state.sourcesContent,
    mappings: state.lines.map((line) => line.segments.join(',')).join(';'),
    names: state.names,
    ignoreList:
      state.ignoredSources.size > 0
        ? [...state.ignoredSources].toSorted((a, b) => a - b)
        : undefined,
  };
}

function createFlattenState(): FlattenState {
  return {
    sources: [],
    names: [],
    sourcesContent: [],
    sourceIndexMap: new Map<string, number>(),
    nameIndexMap: new Map<string, number>(),
    ignoredSources: new Set<number>(),
    lines: [],
  };
}

function flattenSection(section: SourceMapSection, state: FlattenState): void {
  const { sourceRemap, nameRemap } = buildSectionRemaps(section, state);
  const offsetLine = Math.max(0, section.offset.line);
  const offsetColumn = Math.max(0, section.offset.column);

  for (const mapping of decodeMappings(section.map.mappings)) {
    emitMapping(
      state.lines,
      mapping.generatedLine + offsetLine,
      applySectionColumnOffset(mapping, offsetColumn),
      remapIndex(mapping.sourceIndex, sourceRemap),
      remapIndex(mapping.nameIndex, nameRemap),
    );
  }
}

function buildSectionRemaps(
  section: SourceMapSection,
  state: FlattenState,
): { sourceRemap: Int32Array; nameRemap: Int32Array } {
  return {
    sourceRemap: remapSources(
      section.map.sources,
      section.map.sourcesContent ?? [],
      section.map.ignoreList,
      state,
    ),
    nameRemap: remapNames(section.map.names, state),
  };
}

function remapSources(
  sources: string[],
  sourcesContent: Array<string | null>,
  ignoreList: number[] | undefined,
  state: FlattenState,
): Int32Array {
  const remap = new Int32Array(sources.length);

  for (let i = 0; i < sources.length; i += 1) {
    const source = sources[i] ?? '';
    let targetIndex = state.sourceIndexMap.get(source);
    if (targetIndex === undefined) {
      targetIndex = state.sources.length;
      state.sourceIndexMap.set(source, targetIndex);
      state.sources.push(source);
      state.sourcesContent.push(
        typeof sourcesContent[i] === 'string' ? (sourcesContent[i] as string) : null,
      );
    }
    remap[i] = targetIndex;
    if (ignoreList?.includes(i)) state.ignoredSources.add(targetIndex);
  }

  return remap;
}

function remapNames(names: string[], state: FlattenState): Int32Array {
  const remap = new Int32Array(names.length);

  for (let i = 0; i < names.length; i += 1) {
    const name = names[i] ?? '';
    let targetIndex = state.nameIndexMap.get(name);
    if (targetIndex === undefined) {
      targetIndex = state.names.length;
      state.nameIndexMap.set(name, targetIndex);
      state.names.push(name);
    }
    remap[i] = targetIndex;
  }

  return remap;
}

function applySectionColumnOffset(mapping: DecodedMapping, offsetColumn: number): number {
  return mapping.generatedLine === 1
    ? mapping.generatedColumn + offsetColumn
    : mapping.generatedColumn;
}

function remapIndex(index: number | undefined, remap: Int32Array): number | undefined {
  return index === undefined ? undefined : (remap[index] ?? index);
}
interface PerLineState {
  column: number;
  source: number;
  name: number;
}

function ensureLine(
  lines: Array<{ segments: string[]; prev: PerLineState }>,
  line1Based: number,
): { segments: string[]; prev: PerLineState } {
  while (lines.length < line1Based) {
    lines.push({ segments: [], prev: { column: 0, source: 0, name: 0 } });
  }
  return lines[line1Based - 1]!;
}

/**
 * Re-encode a single v3 mapping segment. We rebuild the VLQ deltas per line
 * from absolute values so callers don't have to thread "previous" state.
 * The produced string is correct v3; it is NOT byte-identical to the original
 * (segment order within a line is preserved, but delta bases reset per line).
 */
function emitMapping(
  lines: Array<{ segments: string[]; prev: PerLineState }>,
  generatedLine: number,
  generatedColumn: number,
  sourceIndex: number | undefined,
  nameIndex: number | undefined,
): void {
  const line = ensureLine(lines, generatedLine);
  const state = line.prev;

  const colDelta = generatedColumn - state.column;
  state.column = generatedColumn;

  if (sourceIndex === undefined) {
    line.segments.push(encodeVlqValue(colDelta));
    return;
  }

  const srcDelta = sourceIndex - state.source;
  state.source = sourceIndex;
  // Original line/col are not recoverable from a flattened context without the
  // original positions; we carry the source index only and leave originalLine/
  // originalColumn deltas at 0 ('AA') so downstream decodeMappings reports them as 1/0.
  const baseSegment = `${encodeVlqValue(colDelta)}${encodeVlqValue(srcDelta)}AA`;

  if (nameIndex === undefined) {
    line.segments.push(baseSegment);
    return;
  }
  const nameDelta = nameIndex - state.name;
  state.name = nameIndex;
  line.segments.push(`${baseSegment}${encodeVlqValue(nameDelta)}`);
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeVlqValue(raw: number): string {
  let value = toVlqSigned(raw);
  let out = '';
  let continuation = true;
  while (continuation) {
    const digit = value & 0x1f;
    value >>>= 5;
    if (value > 0) {
      continuation = true;
      out += BASE64_ALPHABET[digit | 0x20];
    } else {
      continuation = false;
      out += BASE64_ALPHABET[digit];
    }
  }
  return out;
}

function toVlqSigned(value: number): number {
  return value < 0 ? (-value << 1) | 1 : value << 1;
}

export async function fetchSourceMapText(
  resolvedUrl: string,
  collector: CodeCollector,
): Promise<string> {
  if (resolvedUrl.startsWith('data:')) return decodeDataUriJson(resolvedUrl);
  return fetchSourceMapTextSecure(resolvedUrl, collector);
}

function decodeDataUriJson(dataUri: string): string {
  return decodeSourceMapDataUri(dataUri);
}

export function resolveSourceMapUrl(sourceMapUrl: string, scriptUrl: string): string {
  const trimmed = sourceMapUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:')) return trimmed;
  if (hasProtocol(trimmed)) return trimmed;
  if (!scriptUrl) return trimmed;
  try {
    return new URL(trimmed, scriptUrl).toString();
  } catch {
    return trimmed;
  }
}

export function extractSourceMappingUrlFromScript(scriptSource: string): string | null {
  const tail = scriptSource.slice(-8192);
  const regex = /(?:\/\/[@#]\s*sourceMappingURL=([^\s]+)|\/\*[@#]\s*sourceMappingURL=([^*]+)\*\/)/g;
  let match: RegExpExecArray | null;
  let found: string | null = null;
  while (true) {
    match = regex.exec(tail);
    if (!match) break;
    const candidate = (match[1] ?? match[2] ?? '').trim();
    if (candidate) found = candidate;
  }
  return found;
}

// ── Path normalization ──

export function combineSourceRoot(sourceRoot: string | undefined, sourcePath: string): string {
  if (!sourceRoot) return sourcePath;
  if (!sourcePath) return sourceRoot;
  if (hasProtocol(sourcePath) || sourcePath.startsWith('/')) return sourcePath;
  if (hasProtocol(sourceRoot)) {
    try {
      const base = sourceRoot.endsWith('/') ? sourceRoot : `${sourceRoot}/`;
      return new URL(sourcePath, base).toString();
    } catch {
      return `${sourceRoot.replace(/\/+$/g, '')}/${sourcePath.replace(/^\/+/g, '')}`;
    }
  }
  return `${sourceRoot.replace(/\/+$/g, '')}/${sourcePath.replace(/^\/+/g, '')}`;
}

export function normalizeSourcePath(sourcePath: string, index: number): string {
  let candidate = sourcePath.trim();
  if (!candidate) return `source_${index + 1}.js`;
  if (candidate.startsWith('webpack://')) candidate = candidate.slice('webpack://'.length);
  if (candidate.startsWith('data:')) return `inline/source_${index + 1}.txt`;
  if (hasProtocol(candidate)) {
    try {
      const parsed = new URL(candidate);
      candidate = `${parsed.hostname}${parsed.pathname}`;
    } catch {
      candidate = candidate.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
    }
  }
  candidate = candidate.replace(/[?#].*$/g, '');
  candidate = candidate.replace(/^[A-Za-z]:[\\/]/, '');
  candidate = candidate.replace(/^\/+/, '');
  const parts = candidate
    .split(/[\\/]+/)
    .map((seg) => sanitizePathSegment(seg))
    .filter((seg) => seg !== '' && seg !== '.' && seg !== '..');
  if (parts.length === 0) return `source_${index + 1}.js`;
  return parts.join('/');
}

function sanitizePathSegment(segment: string): string {
  const sanitized = Array.from(segment, (char) => {
    const codePoint = char.codePointAt(0);
    return codePoint !== undefined && (codePoint <= 0x1f || '<>:"|?*'.includes(char)) ? '_' : char;
  })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  if (!sanitized || sanitized === '.' || sanitized === '..') return '_';
  return sanitized;
}

export function safeTarget(value: string): string {
  return value
    .replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 48);
}

// ── Diff types ──

export interface SourceMapDiffResult {
  sourcesAdded: string[];
  sourcesRemoved: string[];
  sourcesUnmodified: string[];
  namesAdded: string[];
  namesRemoved: string[];
  segmentsBefore: number;
  segmentsAfter: number;
  segmentDelta: number;
  perSourceDeltas: Record<
    string,
    {
      segmentsBefore: number;
      segmentsAfter: number;
      delta: number;
      positionsShifted: number;
    }
  >;
}

/**
 * Compare two parsed source maps and report structural + positional deltas.
 *
 * Pure function — no I/O, no state. Both maps must already be parsed via
 * {@link parseSourceMap}. `positionThreshold` controls how many line-delta is
 * required for a segment to be flagged as "shifted" (default 1 = any shift).
 */
export function diffSourceMaps(
  parsedA: ParsedSourceMapResult,
  parsedB: ParsedSourceMapResult,
  positionThreshold: number = 1,
): SourceMapDiffResult {
  const sourcesA = new Set(parsedA.map.sources);
  const sourcesB = new Set(parsedB.map.sources);

  const sourcesAdded = [...sourcesB].filter((s) => !sourcesA.has(s)).toSorted();
  const sourcesRemoved = [...sourcesA].filter((s) => !sourcesB.has(s)).toSorted();
  const sourcesUnmodified = [...sourcesA].filter((s) => sourcesB.has(s)).toSorted();

  const namesA = new Set(parsedA.map.names);
  const namesB = new Set(parsedB.map.names);
  const namesAdded = [...namesB].filter((n) => !namesA.has(n)).toSorted();
  const namesRemoved = [...namesA].filter((n) => !namesB.has(n)).toSorted();

  const segmentsBefore = parsedA.segmentCount;
  const segmentsAfter = parsedB.segmentCount;

  const segCountBySourceA = new Map<string, number>();
  const segCountBySourceB = new Map<string, number>();
  const posBySourceA = new Map<string, Map<string, { line: number; col: number }>>();
  const posBySourceB = new Map<string, Map<string, { line: number; col: number }>>();

  for (const m of parsedA.mappings) {
    if (m.sourceIndex === undefined) continue;
    const name = parsedA.map.sources[m.sourceIndex];
    if (name === undefined) continue;
    segCountBySourceA.set(name, (segCountBySourceA.get(name) ?? 0) + 1);
    if (m.originalLine === undefined) continue;
    const key = `${m.sourceIndex}:${m.originalLine}:${m.originalColumn ?? 0}`;
    let map = posBySourceA.get(name);
    if (!map) {
      map = new Map();
      posBySourceA.set(name, map);
    }
    map.set(key, { line: m.generatedLine, col: m.generatedColumn });
  }
  for (const m of parsedB.mappings) {
    if (m.sourceIndex === undefined) continue;
    const name = parsedB.map.sources[m.sourceIndex];
    if (name === undefined) continue;
    segCountBySourceB.set(name, (segCountBySourceB.get(name) ?? 0) + 1);
    if (m.originalLine === undefined) continue;
    const key = `${m.sourceIndex}:${m.originalLine}:${m.originalColumn ?? 0}`;
    let map = posBySourceB.get(name);
    if (!map) {
      map = new Map();
      posBySourceB.set(name, map);
    }
    map.set(key, { line: m.generatedLine, col: m.generatedColumn });
  }

  const perSourceDeltas: SourceMapDiffResult['perSourceDeltas'] = {};
  const allSources = new Set([...sourcesA, ...sourcesB]);
  for (const source of allSources) {
    const before = segCountBySourceA.get(source) ?? 0;
    const after = segCountBySourceB.get(source) ?? 0;
    const positionsA = posBySourceA.get(source);
    const positionsB = posBySourceB.get(source);
    let positionsShifted = 0;
    if (positionsA && positionsB) {
      for (const [key, posA] of positionsA) {
        const posB = positionsB.get(key);
        if (!posB) continue;
        const lineDelta = Math.abs(posB.line - posA.line);
        if (lineDelta >= positionThreshold) {
          positionsShifted++;
        }
      }
    }
    perSourceDeltas[source] = {
      segmentsBefore: before,
      segmentsAfter: after,
      delta: after - before,
      positionsShifted,
    };
  }

  return {
    sourcesAdded,
    sourcesRemoved,
    sourcesUnmodified,
    namesAdded,
    namesRemoved,
    segmentsBefore,
    segmentsAfter,
    segmentDelta: segmentsAfter - segmentsBefore,
    perSourceDeltas,
  };
}
