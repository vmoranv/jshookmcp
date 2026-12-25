/**
 * sanitizeForCache — recursively replaces oversized string fields with compact
 * disk-backed placeholders BEFORE data enters the cache / a tool response.
 *
 * Motivation (issue #62): a captured network request whose `url` is an inline
 * `data:image/png;base64,...` blob can be several megabytes. Stored verbatim in
 * DetailedDataManager, any later `get_detailed_data` retrieval re-emits the full
 * base64 and overflows the LLM context window. This sanitizer intercepts such
 * fields, writes the raw bytes to `artifacts/offloaded/`, and leaves behind a
 * placeholder the LLM can still reason about:
 *
 *   { _offload: { type: 'file', path, size, mimeType?, sample } }
 *
 * Properties:
 *   - cycle-safe (WeakSet guards against circular references)
 *   - idempotent (an existing `{ _offload }` placeholder is returned untouched)
 *   - cheap for primitives / small strings (returned as-is, no allocation)
 *   - asynchronous disk write (await fs.promises.mkdir + fs.promises.writeFile)
 *     so the event loop is never frozen by a request-path offload write (a4-02/a2-02).
 *     Callers await sanitizeForCache — the placeholder still carries a fully-written
 *     file before the response is returned, only the blocking is removed.
 */

import { mkdir, writeFile, readdir, stat, rm } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { resolve, relative, isAbsolute, sep, join } from 'node:path';
import { generateShortId, getArtifactDir, getArtifactsRoot } from '@utils/artifacts';
import { ioLimit } from '@utils/concurrency';
import { getProjectRoot } from '@utils/outputPaths';
import { OFFLOAD_FIELD_SANITIZE_THRESHOLD_BYTES } from '@src/constants';
import { logger } from '@utils/logger';

/** Matches a base64 data URI prefix, capturing the MIME type. Shared across the offload pipeline. */
export const DATA_URI_RE = /^data:([a-zA-Z0-9/+.-]+);base64,/;

/** Length (chars) of the human-readable sample retained in the placeholder. */
const SAMPLE_LENGTH = 128;

/**
 * Default soft cap on the number of offloaded files kept in a single offload
 * directory. Offload writes were previously unbounded (see
 * enforceOffloadDirectoryQuota); this is the backstop the write path enforces
 * independent of the age/size retention scheduler.
 */
const OFFLOAD_MAX_FILES = 2000;

/**
 * Object keys that must never be copied when sanitizing captured data. Hostile
 * page content can carry `__proto__` / `constructor` / `prototype` as own keys
 * (via JSON.parse); assigning them onto a plain result object would pollute
 * its prototype chain. Such keys are dropped — they are never legitimate
 * payload fields for caching.
 */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

interface OffloadFilePlaceholder {
  _offload: {
    type: 'file';
    /** Project-relative path to the offloaded file (forward slashes). */
    path: string;
    /** Human-readable size of the offloaded payload. */
    size: string;
    /** MIME type, present only when the source was a data: URI. */
    mimeType?: string;
    /** Leading slice of the original string, so the LLM knows what was removed. */
    sample: string;
  };
}

export interface SanitizeOptions {
  /** Strings longer than this (chars) are offloaded. Default: constant (64KB). */
  threshold?: number;
  /** Override the directory for offloaded files (absolute). Default: artifacts/offloaded. */
  outputDir?: string;
  /**
   * When false, oversized values are replaced with a placeholder WITHOUT writing
   * a file (no `path`). Used by defensive call sites that only need to shrink the
   * payload, not preserve it. Default: true.
   */
  writeFile?: boolean;
  /**
   * Soft cap on the number of offloaded files retained in the output directory.
   * When a write would exceed it, the oldest files are pruned (see
   * enforceOffloadDirectoryQuota). Default: OFFLOAD_MAX_FILES.
   */
  maxFiles?: number;
}

/** Format a byte count as a human-readable B/KB/MB string. Shared across the offload pipeline. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Keys the offload placeholder may carry. Anything else marks a forged payload. */
const OFFLOAD_MARKER_KEYS = new Set(['type', 'path', 'size', 'mimeType', 'sample']);

