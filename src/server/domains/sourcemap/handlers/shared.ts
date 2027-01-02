/**
 * Shared types, constants, and utility functions for sourcemap domain.
 */

import type { CodeCollector } from '@server/domains/shared/modules/collector';

export type JsonRecord = Record<string, unknown>;

export interface TextToolResponse {
  content: Array<{ type: 'text'; text: string }>;
}

export interface CdpSessionLike {
  send(method: string, params?: JsonRecord): Promise<unknown>;
  on?(event: string, listener: (params: unknown) => void): void;
  off?(event: string, listener: (params: unknown) => void): void;
  detach?(): Promise<void>;
}

export interface SourceMapV3 {
  version: 3;
  sources: string[];
  sourcesContent?: Array<string | null>;
  mappings: string;
  names: string[];
  sourceRoot?: string;
  /** Source indices marked as third-party or otherwise ignored by the producer. */
  ignoreList?: number[];
}

/**
 * An indexed source map (v3 `sections` form), produced by webpack code-splitting,
 * Rollup, and Closure Compiler. Each section pins an embedded v3 map at a
 * generated (line, column) offset. `flattenIndexedSourceMap` merges sections into
 * a single flat v3 map with offset-remapped mappings.
 */
export interface SourceMapSection {
  offset: { line: number; column: number };
  map: SourceMapV3;
}

export interface IndexedSourceMap {
  version: 3;
  file?: string;
  sections: SourceMapSection[];
}

export function isIndexedSourceMap(value: unknown): value is IndexedSourceMap {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as JsonRecord;
  return record['version'] === 3 && Array.isArray(record['sections']);
}

export interface DecodedMapping {
  generatedLine: number;
  generatedColumn: number;
  sourceIndex?: number;
  originalLine?: number;
  originalColumn?: number;
  nameIndex?: number;
}

export interface ParsedSourceMapResult {
  resolvedUrl: string;
  map: SourceMapV3;
  mappings: DecodedMapping[];
  mappingsCount: number;
  segmentCount: number;
}

export interface DiscoverItem {
  scriptUrl: string;
  sourceMapUrl: string;
  isInline: boolean;
  scriptId: string;
}

export interface MutableDiscoverItem extends DiscoverItem {}

export interface ExtensionTarget {
  targetId: string;
  extensionId: string;
  name: string;
  type: 'service_worker' | 'background_page';
  url: string;
}

export interface SourcemapSharedState {
  collector: CodeCollector;
}

const VlqConstant = {
  BASE_SHIFT: 5,
  BASE: 1 << 5, // 1 << BASE_SHIFT
  BASE_MASK: (1 << 5) - 1, // BASE - 1
  CONTINUATION_BIT: 1 << 5, // BASE
} as const;

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_DECODE_LUT = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
  BASE64_DECODE_LUT[BASE64_ALPHABET.charCodeAt(i)] = i;
}

const CHAR_SEMICOLON = 59; // ';'
const CHAR_COMMA = 44; // ','
const MAX_BITWISE_VLQ_SHIFT = 30;
const MAX_INT31 = 0x7fff_ffff;

// ── VLQ decoding ──

function fromVlqSigned(value: number): number {
  if (value <= MAX_INT31) {
    const shifted = value >>> 1;
    return (value & 1) === 1 ? -shifted : shifted;
  }
  // Arithmetic fallback past 31 bits so TC39 32-bit boundary values survive.
  const isNegative = value % 2 === 1;
  const shifted = (value - (isNegative ? 1 : 0)) / 2;
  return isNegative ? -shifted : shifted;
}

function extractSegmentForError(mappings: string, segStart: number): string {
  let end = segStart;
  while (end < mappings.length) {
    const ch = mappings.charCodeAt(end);
    if (ch === CHAR_SEMICOLON || ch === CHAR_COMMA) break;
    end += 1;
  }
  return mappings.slice(segStart, end);
}

/**
 * Decode a single VLQ-encoded segment string into signed integers using an
 * `Int8Array(128)` lookup table.
 *
 * @param segment - Raw Base64-VLQ segment without delimiters.
 * @returns Decoded signed integer fields.
 */
export function decodeVlqSegment(segment: string): number[] {
  const values: number[] = [];
  const len = segment.length;
  let index = 0;
  while (index < len) {
    let result = 0;
    let shift = 0;
    let continuation = true;
    while (continuation) {
      if (index >= len) throw new Error(`Unexpected end of VLQ segment: "${segment}"`);
      const code = segment.charCodeAt(index);
      index += 1;
      const digit = code < 128 ? (BASE64_DECODE_LUT[code] ?? -1) : -1;
      if (digit < 0) {
        throw new Error(
          `Invalid VLQ base64 char "${segment.charAt(index - 1)}" in segment "${segment}"`,
        );
      }
      continuation = (digit & VlqConstant.CONTINUATION_BIT) !== 0;
      const digitValue = digit & VlqConstant.BASE_MASK;
      result += shift < MAX_BITWISE_VLQ_SHIFT ? digitValue << shift : digitValue * 2 ** shift;
      shift += VlqConstant.BASE_SHIFT;
    }
    values.push(fromVlqSigned(result));
  }
  return values;
}

