/**
 * Shared argument parsing for the heap-snapshot analysis tools.
 *
 * Three concerns live here so every heap tool behaves identically:
 *  - snapshot source resolution: `snapshotId` (cache) or `filePath` (loaded
 *    once per file revision and cached under a generated id; `snapshotId` wins
 *    when both are supplied),
 *  - chrome-devtools-mcp-compatible byte-size ranges (`10KB`, `1MB-2MB`,
 *    `-1MB`, `1MB-`) and `maxNameLength` truncation,
 *  - `pageIdx`/`pageSize` windowing with the legacy `offset`/`limit` aliases.
 */

import type { Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { ToolError } from '@errors/ToolError';
import { argEnum, argNumber } from '@server/domains/shared/parse-args';
import type { ToolArgs } from '@server/types';
import type { ParsedEdge, ParsedNode } from '@modules/v8-inspector/HeapSnapshotParser';
import { applyHeapFilter, HEAP_FILTER_NAMES, type HeapFilterName } from './heap-filters';
import { handleHeapSnapshotImport } from './heap-import';
import { getSnapshot } from './heap-snapshot';

/** Upper bound on snapshot files loaded through the filePath alias (512 MiB). */
const MAX_HEAP_SNAPSHOT_BYTES = 512 * 1024 * 1024;
/** Default cap on name/value lengths in responses (matches chrome-devtools-mcp). */
const DEFAULT_MAX_NAME_LENGTH = 100;

const BYTE_UNITS: Readonly<Record<string, number>> = {
  b: 1,
  kb: 1024,
  kib: 1024,
  mb: 1024 * 1024,
  mib: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  gib: 1024 * 1024 * 1024,
};

const BYTE_SIZE_PATTERN = /^(\d+(?:\.\d+)?)\s*(b|kib|kb|mib|mb|gib|gb)?$/i;

/** A parsed inclusive byte-size range; `max` is absent for open-ended ranges. */
export interface ByteSizeRange {
  min: number;
  max?: number;
}

export interface PageWindow {
  limit: number;
  offset: number;
  pageIdx: number;
  pageSize: number;
}

/** Parse a byte-size token like `10KB`, `1.5MB`, or `512`. */
function parseByteSize(raw: string, argument: string): number {
  const match = BYTE_SIZE_PATTERN.exec(raw.trim());
  if (!match) {
    throw new ToolError(
      'VALIDATION',
      `Invalid ${argument} byte size "${raw}". Expected a number with an optional B/KB/MB/GB unit.`,
      { details: { argument, value: raw } },
    );
  }
  const value = Number(match[1]);
  const multiplier = BYTE_UNITS[(match[2] ?? 'b').toLowerCase()] ?? 1;
  if (!Number.isFinite(value) || value < 0) {
    throw new ToolError('VALIDATION', `Invalid ${argument} byte size "${raw}".`, {
      details: { argument, value: raw },
    });
  }
  return Math.round(value * multiplier);
}

/**
 * Parse a byte-size range: `10KB` (minimum), `1MB-2MB` (inclusive), `-1MB`
 * (maximum only), `1MB-` (minimum only). A single value is a minimum, matching
 * chrome-devtools-mcp's `byteSizeRangeSchema`.
 */
export function parseByteSizeRange(raw: string, argument = 'retainedSize'): ByteSizeRange {
  const text = raw.trim();
  if (text.length === 0) {
    throw new ToolError('VALIDATION', `${argument} must not be empty when provided`, {
      details: { argument, value: raw },
    });
  }
  const dash = text.indexOf('-');
  if (dash < 0) {
    return { min: parseByteSize(text, argument) };
  }
  if (text.indexOf('-', dash + 1) >= 0) {
    throw new ToolError(
      'VALIDATION',
      `Invalid ${argument} range "${raw}". Use "10KB", "1MB-2MB", "-1MB", or "1MB-".`,
      { details: { argument, value: raw } },
    );
  }
  const left = text.slice(0, dash).trim();
  const right = text.slice(dash + 1).trim();
  if (left.length === 0 && right.length === 0) {
    throw new ToolError('VALIDATION', `Invalid ${argument} range "${raw}".`, {
      details: { argument, value: raw },
    });
  }
  const min = left.length > 0 ? parseByteSize(left, argument) : 0;
  const max = right.length > 0 ? parseByteSize(right, argument) : undefined;
  if (max !== undefined && min > max) {
    throw new ToolError(
      'VALIDATION',
      `Invalid ${argument} range "${raw}": minimum ${min} exceeds maximum ${max}.`,
      { details: { argument, value: raw, min, max } },
    );
  }
  return max !== undefined ? { min, max } : { min };
}

/** True when `value` falls inside the inclusive range. */
export function sizeInRange(value: number, range: ByteSizeRange): boolean {
  return value >= range.min && (range.max === undefined || value <= range.max);
}

/**
 * Read a byte-size range argument. Returns `undefined` when absent/non-string
 * and throws VALIDATION when a non-string value is supplied.
 */
export function readByteSizeRange(args: ToolArgs, key: string): ByteSizeRange | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new ToolError('VALIDATION', `${key} must be a string such as "10KB" or "1MB-2MB"`, {
      details: { [key]: raw },
    });
  }
  return parseByteSizeRange(raw, key);
}