function isOffloadPlaceholder(value: object): boolean {
  // Own-property check only: a polluted prototype chain must not be able to
  // make arbitrary objects look like placeholders (which would bypass the
  // idempotency guard and pass attacker data through untouched).
  if (!Object.prototype.hasOwnProperty.call(value, '_offload')) {
    return false;
  }

  // A real placeholder has no sibling fields. Hostile data can otherwise smuggle
  // an oversized/base64 sibling past the sanitizer just by carrying `_offload`.
  if (Object.keys(value).length !== 1) {
    return false;
  }

  const marker = (value as { _offload?: unknown })._offload;
  if (typeof marker !== 'object' || marker === null || Array.isArray(marker)) {
    return false;
  }

  const fields = marker as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (!OFFLOAD_MARKER_KEYS.has(key)) {
      return false;
    }
  }

  // Full shape match: only a placeholder this module (or its offloader) would
  // actually produce is trusted. `path` is '' until an async write completes.
  return (
    fields.type === 'file' &&
    typeof fields.path === 'string' &&
    typeof fields.size === 'string' &&
    typeof fields.sample === 'string' &&
    (fields.mimeType === undefined || typeof fields.mimeType === 'string')
  );
}

/** Matches offload filenames with an embedded UTC ISO timestamp prefix. */
const OFFLOAD_TIMESTAMP_PREFIX_RE = /^offload-(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})-/;

interface QuotaFlightState {
  promise: Promise<number>;
  activeExcludes: Set<string>;
  pending?: {
    maxFiles: number;
    excludes: Set<string>;
  };
}

/** Per-directory single-flight coordinator to eliminate concurrent readdir/stat storms. */
const inFlightQuotaByDir = new Map<string, QuotaFlightState>();

/**
 * Parse the embedded UTC timestamp from an offload filename (`offload-YYYY-MM-DD_HH-MM-SS-...`)
 * into epoch milliseconds so directory quota sorting avoids `fs.stat()` syscalls.
 * Returns `null` for non-matching filenames so callers fall back to bounded `stat()`.
 */
function parseOffloadTimestampMs(fileName: string): number | null {
  const match = OFFLOAD_TIMESTAMP_PREFIX_RE.exec(fileName);
  if (!match) return null;
  const ms = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  );
  return Number.isFinite(ms) ? ms : null;
}

function collectExcludePaths(
  excludePath: string | ReadonlySet<string> | undefined,
  target: Set<string>,
): void {
  if (!excludePath) return;
  if (typeof excludePath === 'string') {
    target.add(excludePath);
    return;
  }
  for (const p of excludePath) {
    target.add(p);
  }
}

