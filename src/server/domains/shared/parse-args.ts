/**
 * Type-safe argument parsing utilities for MCP tool handlers.
 *
 * Replaces the pervasive `(args.x as string | undefined) ?? 'default'` pattern
 * with type-guarded functions that eliminate `as` assertions.
 */

import { ToolError } from '@errors/ToolError';

type Args = Record<string, unknown>;

// ── Primitives ──

/** Extract a string arg, returning `fallback` when absent or wrong type. */
export function argString(args: Args, key: string, fallback: string): string;
export function argString(args: Args, key: string): string | undefined;
export function argString(args: Args, key: string, fallback?: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' ? v : fallback;
}

/** Extract a number arg, returning `fallback` when absent or wrong type. */
export function argNumber(args: Args, key: string, fallback: number): number;
export function argNumber(args: Args, key: string): number | undefined;
export function argNumber(args: Args, key: string, fallback?: number): number | undefined {
  const v = args[key];
  return typeof v === 'number' ? v : fallback;
}

/**
 * Strict sibling of {@link argNumber}: like `argNumber`, but a *present* non-finite
 * number throws instead of being returned.
 *
 * `typeof v === 'number'` is deliberately NOT used as the "is a real number" test:
 * it admits `NaN` and `±Infinity`. Interpolating those into a generated page script
 * (`var MAX=NaN;`) turns the injected control into a silent no-op, so `Number.isFinite`
 * is required here. Absent / wrong-type args keep `argNumber`'s fallback semantics.
 */
export function argFiniteNumber(args: Args, key: string, fallback: number): number;
export function argFiniteNumber(args: Args, key: string): number | undefined;
export function argFiniteNumber(args: Args, key: string, fallback?: number): number | undefined {
  const v = args[key];
  if (typeof v !== 'number') return fallback;
  if (!Number.isFinite(v)) {
    throw new ToolError('VALIDATION', `Invalid ${key}: ${String(v)}. Expected a finite number.`);
  }
  return v;
}

/** Extract a boolean arg, returning `fallback` when absent or wrong type. */
export function argBool(args: Args, key: string, fallback: boolean): boolean;
export function argBool(args: Args, key: string): boolean | undefined;
export function argBool(args: Args, key: string, fallback?: boolean): boolean | undefined {
  const v = args[key];
  return typeof v === 'boolean' ? v : fallback;
}

// ── Enum / Set-constrained strings ──

/**
 * Extract a string arg that must belong to a known set.
 * Returns `fallback` if absent, throws if present but invalid.
 *
 * @example
 * ```ts
 * const SOURCES = new Set(['raw', 'file', 'request'] as const);
 * type Source = typeof SOURCES extends Set<infer T> ? T : never;
 * const source = argEnum(args, 'source', SOURCES, 'raw');
 * //    ^? 'raw' | 'file' | 'request'
 * ```
 */
export function argEnum<T extends string>(
  args: Args,
  key: string,
  allowed: ReadonlySet<T>,
  fallback: T,
): T;
export function argEnum<T extends string>(
  args: Args,
  key: string,
  allowed: ReadonlySet<T>,
): T | undefined;
export function argEnum<T extends string>(
  args: Args,
  key: string,
  allowed: ReadonlySet<T>,
  fallback?: T,
): T | undefined {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'string') return fallback;
  if (!allowed.has(v as T)) {
    throw new ToolError(
      'VALIDATION',
      `Invalid ${key}: "${v}". Expected one of: ${[...allowed].join(', ')}`,
    );
  }
  return v as T;
}

// ── Required variants ──

/** Extract a required string arg. Throws if absent. */
export function argStringRequired(args: Args, key: string): string {
  const v = args[key];
  if (typeof v !== 'string') {
    throw new ToolError('VALIDATION', `Missing required string argument: "${key}"`);
  }
  return v;
}

/** Extract a required number arg. Throws if absent. */
export function argNumberRequired(args: Args, key: string): number {
  const v = args[key];
  if (typeof v !== 'number') {
    throw new ToolError('VALIDATION', `Missing required number argument: "${key}"`);
  }
  return v;
}

// ── Complex types ──

/** Extract a string array arg. */
export function argStringArray(args: Args, key: string): string[] {
  const v = args[key];
  if (!Array.isArray(v)) return [];
  return v.filter((item): item is string => typeof item === 'string');
}

/** Extract a number array arg, keeping only finite numeric entries. */
export function argNumberArray(args: Args, key: string): number[] {
  const v = args[key];
  if (!Array.isArray(v)) return [];
  return v.filter((item): item is number => typeof item === 'number' && Number.isFinite(item));
}

/** Extract an object arg, returning `undefined` when absent or wrong type. */
export function argObject(args: Args, key: string): Record<string, unknown> | undefined {
  const v = args[key];
  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    return v as Record<string, unknown>;
  }
  return undefined;
}

/** Extract an array arg, returning `undefined` when absent or not an array. */
export function argArray(args: Args, key: string): unknown[] | undefined {
  const v = args[key];
  return Array.isArray(v) ? v : undefined;
}
