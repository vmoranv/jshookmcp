/**
 * `v8_heap_analyze_contexts`: rank closure contexts by captured fields that no
 * live closure can read anymore (the upstream
 * `analyze_heapsnapshot_contexts` capability).
 *
 * The heavy lifting lives in `HeapContextAnalyzer`; this handler validates the
 * source/range/page arguments, flattens the per-scope contexts into a globally
 * ranked list, and formats names for single-line JSON output.
 */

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
import {
  parseByteSizeRange,
  readMaxNameLength,
  resolveHeapSnapshotId,
  truncateName,
  type ByteSizeRange,
} from './heap-args';
import { getSnapshot } from './heap-snapshot';

const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 100;

interface RankedContext {
  scope: ScopeAnalysis;
  context: ContextAnalysis;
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
  if (!hasFile && !hasSnapshot) {
    throw new ToolError('VALIDATION', 'Provide one of filePath or snapshotId');
  }
  return {
    ...(hasFile ? { filePath } : {}),
    ...(hasSnapshot ? { snapshotId } : {}),
  };
}

function loadCachedSnapshotText(snapshotId: string): string {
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
  return text;
}

/** Truncate, then escape line breaks for single-line JSON rendering. */
function formatName(value: string, maxLength: number): string {
  return truncateName(value, maxLength).replaceAll('\r', '\\r').replaceAll('\n', '\\n');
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

  // snapshotId wins when both are supplied; a filePath-only call imports the
  // file into the shared cache through the common resolver.
  const snapshotId = await resolveHeapSnapshotId(args);
  const text = loadCachedSnapshotText(snapshotId);
  const label: Record<string, string> =
    sourceArgs.snapshotId !== undefined
      ? { snapshotId }
      : { filePath: resolve(sourceArgs.filePath ?? ''), snapshotId };

  let analyzer: HeapContextAnalyzer;
  try {
    analyzer = new HeapContextAnalyzer(text);
  } catch (error) {
    throw new ToolError(
      'VALIDATION',
      `Not a usable V8 heap snapshot: ${error instanceof Error ? error.message : String(error)}`,
      {
        details: label,
        cause: error instanceof Error ? error : undefined,
      },
    );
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
    ...label,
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