async function runDirectoryQuotaSweep(
  outputDir: string,
  maxFiles: number,
  excludePaths: ReadonlySet<string>,
): Promise<number> {
  if (maxFiles <= 0) return 0;

  let entries: Dirent[];
  try {
    entries = await readdir(outputDir, { withFileTypes: true });
  } catch {
    return 0; // directory absent/unreadable — nothing to prune
  }

  const files = entries.filter((entry) => entry.isFile());
  if (files.length <= maxFiles) return 0;

  const prunable: Array<{ path: string; name: string; sortMs: number }> = [];
  const needStat: Array<{ path: string; name: string }> = [];

  for (const file of files) {
    const fullPath = join(outputDir, file.name);
    if (excludePaths.has(fullPath)) continue;
    const prefixMs = parseOffloadTimestampMs(file.name);
    if (prefixMs !== null) {
      prunable.push({ path: fullPath, name: file.name, sortMs: prefixMs });
    } else {
      needStat.push({ path: fullPath, name: file.name });
    }
  }

  if (needStat.length > 0) {
    const statResults = await Promise.all(
      needStat.map((entry) =>
        ioLimit(async () => {
          try {
            const info = await stat(entry.path);
            return { path: entry.path, name: entry.name, sortMs: info.mtimeMs };
          } catch {
            return null;
          }
        }),
      ),
    );
    for (const item of statResults) {
      if (item !== null) prunable.push(item);
    }
  }

  // Re-check excludes in case a coalesced caller added newly-written paths
  // while fallback stat() calls were awaiting.
  const eligible =
    excludePaths.size > 0 ? prunable.filter((item) => !excludePaths.has(item.path)) : prunable;

  // Oldest first; ties break lexicographically on filename.
  eligible.sort((a, b) =>
    a.sortMs !== b.sortMs ? a.sortMs - b.sortMs : a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  const excess = files.length - maxFiles;
  const victims = eligible.slice(0, Math.max(0, excess));
  if (victims.length === 0) return 0;

  // Best-effort removal bounded by ioLimit: a concurrent reader
  // (get_offloaded_data) must not turn a failed unlink into a failed offload.
  await Promise.all(
    victims.map((file) => ioLimit(() => rm(file.path, { force: true }).catch(() => {}))),
  );
  return victims.length;
}

/**
 * Enforce a soft file-count cap on an offload directory by deleting the oldest
 * files first.
 *
 * Uses single-flight deduplication per directory so concurrent offload writes
 * share one quota sweep instead of triggering `M * 2000` concurrent `fs.stat()`
 * bursts, and parses embedded UTC timestamp prefixes on offload filenames
 * before falling back to `ioLimit`-bounded `fs.stat()`.
 *
 * @returns the number of files removed by the completed sweep.
 */
export async function enforceOffloadDirectoryQuota(
  outputDir: string,
  maxFiles: number = OFFLOAD_MAX_FILES,
  excludePath?: string | ReadonlySet<string>,
): Promise<number> {
  if (maxFiles <= 0) return 0;

  const dirKey = resolve(outputDir);
  const existing = inFlightQuotaByDir.get(dirKey);
  if (existing) {
    // Protect newly-written files from the active sweep AND record a single
    // coalesced follow-up pass in case new files landed after readdir().
    collectExcludePaths(excludePath, existing.activeExcludes);
    if (!existing.pending) {
      const pendingExcludes = new Set<string>();
      collectExcludePaths(excludePath, pendingExcludes);
      existing.pending = { maxFiles, excludes: pendingExcludes };
    } else {
      existing.pending.maxFiles = Math.min(existing.pending.maxFiles, maxFiles);
      collectExcludePaths(excludePath, existing.pending.excludes);
    }
    return existing.promise;
  }

  const activeExcludes = new Set<string>();
  collectExcludePaths(excludePath, activeExcludes);

  const state: QuotaFlightState = {
    promise: Promise.resolve(0),
    activeExcludes,
  };

  state.promise = (async () => {
    let totalRemoved = 0;
    try {
      totalRemoved += await runDirectoryQuotaSweep(outputDir, maxFiles, state.activeExcludes);
      while (state.pending) {
        const next = state.pending;
        state.pending = undefined;
        totalRemoved += await runDirectoryQuotaSweep(outputDir, next.maxFiles, next.excludes);
      }
      return totalRemoved;
    } finally {
      if (inFlightQuotaByDir.get(dirKey) === state) {
        inFlightQuotaByDir.delete(dirKey);
      }
    }
  })();

  inFlightQuotaByDir.set(dirKey, state);
  return state.promise;
}

/** Write raw string bytes to artifacts/offloaded and return display + absolute paths. */
async function writeOffloadFile(
  raw: string,
  mimeType: string | undefined,
  outputDir: string,
  ensureDir: () => Promise<void>,
): Promise<{ displayPath: string; absolutePath: string }> {
  return ioLimit(async () => {
    await ensureDir();

    const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
    const ext = mimeType ? 'bin' : 'txt';
    // For a data: URI we persist the decoded bytes; otherwise the raw string.
    const dataUriMatch = mimeType ? raw.match(DATA_URI_RE) : null;
    const payload: string | Buffer = dataUriMatch
      ? Buffer.from(raw.slice(dataUriMatch[0].length), 'base64')
      : raw;

    // Exclusive create ('wx', same semantics as open with O_EXCL): a colliding
    // name fails with EEXIST instead of silently overwriting another session's
    // file (a2-08). Regenerate the UUID-derived ID once and retry.
    for (let attempt = 0; attempt < 2; attempt++) {
      const absolutePath = resolve(outputDir, `offload-${ts}-${generateShortId()}.${ext}`);
      try {
        await writeFile(absolutePath, payload, { encoding: 'utf8', flag: 'wx' });
        return {
          displayPath: relative(getProjectRoot(), absolutePath).replace(/\\/g, '/'),
          absolutePath,
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt === 0) {
          continue;
        }
        throw error;
      }
    }
    // Unreachable: the second attempt either returns or throws.
    throw new Error(`[sanitizeForCache] could not reserve a unique offload file in ${outputDir}`);
  });
}

interface BatchWriteContext {
  pendingWrites: Promise<void>[];
  writtenPaths: Set<string>;
  outputDir: string | null;
  ensureDir: () => Promise<void>;
  resolveOutputDir: () => string;
}

/** Build the compact placeholder for an oversized string, scheduling its disk write. */
function offloadString(
  value: string,
  opts: ResolvedSanitizeOptions,
  batch: BatchWriteContext,
): OffloadFilePlaceholder {
  const mimeType =
    value.charCodeAt(0) === 100 && value.startsWith('data:')
      ? value.match(DATA_URI_RE)?.[1]
      : undefined;
  const sample = value.slice(0, SAMPLE_LENGTH);

  const placeholder: OffloadFilePlaceholder = {
    _offload: {
      type: 'file',
      path: '',
      size: formatSize(Buffer.byteLength(value, 'utf8')),
      ...(mimeType ? { mimeType } : {}),
      sample,
    },
  };

  if (opts.writeFile) {
    const outputDir = batch.resolveOutputDir();
    // Fan the write out under ioLimit rather than awaiting inline: multiple
    // oversized fields write concurrently, a single field's failure only clears
    // its own path, and quota enforcement runs ONCE after the whole batch lands.
    batch.pendingWrites.push(
      writeOffloadFile(value, mimeType, outputDir, batch.ensureDir)
        .then(({ displayPath, absolutePath }) => {
          placeholder._offload.path = displayPath;
          batch.writtenPaths.add(absolutePath);
        })
        .catch((error) => {
          logger.warn(`[sanitizeForCache] Failed to offload field to disk: ${String(error)}`);
        }),
    );
  }

  return placeholder;
}

interface ResolvedSanitizeOptions {
  readonly threshold: number;
  readonly writeFile: boolean;
  readonly maxFiles: number;
}

/** True when a string should be offloaded: any data: URI, or any string over the threshold. */
function shouldOffloadString(value: string, threshold: number): boolean {
  if (value.length > threshold) return true;
  // Fast prefix check avoids running regex on 99.9%+ of normal JSON strings.
  return (
    value.length >= 13 &&
    value.charCodeAt(0) === 100 /* 'd' */ &&
    value.startsWith('data:') &&
    DATA_URI_RE.test(value)
  );
}

/**
 * Walk and sanitize an arbitrary value graph with active-stack cycle breaking
 * (`seen`) and cross-branch DAG memoization (`memo`), scheduling any required
 * disk writes into `batch`. Lazy-clones arrays and objects only when a child
 * mutates or an unsafe own key is encountered so no-offload JSON trees (such as
 * `DetailedDataManager.store()` payloads) allocate zero copies.
 */
function sanitizeValue(
  value: unknown,
  opts: ResolvedSanitizeOptions,
  seen: WeakSet<object>,
  memo: WeakMap<object, unknown>,
  batch: BatchWriteContext,
): unknown {
  if (typeof value === 'string') {
    return shouldOffloadString(value, opts.threshold) ? offloadString(value, opts, batch) : value;
  }

  if (value === null || typeof value !== 'object') {
    return value;
  }

  // Idempotent: an already-offloaded placeholder is left untouched.
  if (isOffloadPlaceholder(value)) {
    return value;
  }

  // Cycle guard (stack-scoped): break ancestor cycles immediately.
  if (seen.has(value)) {
    return value;
  }

  // Cross-branch DAG memoization: reuse already-sanitized shared subgraphs so
  // deep shared-reference DAGs run in O(V + E) instead of O(2^D) and write at
  // most one offload file per distinct shared node.
  if (memo.has(value)) {
    return memo.get(value);
  }

  seen.add(value);

  if (Array.isArray(value)) {
    let result: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const element = value[i];
      const sanitized = sanitizeValue(element, opts, seen, memo, batch);
      if (sanitized !== element) {
        if (result === null) {
          result = value.slice(0, i);
        }
        result.push(sanitized);
      } else if (result !== null) {
        result.push(element);
      }
    }
    seen.delete(value);
    const finalArray = result ?? value;
    memo.set(value, finalArray);
    return finalArray;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  let copy: Record<string, unknown> | null = null;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) {
      // An unsafe key forces a fresh copy even when nothing else mutated, so
      // the original object (with its hostile own key) is never returned as-is.
      if (copy === null) {
        copy = {};
        for (let j = 0; j < i; j++) {
          const prevKey = keys[j]!;
          copy[prevKey] = record[prevKey];
        }
      }
      continue;
    }
    const item = record[key];
    const sanitized = sanitizeValue(item, opts, seen, memo, batch);
    if (sanitized !== item) {
      if (copy === null) {
        copy = {};
        for (let j = 0; j < i; j++) {
          const prevKey = keys[j]!;
          copy[prevKey] = record[prevKey];
        }
      }
      copy[key] = sanitized;
    } else if (copy !== null) {
      copy[key] = item;
    }
  }
  seen.delete(value);
  const finalObject = copy ?? value;
  memo.set(value, finalObject);
  return finalObject;
}