/**
 * Decode a single VLQ-encoded segment string into unsigned integers using an
 * `Int8Array(128)` lookup table.
 *
 * @param segment - Raw Base64-VLQ segment without delimiters.
 * @returns Decoded unsigned integer fields.
 */
export function decodeVlqSegmentUnsigned(segment: string): number[] {
  const values: number[] = [];
  const len = segment.length;
  let index = 0;
  while (index < len) {
    let result = 0;
    let shift = 0;
    let continuation = true;
    while (continuation) {
      if (index >= len) throw new Error(`Unexpected end of VLQ segment: "${segment}"`);
      const code = segment.charCodeAt(index);
      index += 1;
      const digit = code < 128 ? (BASE64_DECODE_LUT[code] ?? -1) : -1;
      if (digit < 0) {
        throw new Error(
          `Invalid VLQ base64 char "${segment.charAt(index - 1)}" in segment "${segment}"`,
        );
      }
      continuation = (digit & VlqConstant.CONTINUATION_BIT) !== 0;
      const digitValue = digit & VlqConstant.BASE_MASK;
      result += digitValue << shift;
      shift += VlqConstant.BASE_SHIFT;
    }
    values.push(result);
  }
  return values;
}

interface RunningMappingState {
  source: number;
  originalLine: number;
  originalColumn: number;
  name: number;
}

function mappingValidationError(
  mappings: string,
  segStart: number,
  segEnd: number,
  lineIndex: number,
  reason: string,
): Error {
  return new Error(
    `invalid mappings segment "${mappings.slice(segStart, segEnd)}" on generated line ${lineIndex + 1}: ${reason}`,
  );
}

/**
 * Decode one delimiter-terminated VLQ segment at `segStart` directly into the
 * reusable `fields` scratch buffer with zero substring or array allocations.
 */
export function decodeSegmentAtCursor(
  mappings: string,
  segStart: number,
  len: number,
  fields: Float64Array,
): { end: number; count: number } {
  let pos = segStart;
  let count = 0;
  while (pos < len) {
    const peek = mappings.charCodeAt(pos);
    if (peek === CHAR_SEMICOLON || peek === CHAR_COMMA) break;

    let result = 0;
    let shift = 0;
    let continuation = true;
    while (continuation) {
      if (pos >= len) {
        throw new Error(`Unexpected end of VLQ segment: "${mappings.slice(segStart, pos)}"`);
      }
      const code = mappings.charCodeAt(pos);
      if (code === CHAR_SEMICOLON || code === CHAR_COMMA) {
        throw new Error(`Unexpected end of VLQ segment: "${mappings.slice(segStart, pos)}"`);
      }
      pos += 1;
      const digit = code < 128 ? (BASE64_DECODE_LUT[code] ?? -1) : -1;
      if (digit < 0) {
        throw new Error(
          `Invalid VLQ base64 char "${mappings.charAt(pos - 1)}" in segment "${extractSegmentForError(mappings, segStart)}"`,
        );
      }
      continuation = (digit & VlqConstant.CONTINUATION_BIT) !== 0;
      const digitValue = digit & VlqConstant.BASE_MASK;
      result += shift < MAX_BITWISE_VLQ_SHIFT ? digitValue << shift : digitValue * 2 ** shift;
      shift += VlqConstant.BASE_SHIFT;
    }
    if (count < 5) {
      fields[count] = fromVlqSigned(result);
    }
    count += 1;
  }
  return { end: pos, count };
}

/**
 * ECMA-426 conformance (tc39/source-map-tests) validation for one decoded segment:
 * absolute positions must never go negative, segment field count must be 1/4/5, and
 * the running deltas are folded into `state`.
 */
function buildValidatedMappingFromFields(
  mappings: string,
  segStart: number,
  segEnd: number,
  lineIndex: number,
  generatedColumn: number,
  fields: Float64Array,
  fieldCount: number,
  state: RunningMappingState,
): DecodedMapping {
  if (generatedColumn < 0) {
    throw mappingValidationError(
      mappings,
      segStart,
      segEnd,
      lineIndex,
      `generated column ${generatedColumn} is negative`,
    );
  }
  if (fieldCount === 2 || fieldCount === 3) {
    throw mappingValidationError(
      mappings,
      segStart,
      segEnd,
      lineIndex,
      `${fieldCount} fields (must be 1, 4, or 5)`,
    );
  }
  const generatedLine = lineIndex + 1;
  if (fieldCount < 4) {
    return { generatedLine, generatedColumn };
  }
  state.source += fields[1]!;
  state.originalLine += fields[2]!;
  state.originalColumn += fields[3]!;
  if (state.source < 0 || state.originalLine < 0 || state.originalColumn < 0) {
    throw mappingValidationError(
      mappings,
      segStart,
      segEnd,
      lineIndex,
      'negative source/line/column after delta decoding',
    );
  }
  if (fieldCount >= 5) {
    state.name += fields[4]!;
    if (state.name < 0) {
      throw mappingValidationError(
        mappings,
        segStart,
        segEnd,
        lineIndex,
        `name index ${state.name} is negative`,
      );
    }
    return {
      generatedLine,
      generatedColumn,
      sourceIndex: state.source,
      originalLine: state.originalLine + 1,
      originalColumn: state.originalColumn,
      nameIndex: state.name,
    };
  }
  return {
    generatedLine,
    generatedColumn,
    sourceIndex: state.source,
    originalLine: state.originalLine + 1,
    originalColumn: state.originalColumn,
  };
}