/** Truncate a name to `maxLength` characters, appending an ellipsis. */
export function truncateName(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}…`;
}

/** Read `maxNameLength` (default 100, must be an integer >= 1). */
export function readMaxNameLength(args: ToolArgs, fallback = DEFAULT_MAX_NAME_LENGTH): number {
  const value = args['maxNameLength'];
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ToolError('VALIDATION', 'maxNameLength must be an integer >= 1', {
      details: { maxNameLength: value },
    });
  }
  return value;
}

function positiveInt(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 1) {
    return undefined;
  }
  return Math.trunc(value);
}

function nonNegativeInt(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.trunc(value);
}

/**
 * Resolve a pagination window. `pageIdx`/`pageSize` take precedence over
 * `offset`/`limit`; `pageIdx` alone pages by the resolved page size, matching
 * the pre-existing `v8_heap_snapshot_edges` behavior. Invalid values fall back
 * to the previous defaults rather than failing the query.
 */
export function readPageWindow(
  args: ToolArgs,
  fallbackLimit: number,
  maxLimit: number,
): PageWindow {
  const pageSize = positiveInt(argNumber(args, 'pageSize'));
  const limitArg = positiveInt(argNumber(args, 'limit'));
  const limit = Math.min(pageSize ?? limitArg ?? fallbackLimit, maxLimit);
  const pageIdx = nonNegativeInt(argNumber(args, 'pageIdx')) ?? 0;
  const offsetArg = nonNegativeInt(argNumber(args, 'offset'));
  const offset = pageIdx > 0 ? pageIdx * limit : (offsetArg ?? 0);
  return { limit, offset, pageIdx, pageSize: limit };
}

interface FileSnapshotEntry {
  /** `<mtimeMs>:<size>` — a changed file forces a re-import. */
  key: string;
  snapshotId: string;
}

const fileSnapshotCache = new Map<string, FileSnapshotEntry>();
let fileSnapshotSequence = 0;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/**
 * Load a `.heapsnapshot` into the shared snapshot cache via the existing import
 * path and return its snapshot id. Repeat calls for an unchanged file reuse the
 * cached snapshot instead of re-reading and re-parsing it.
 */
async function importSnapshotFile(absolutePath: string): Promise<string> {
  let fileStat: Stats;
  try {
    fileStat = await stat(absolutePath);
  } catch (error) {
    if (isEnoent(error)) {
      throw new ToolError('NOT_FOUND', `Heap snapshot file not found: ${absolutePath}`, {
        details: { filePath: absolutePath },
        cause: error instanceof Error ? error : undefined,
      });
    }
    throw new ToolError('VALIDATION', `Cannot access heap snapshot file: ${errorMessage(error)}`, {
      details: { filePath: absolutePath },
      cause: error instanceof Error ? error : undefined,
    });
  }

  if (!fileStat.isFile()) {
    throw new ToolError('NOT_FOUND', `Heap snapshot path is not a regular file: ${absolutePath}`, {
      details: { filePath: absolutePath },
    });
  }
  if (fileStat.size === 0) {
    throw new ToolError('VALIDATION', `Heap snapshot file is empty: ${absolutePath}`, {
      details: { filePath: absolutePath, sizeBytes: 0 },
    });
  }
  if (fileStat.size > MAX_HEAP_SNAPSHOT_BYTES) {
    throw new ToolError(
      'VALIDATION',
      `Heap snapshot file is larger than 512 MiB (${fileStat.size} bytes): ${absolutePath}`,
      {
        details: {
          filePath: absolutePath,
          sizeBytes: fileStat.size,
          maxBytes: MAX_HEAP_SNAPSHOT_BYTES,
        },
      },
    );
  }

  const key = `${Math.trunc(fileStat.mtimeMs)}:${fileStat.size}`;
  const cached = fileSnapshotCache.get(absolutePath);
  if (cached && cached.key === key && getSnapshot(cached.snapshotId)) {
    return cached.snapshotId;
  }

  const snapshotId = cached?.snapshotId ?? `heap-file-${(fileSnapshotSequence += 1)}`;
  await handleHeapSnapshotImport({ filePath: absolutePath, snapshotId });
  fileSnapshotCache.set(absolutePath, { key, snapshotId });
  return snapshotId;
}

function readNonEmptyString(args: ToolArgs, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new ToolError('VALIDATION', `${key} must be a string`, { details: { [key]: value } });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ToolError('VALIDATION', `${key} must be a non-empty string`, {
      details: { [key]: value },
    });
  }
  return trimmed;
}

/**
 * Resolve one snapshot reference from a primary id key and a filePath key.
 * The id wins when both are present; a filePath is imported and cached.
 */
export async function resolveSnapshotRef(
  args: ToolArgs,
  snapshotKey: string,
  filePathKey: string,
): Promise<string> {
  const snapshotId = readNonEmptyString(args, snapshotKey);
  if (snapshotId !== undefined) {
    return snapshotId;
  }
  const filePath = readNonEmptyString(args, filePathKey);
  if (filePath !== undefined) {
    return importSnapshotFile(resolve(filePath));
  }
  throw new ToolError(
    'VALIDATION',
    `Provide either ${snapshotKey} (cached snapshot) or ${filePathKey} (.heapsnapshot path)`,
  );
}

/** Resolve `snapshotId` or `filePath` for tools that take a single snapshot. */
export async function resolveHeapSnapshotId(args: ToolArgs): Promise<string> {
  return resolveSnapshotRef(args, 'snapshotId', 'filePath');
}

export interface ResolvedHeapFilter {
  filterName?: HeapFilterName;
  /** Node ids kept by the filter; absent when no filter was requested. */
  matchedIds?: Set<number>;
  /** False when the snapshot lacks the data a filter needs. */
  supported: boolean;
  limitations: string[];
}

/**
 * Resolve the optional `filterName`/`objectId` pair for class, details, and
 * query tools. Validates the enum and (for native-context attribution) the
 * required node id before running the best-effort traversal filter.
 */
export function resolveHeapFilter(
  args: ToolArgs,
  nodes: ParsedNode[],
  edges: ParsedEdge[],
): ResolvedHeapFilter {
  const filterName = argEnum(args, 'filterName', HEAP_FILTER_NAMES);
  if (filterName === undefined) {
    return { supported: true, limitations: [] };
  }

  const objectIdRaw = args['objectId'];
  if (
    objectIdRaw !== undefined &&
    objectIdRaw !== null &&
    (typeof objectIdRaw !== 'number' || !Number.isInteger(objectIdRaw) || objectIdRaw <= 0)
  ) {
    throw new ToolError('VALIDATION', 'objectId must be a positive integer', {
      details: { objectId: objectIdRaw },
    });
  }
  const objectId = typeof objectIdRaw === 'number' ? objectIdRaw : undefined;

  if (filterName === 'attributedToSpecificNativeContext') {
    if (objectId === undefined) {
      throw new ToolError(
        'VALIDATION',
        'objectId is required when filterName is attributedToSpecificNativeContext',
      );
    }
    if (!nodes.some((node) => node.id === objectId)) {
      throw new ToolError('NOT_FOUND', `Node ${objectId} not found in snapshot`, {
        details: { objectId },
      });
    }
  }

  const resolution = applyHeapFilter(filterName, nodes, edges, objectId);
  return {
    filterName,
    matchedIds: resolution.matchedIds,
    supported: resolution.supported,
    limitations: resolution.limitations,
  };
}
