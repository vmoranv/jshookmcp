/**
 * `v8_heap_analyze_contexts`: rank closure contexts by captured fields that no
 * live closure can read anymore (the upstream
 * `analyze_heapsnapshot_contexts` capability).
 *
 * The heavy lifting lives in `HeapContextAnalyzer`; this handler validates the
 * source/range/page arguments, flattens the per-scope contexts into a globally
 * ranked list, and formats names for single-line JSON output.
 */

import { readFile, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { resolve } from 'node:path';

import { ToolError } from '@errors/ToolError';
import {
  HeapContextAnalyzer,
  type ContextAnalysis,
  type ContextField,
  type ScopeAnalysis,
  type ScriptWithoutScopes,
} from '@modules/v8-inspector/HeapContextAnalyzer';
import type { ToolArgs } from '@server/types';
import { getSnapshot } from './heap-snapshot';

/** Upper bound on snapshot files read by this tool (512 MiB). */
const MAX_SNAPSHOT_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_NAME_LENGTH = 50;
const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 100;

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

interface ByteSizeRange {
  min: number;
  max?: number;
}

interface SnapshotSource {
  text: string;
  label: Record<string, string>;
}

interface RankedContext {
  scope: ScopeAnalysis;
  context: ContextAnalysis;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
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
  const unit = (match[2] ?? 'b').toLowerCase();
  const multiplier = BYTE_UNITS[unit] ?? 1;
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
 * upstream `byteSizeRangeSchema`.
 */
function parseByteSizeRange(raw: string): ByteSizeRange {
  const text = raw.trim();
  if (text.length === 0) {
    throw new ToolError('VALIDATION', 'retainedSize must not be empty when provided');
  }
  const dash = text.indexOf('-');
  if (dash < 0) {
    return { min: parseByteSize(text, 'retainedSize') };
  }
  if (text.indexOf('-', dash + 1) >= 0) {
    throw new ToolError(
      'VALIDATION',
      `Invalid retainedSize range "${raw}". Use "10KB", "1MB-2MB", "-1MB", or "1MB-".`,
      { details: { retainedSize: raw } },
    );
  }
  const left = text.slice(0, dash).trim();
  const right = text.slice(dash + 1).trim();
  if (left.length === 0 && right.length === 0) {
    throw new ToolError('VALIDATION', `Invalid retainedSize range "${raw}".`, {
      details: { retainedSize: raw },
    });
  }
  const min = left.length > 0 ? parseByteSize(left, 'retainedSize') : 0;
  const max = right.length > 0 ? parseByteSize(right, 'retainedSize') : undefined;
  if (max !== undefined && min > max) {
    throw new ToolError(
      'VALIDATION',
      `Invalid retainedSize range "${raw}": minimum ${min} exceeds maximum ${max}.`,
      { details: { retainedSize: raw, min, max } },
    );
  }
  return max !== undefined ? { min, max } : { min };
}

function readIntegerArg(args: ToolArgs, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ToolError('VALIDATION', `${key} must be an integer`, { details: { [key]: value } });
  }
  return value;
}

function readPageIdx(args: ToolArgs): number {
  const value = readIntegerArg(args, 'pageIdx');
  if (value === undefined) {
    return 0;
  }
  if (value < 0) {
    throw new ToolError('VALIDATION', 'pageIdx must be an integer >= 0', {
      details: { pageIdx: value },
    });
  }
  return value;
}

function readPageSize(args: ToolArgs): number {
  const value = readIntegerArg(args, 'pageSize');
  if (value === undefined) {
    return DEFAULT_PAGE_SIZE;
  }
  if (value < 1 || value > MAX_PAGE_SIZE) {
    throw new ToolError('VALIDATION', `pageSize must be between 1 and ${MAX_PAGE_SIZE}`, {
      details: { pageSize: value, max: MAX_PAGE_SIZE },
    });
  }
  return value;
}

function readMaxNameLength(args: ToolArgs): number {
  const value = readIntegerArg(args, 'maxNameLength');
  if (value === undefined) {
    return DEFAULT_MAX_NAME_LENGTH;
  }
  if (value < 1) {
    throw new ToolError('VALIDATION', 'maxNameLength must be an integer >= 1', {
      details: { maxNameLength: value },
    });
  }
  return value;
}

function readSnapshotSourceArgs(args: ToolArgs): {
  filePath?: string;
  snapshotId?: string;
} {
  const filePathRaw = args['filePath'];
  const snapshotIdRaw = args['snapshotId'];
  if (filePathRaw !== undefined && typeof filePathRaw !== 'string') {
    throw new ToolError('VALIDATION', 'filePath must be a string');
  }
  if (snapshotIdRaw !== undefined && typeof snapshotIdRaw !== 'string') {
    throw new ToolError('VALIDATION', 'snapshotId must be a string');
  }
  const filePath = typeof filePathRaw === 'string' ? filePathRaw.trim() : undefined;
  const snapshotId = typeof snapshotIdRaw === 'string' ? snapshotIdRaw.trim() : undefined;
  const hasFile = filePath !== undefined && filePath.length > 0;
  const hasSnapshot = snapshotId !== undefined && snapshotId.length > 0;

  if (filePathRaw !== undefined && !hasFile) {
    throw new ToolError('VALIDATION', 'filePath must be a non-empty path');
  }
  if (snapshotIdRaw !== undefined && !hasSnapshot) {
    throw new ToolError('VALIDATION', 'snapshotId must be a non-empty string');
  }
  if (hasFile && hasSnapshot) {
    throw new ToolError('VALIDATION', 'Provide exactly one of filePath or snapshotId, not both');
  }
  if (!hasFile && !hasSnapshot) {
    throw new ToolError('VALIDATION', 'Provide one of filePath or snapshotId');
  }
  return {
    ...(hasFile ? { filePath } : {}),
    ...(hasSnapshot ? { snapshotId } : {}),
  };
}

async function loadFileSnapshot(filePath: string): Promise<SnapshotSource> {
  const absolutePath = resolve(filePath);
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
  if (fileStat.size > MAX_SNAPSHOT_BYTES) {
    throw new ToolError(
      'VALIDATION',
      `Heap snapshot file is larger than 512 MiB (${fileStat.size} bytes): ${absolutePath}`,
      {
        details: { filePath: absolutePath, sizeBytes: fileStat.size, maxBytes: MAX_SNAPSHOT_BYTES },
      },
    );
  }
  try {
    const text = await readFile(absolutePath, 'utf8');
    return { text, label: { filePath: absolutePath } };
  } catch (error) {
    if (isEnoent(error)) {
      throw new ToolError('NOT_FOUND', `Heap snapshot file not found: ${absolutePath}`, {
        details: { filePath: absolutePath },
        cause: error instanceof Error ? error : undefined,
      });
    }
    throw new ToolError('VALIDATION', `Cannot read heap snapshot file: ${errorMessage(error)}`, {
      details: { filePath: absolutePath },
      cause: error instanceof Error ? error : undefined,
    });
  }
}

function loadCachedSnapshot(snapshotId: string): SnapshotSource {
  const snapshot = getSnapshot(snapshotId);
  if (!snapshot) {
    throw new ToolError('NOT_FOUND', `Snapshot ${snapshotId} not found`, {
      details: { snapshotId },
    });
  }
  if (snapshot.simulated) {
    throw new ToolError(
      'VALIDATION',
      `Snapshot ${snapshotId} is a simulated placeholder, not a real heap snapshot`,
      { details: { snapshotId } },
    );
  }
  const text = snapshot.chunks.join('');
  if (text.trim().length === 0) {
    throw new ToolError('VALIDATION', `Snapshot ${snapshotId} has no snapshot data`, {
      details: { snapshotId },
    });
  }
  return { text, label: { snapshotId } };
}

/** Truncate, then escape line breaks for single-line JSON rendering. */
function formatName(value: string, maxLength: number): string {
  const truncated = value.length <= maxLength ? value : `${value.slice(0, maxLength)}…`;
  return truncated.replaceAll('\r', '\\r').replaceAll('\n', '\\n');
}

function formatField(field: ContextField, maxNameLength: number): Record<string, unknown> {
  return {
    name: formatName(field.name, maxNameLength),
    valueNodeIndex: field.valueNodeIndex,
    valueNodeId: field.valueNodeId,
    valueName: formatName(field.valueName, maxNameLength),
    valueType: field.valueType,
    selfSize: field.selfSize,
    retainedSize: field.retainedSize,
  };
}

function formatRankedContext(
  ranked: RankedContext,
  maxNameLength: number,
): Record<string, unknown> {
  const { scope, context } = ranked;
  return {
    scopeInfoNodeId: scope.scopeInfoNodeId,
    scopeInfoNodeIndex: scope.scopeInfoNodeIndex,
    scriptNodeId: scope.scriptNodeId,
    scriptNodeIndex: scope.scriptNodeIndex,
    scriptName: formatName(scope.scriptName, maxNameLength),
    ...(scope.scopeName !== undefined
      ? { scopeName: formatName(scope.scopeName, maxNameLength) }
      : {}),
    scopeStart: scope.scopeStart,
    scopeEnd: scope.scopeEnd,
    contextFieldCount: scope.contextFieldCount,
    contextNodeId: context.contextNodeId,
    contextNodeIndex: context.contextNodeIndex,
    retainedSize: context.retainedSize,
    deadFieldsRetainedSizeSum: context.deadFieldsRetainedSizeSum,
    deadFields: context.deadFields.map((field) => formatField(field, maxNameLength)),
  };
}

function formatScriptWithoutScopes(
  script: ScriptWithoutScopes,
  maxNameLength: number,
): Record<string, unknown> {
  return {
    scriptNodeId: script.scriptNodeId,
    scriptNodeIndex: script.scriptNodeIndex,
    scriptName: formatName(script.scriptName, maxNameLength),
    contextCount: script.contextCount,
  };
}

export async function handleHeapAnalyzeContexts(args: ToolArgs): Promise<Record<string, unknown>> {
  const sourceArgs = readSnapshotSourceArgs(args);
  const retainedSizeArg = args['retainedSize'];
  if (
    retainedSizeArg !== undefined &&
    retainedSizeArg !== null &&
    typeof retainedSizeArg !== 'string'
  ) {
    throw new ToolError('VALIDATION', 'retainedSize must be a string');
  }
  const range: ByteSizeRange =
    typeof retainedSizeArg === 'string' ? parseByteSizeRange(retainedSizeArg) : { min: 0 };
  const scopeInfoNodeId = readIntegerArg(args, 'scopeInfoNodeId');
  const maxNameLength = readMaxNameLength(args);
  const pageIdx = readPageIdx(args);
  const pageSize = readPageSize(args);

  const source =
    sourceArgs.filePath !== undefined
      ? await loadFileSnapshot(sourceArgs.filePath)
      : loadCachedSnapshot(sourceArgs.snapshotId ?? '');

  let analyzer: HeapContextAnalyzer;
  try {
    analyzer = new HeapContextAnalyzer(source.text);
  } catch (error) {
    throw new ToolError('VALIDATION', `Not a usable V8 heap snapshot: ${errorMessage(error)}`, {
      details: source.label,
      cause: error instanceof Error ? error : undefined,
    });
  }
  const report = analyzer.analyze();

  const allContexts: RankedContext[] = [];
  for (const scope of report.result.scopes) {
    for (const context of scope.contexts) {
      allContexts.push({ scope, context });
    }
  }

  const matched = allContexts.filter(({ scope, context }) => {
    if (scopeInfoNodeId !== undefined && scope.scopeInfoNodeId !== scopeInfoNodeId) {
      return false;
    }
    const score = context.deadFieldsRetainedSizeSum;
    return score >= range.min && (range.max === undefined || score <= range.max);
  });
  matched.sort(
    (left, right) =>
      right.context.deadFieldsRetainedSizeSum - left.context.deadFieldsRetainedSizeSum,
  );

  const total = matched.length;
  const start = pageIdx * pageSize;
  const page = matched.slice(start, start + pageSize);
  const pages = total === 0 ? 0 : Math.ceil(total / pageSize);

  const scopeCount = report.result.scopes.length;
  const contextCount = allContexts.length;
  let totalDeadFields = 0;
  let totalDeadSize = 0;
  for (const { context } of allContexts) {
    totalDeadFields += context.deadFields.length;
    totalDeadSize += context.deadFieldsRetainedSizeSum;
  }

  const scriptsWithoutScopes = report.result.scriptsWithoutScopes.map((script) =>
    formatScriptWithoutScopes(script, maxNameLength),
  );

  return {
    ...source.label,
    summary: {
      scopeCount,
      contextCount,
      matchedContextCount: total,
      totalDeadFields,
      totalDeadSize,
    },
    pagination: {
      pageIdx,
      pageSize,
      total,
      pages,
    },
    contexts: page.map((ranked) => formatRankedContext(ranked, maxNameLength)),
    scriptsWithoutScopes,
    ...(report.limitations.length > 0 ? { limitations: report.limitations } : {}),
  };
}