/** True when `target` resolves to `base` or a directory inside it. */
function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(baseDir, targetPath);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** True when a path is absolute on this platform (incl. Windows drive letters). */
function isUserAbsolutePath(inputPath: string): boolean {
  return isAbsolute(inputPath) || /^[A-Za-z]:[\\/]/.test(inputPath) || inputPath.startsWith('\\\\');
}

function resolveSanitizeOutputDir(requestedDir: string | undefined): string {
  if (!requestedDir) {
    return getArtifactDir('offloaded');
  }
  const projectRoot = getProjectRoot();
  // Path-guard: offload files are only ever written inside the project root,
  // even when a caller supplies a custom outputDir (mirrors the guard in
  // resolveArtifactPath). A relative outputDir is resolved against the project
  // root; anything that escapes falls back to the default offload dir.
  const candidateDir = isUserAbsolutePath(requestedDir)
    ? resolve(requestedDir)
    : resolve(projectRoot, requestedDir);
  if (isInsideDir(projectRoot, candidateDir)) {
    return candidateDir;
  }
  logger.warn(
    `[sanitizeForCache] Refusing outputDir outside project root (${requestedDir}); ` +
      `falling back to default offload dir`,
  );
  return getArtifactDir('offloaded');
}

/**
 * Recursively sanitize a value for caching. Oversized strings and data: URIs are
 * replaced with disk-backed `{ _offload }` placeholders. Returns the original
 * reference unchanged when nothing needed offloading (so callers can cheaply
 * detect "no-op"). The write is asynchronous (a4-02/a2-02): callers await this
 * so the placeholder's file is fully written before the response is returned,
 * but the event loop is never blocked by a synchronous disk write.
 */
