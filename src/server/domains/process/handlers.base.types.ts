/**
 * Shared types, interfaces and standalone helper functions for the process domain.
 */

import { redactCommandLineArgs } from '@utils/redaction';
import type { AuditEntry } from '@modules/process/memory/AuditTrail';

// Re-export for consumers
export type { AuditEntry };

export interface ProcessSummarySource {
  pid: number;
  name: string;
  executablePath?: string;
  /** Full command line; the only way to tell a renderer from a GPU process. */
  commandLine?: string;
  parentPid?: number;
  windowTitle?: string;
  windowHandle?: string;
  memoryUsage?: number;
}

export interface ProcessWindowSource {
  handle: string;
  title: string;
  className: string;
  processId: number;
}

export interface MemoryDiagnosticsInput {
  pid?: number;
  address?: string;
  size?: number;
  operation: string;
  error?: string;
}

export interface MemoryDiagnostics {
  permission: {
    available: boolean;
    reason?: string;
    platform: string;
  };
  process: {
    exists: boolean | null;
    pid: number | null;
    name: string | null;
  };
  address: {
    queried: boolean;
    valid: boolean | null;
    protection: string | null;
    regionStart: string | null;
    regionSize: number | null;
  };
  aslr: {
    heuristic: true;
    note: string;
  };
  recommendedActions: string[];
}

export type MemoryPatternType = 'hex' | 'int32' | 'int64' | 'float' | 'double' | 'string';
export type BinaryEncoding = 'hex' | 'base64';
export type InjectionValidationModeOverride = 'strict' | 'balanced' | 'permissive' | 'disabled';

const MEMORY_PATTERN_TYPES: Set<MemoryPatternType> = new Set([
  'hex',
  'int32',
  'int64',
  'float',
  'double',
  'string',
]);

/** Validate an arg is a positive integer PID. */
export function validatePid(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid PID: ${JSON.stringify(value)}`);
  return n;
}

/** Validate an arg is a non-empty string. */
export function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

/** Validate an arg is a positive number. */
export function requirePositiveNumber(value: unknown, name: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
}

export function parseOptionalStringArg(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`${name} must be a string`);
  }
  return value.length > 0 ? value : undefined;
}

export function normalizePatternType(value: unknown): MemoryPatternType {
  if (value === undefined || value === null || value === '') {
    return 'hex';
  }
  if (typeof value === 'string' && MEMORY_PATTERN_TYPES.has(value as MemoryPatternType)) {
    return value as MemoryPatternType;
  }
  throw new Error(`patternType must be one of: ${[...MEMORY_PATTERN_TYPES].join(', ')}`);
}

export function getOptionalPid(value: unknown): number | undefined {
  const pid = Number(value);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

export function getOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function getOptionalBinaryEncoding(value: unknown): BinaryEncoding | undefined {
  return value === 'hex' || value === 'base64' ? value : undefined;
}

export function getOptionalPositiveNumber(value: unknown): number | undefined {
  const size = Number(value);
  return Number.isFinite(size) && size > 0 ? size : undefined;
}

/** `process_find` command-line budget per process, in characters. */
const PROCESS_FIND_COMMAND_LINE_MAX = 512;

/**
 * Head-truncate a command line for list output. The Chromium `--type=` switch
 * and the executable path both live in the first few hundred characters, so a
 * cut tail loses only flag noise — but say so, rather than silently returning
 * a prefix that looks complete.
 *
 * Credentials are redacted *before* truncation: list output covers every
 * matching process, and the kept prefix is where a `--password=` sits.
 */
export function truncateCommandLine(
  value: string | undefined,
  max = PROCESS_FIND_COMMAND_LINE_MAX,
): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const safe = redactCommandLineArgs(value);
  if (safe.length <= max) return safe;
  return `${safe.slice(0, max)}…(${safe.length - max} more chars; use process_get for the full command line)`;
}

export function normalizeBinaryEncoding(
  value: unknown,
  fieldName: string,
): BinaryEncoding | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === 'hex' || value === 'base64') {
    return value;
  }
  throw new Error(`${fieldName} must be "hex" or "base64"`);
}

export function normalizeInjectionValidationMode(
  value: unknown,
  fieldName: string,
): InjectionValidationModeOverride | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    value === 'strict' ||
    value === 'balanced' ||
    value === 'permissive' ||
    value === 'disabled'
  ) {
    return value;
  }
  throw new Error(`${fieldName} must be one of: strict, balanced, permissive, disabled`);
}

export function getWriteSize(data: string, encoding: BinaryEncoding): number {
  if (encoding === 'hex') {
    const normalized = data.replace(/\s+/g, '');
    return Math.ceil(normalized.length / 2);
  }

  return Buffer.from(data, 'base64').length;
}