/**
 * Decode a SourceMap v3 `mappings` string in a single zero-split cursor pass
 * and return both the decoded segments and the count of non-empty generated lines.
 *
 * @param mappings - Raw SourceMap v3 VLQ mappings string.
 * @returns Decoded mapping list and distinct mapped generated-line count.
 */
export function decodeMappingsWithStats(mappings: string): {
  mappings: DecodedMapping[];
  mappingsCount: number;
} {
  if (!mappings) return { mappings: [], mappingsCount: 0 };
  const decoded: DecodedMapping[] = [];
  const running: RunningMappingState = { source: 0, originalLine: 0, originalColumn: 0, name: 0 };
  const fields = new Float64Array(5);
  const len = mappings.length;
  let pos = 0;
  let lineIndex = 0;
  let generatedColumn = 0;
  let lineHasSegment = false;
  let mappingsCount = 0;

  while (pos < len) {
    const ch = mappings.charCodeAt(pos);
    if (ch === CHAR_SEMICOLON) {
      lineIndex += 1;
      generatedColumn = 0;
      lineHasSegment = false;
      pos += 1;
      continue;
    }
    if (ch === CHAR_COMMA) {
      pos += 1;
      continue;
    }
    const segStart = pos;
    const { end, count } = decodeSegmentAtCursor(mappings, segStart, len, fields);
    pos = end;
    if (count === 0) continue;
    generatedColumn += fields[0]!;
    decoded.push(
      buildValidatedMappingFromFields(
        mappings,
        segStart,
        end,
        lineIndex,
        generatedColumn,
        fields,
        count,
        running,
      ),
    );
    if (!lineHasSegment) {
      lineHasSegment = true;
      mappingsCount += 1;
    }
  }
  return { mappings: decoded, mappingsCount };
}

/**
 * Decode a SourceMap v3 `mappings` string into validated `DecodedMapping` records.
 *
 * @param mappings - Raw SourceMap v3 VLQ mappings string.
 * @returns Validated list of decoded mappings.
 */
export function decodeMappings(mappings: string): DecodedMapping[] {
  return decodeMappingsWithStats(mappings).mappings;
}

export function countMappingsStats(mappings: string): {
  mappingsCount: number;
  segmentCount: number;
} {
  if (!mappings) return { mappingsCount: 0, segmentCount: 0 };
  let mappingsCount = 0;
  let segmentCount = 0;
  let inNonEmptyLine = false;
  for (let i = 0; i < mappings.length; i++) {
    const ch = mappings.charCodeAt(i);
    if (ch === CHAR_SEMICOLON) {
      if (inNonEmptyLine) mappingsCount++;
      inNonEmptyLine = false;
    } else if (ch === CHAR_COMMA) {
      segmentCount++;
    } else if (!inNonEmptyLine) {
      inNonEmptyLine = true;
      segmentCount++;
    }
  }
  if (inNonEmptyLine) mappingsCount++;
  return { mappingsCount, segmentCount };
}

// ── Response helpers ──

export function json(payload: unknown): TextToolResponse {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

export function fail(tool: string, error: unknown): TextToolResponse {
  const message = error instanceof Error ? error.message : String(error);
  return json({ success: false, tool, error: message });
}

// ── Type helpers ──

export function asRecord(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null ? (value as JsonRecord) : {};
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function hasProtocol(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value);
}

export function parseBooleanArg(value: unknown, defaultValue: boolean): boolean {
  return typeof value === 'boolean' ? value : defaultValue;
}

export function requiredStringArg(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0)
    throw new Error(`${fieldName} is required`);
  return value.trim();
}

export function optionalStringArg(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function safeDetach(session: CdpSessionLike): Promise<void> {
  if (!session.detach) return;
  try {
    await session.detach();
  } catch {
    /* ignore */
  }
}

export async function trySend(
  session: CdpSessionLike,
  method: string,
  params?: JsonRecord,
): Promise<void> {
  try {
    await session.send(method, params);
  } catch {
    /* ignore */
  }
}

export async function delay(ms: number): Promise<void> {
  await new Promise<void>((r) => setTimeout(() => r(), ms));
}