export async function sanitizeForCache<T>(data: T, options: SanitizeOptions = {}): Promise<T> {
  const opts: ResolvedSanitizeOptions = {
    threshold: options.threshold ?? OFFLOAD_FIELD_SANITIZE_THRESHOLD_BYTES,
    writeFile: options.writeFile ?? true,
    maxFiles: options.maxFiles ?? OFFLOAD_MAX_FILES,
  };
  let dirReady: Promise<void> | null = null;
  const batch: BatchWriteContext = {
    pendingWrites: [],
    writtenPaths: new Set<string>(),
    outputDir: null,
    resolveOutputDir: () => {
      if (batch.outputDir === null) {
        batch.outputDir = resolveSanitizeOutputDir(options.outputDir);
      }
      return batch.outputDir;
    },
    ensureDir: () => {
      if (!dirReady) {
        dirReady = mkdir(batch.resolveOutputDir(), { recursive: true }).then(() => undefined);
      }
      return dirReady;
    },
  };
  const result = sanitizeValue(
    data,
    opts,
    new WeakSet<object>(),
    new WeakMap<object, unknown>(),
    batch,
  ) as T;
  if (batch.pendingWrites.length > 0) {
    await Promise.all(batch.pendingWrites);
    // Enforce quota ONCE per batch after all writes settle, protecting every
    // file written by this batch from self-pruning.
    if (batch.writtenPaths.size > 0 && batch.outputDir !== null) {
      await enforceOffloadDirectoryQuota(batch.outputDir, opts.maxFiles, batch.writtenPaths);
    }
  }
  return result;
}

/** Exposed for tests / callers that need the default offload directory. */
export function getOffloadDir(): string {
  return getArtifactDir('offloaded');
}

/** Exposed for the offloaded-data retrieval tool: the artifacts root for containment checks. */
export function getOffloadRoot(): string {
  return getArtifactsRoot();
}
