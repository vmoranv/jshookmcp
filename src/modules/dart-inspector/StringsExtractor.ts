/**
 * StringsExtractor — extract and categorize readable strings from a Dart
 * AOT shared library (libapp.so) or any binary.
 *
 * Implementation notes:
 *  - Stream-reads the file in chunks of `maxChunkBytes` (default
 *    `DART_MAX_CHUNK_BYTES`).
 *  - Each new chunk is prefixed with a trailing slice of the previous
 *    chunk (length = `DART_CHUNK_OVERLAP_BYTES`) so strings that straddle
 *    a chunk boundary are still detected.
 *  - ASCII scanner emits any printable run of length ≥ `minLength`.
 *  - UTF-16LE scanner emits any printable run where every second byte is
 *    0x00 and the visible byte sits inside the printable ASCII range.
 *  - All occurrences of the same `(value, encoding)` pair are merged into
 *    a single {@link ExtractedString} with a sorted, deduplicated
 *    `offsets[]`. When the count would exceed `maxOffsetsPerString` the
 *    array is truncated and `truncated: true` is set.
 *  - Results are categorized by {@link mergeRules}(DEFAULT_RULES,
 *    customRules, ruleMode) → {@link categorize}.
 *
 * @see openspec/changes/add-dart-strings-extract/design.md §3.2 §5
 */

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { basename } from 'node:path';

import {
  DART_CHUNK_OVERLAP_BYTES,
  DART_DEFAULT_ENCODING,
  DART_MAX_CHUNK_BYTES,
  DART_MAX_EXTRACT_DURATION_MS,
  DART_MAX_OFFSETS_PER_STRING,
  DART_MIN_LENGTH,
  DART_PRINTABLE_ASCII_MAX,
  DART_PRINTABLE_ASCII_MIN,
  DART_SNAPSHOT_MAX_FILE_BYTES,
} from '@src/constants';
import { ToolError } from '@errors/ToolError';

import { DEFAULT_RULES, categorize, mergeRules } from './classifiers';
import type { CategoryRule, ExtractOptions, ExtractedString, ExtractedStrings } from './types';

type EncodingMode = 'ascii' | 'utf16le' | 'both';

interface Hit {
  value: string;
  offset: number;
  encoding: 'ascii' | 'utf16le';
}

/**
 * Map key = `${encoding}\x00${value}`. The NUL is a separator that cannot
 * appear inside our printable runs, so it cleanly disambiguates the
 * encoding while still letting us key by raw string content.
 */
function keyOf(encoding: 'ascii' | 'utf16le', value: string): string {
  return `${encoding}\u0000${value}`;
}

/** Hard cap on unique extracted strings retained in `merged` to prevent Map OOM on large binaries. */
export const DART_MAX_UNIQUE_STRINGS = 100_000;

const MIN_CHUNK_BYTES = 256;

interface ResolvedExtractConfig {
  minLength: number;
  includeRaw: boolean;
  includeOffsets: boolean;
  encoding: EncodingMode;
  maxChunkBytes: number;
  overlapBytes: number;
  maxOffsetsPerString: number;
  maxUniqueStrings: number;
  rules: readonly CategoryRule[];
  windowStart: number;
  windowEnd: number;
  scanStride: number;
  regexTimeoutMs: number | undefined;
}

async function statFileWithinLimit(filePath: string): Promise<number> {
  if (!filePath || filePath.length === 0) {
    throw new ToolError('VALIDATION', 'filePath must be a non-empty string');
  }

  let fileSize: number;
  try {
    fileSize = (await stat(filePath)).size;
  } catch (cause) {
    throw new ToolError('NOT_FOUND', `File not found: ${filePath}`, {
      details: { filePath },
      cause: cause as Error,
    });
  }

  if (fileSize > DART_SNAPSHOT_MAX_FILE_BYTES) {
    throw new ToolError(
      'PERMISSION',
      `File ${filePath} exceeds DART_SNAPSHOT_MAX_FILE_BYTES (${fileSize} > ${DART_SNAPSHOT_MAX_FILE_BYTES})`,
      { details: { filePath, fileSize, limit: DART_SNAPSHOT_MAX_FILE_BYTES } },
    );
  }

  return fileSize;
}

/**
 * Validate and normalize `scanWindow` and `scanStride` bounds, rejecting `NaN`
 * or non-finite numeric values that would otherwise bypass `<` / `<=` checks.
 *
 * @param opts - Caller-supplied string extraction options.
 * @returns Validated window start, window end, and stride.
 */
function resolveScanBounds(opts: ExtractOptions): {
  windowStart: number;
  windowEnd: number;
  scanStride: number;
} {
  const windowStart = opts.scanWindow?.start ?? 0;
  const rawWindowEnd = opts.scanWindow?.end;
  const windowEnd = rawWindowEnd ?? Number.POSITIVE_INFINITY;
  const invalidEnd = rawWindowEnd !== undefined && !Number.isFinite(rawWindowEnd);
  if (
    !Number.isFinite(windowStart) ||
    invalidEnd ||
    windowStart < 0 ||
    windowEnd < 0 ||
    windowEnd <= windowStart
  ) {
    throw new ToolError(
      'VALIDATION',
      `scanWindow must satisfy 0 <= start < end (got start=${windowStart}, end=${rawWindowEnd ?? 'Infinity'})`,
    );
  }
  const scanStride = opts.scanStride ?? 1;
  if (!Number.isInteger(scanStride) || scanStride < 1) {
    throw new ToolError(
      'VALIDATION',
      `scanStride must be a positive integer (got ${opts.scanStride})`,
    );
  }
  return { windowStart, windowEnd, scanStride };
}

/**
 * Validate and resolve all extraction options, enforcing 2-byte even overlap
 * alignment so UTF-16LE scanning never shifts byte-pair parity across chunks.
 *
 * @param defaultRules - Base category rules configured on the extractor.
 * @param opts - Caller-supplied string extraction options.
 * @returns Fully normalized extraction configuration.
 */
function resolveExtractConfig(
  defaultRules: readonly CategoryRule[],
  opts: ExtractOptions,
): ResolvedExtractConfig {
  const minLength = opts.minLength ?? DART_MIN_LENGTH;
  if (!Number.isInteger(minLength) || minLength < 1) {
    throw new ToolError(
      'VALIDATION',
      `minLength must be a positive integer (got ${opts.minLength})`,
    );
  }

  const rawMaxChunkBytes = opts.maxChunkBytes ?? DART_MAX_CHUNK_BYTES;
  if (!Number.isInteger(rawMaxChunkBytes) || rawMaxChunkBytes < 1) {
    throw new ToolError(
      'VALIDATION',
      `maxChunkBytes must be a positive integer (got ${opts.maxChunkBytes})`,
    );
  }

  const maxOffsetsPerString = opts.maxOffsetsPerString ?? DART_MAX_OFFSETS_PER_STRING;
  if (!Number.isInteger(maxOffsetsPerString) || maxOffsetsPerString < 0) {
    throw new ToolError(
      'VALIDATION',
      `maxOffsetsPerString must be a non-negative integer (got ${opts.maxOffsetsPerString})`,
    );
  }

  const maxUniqueStrings = opts.maxUniqueStrings ?? DART_MAX_UNIQUE_STRINGS;
  if (!Number.isInteger(maxUniqueStrings) || maxUniqueStrings < 1) {
    throw new ToolError(
      'VALIDATION',
      `maxUniqueStrings must be a positive integer (got ${opts.maxUniqueStrings})`,
    );
  }

  const includeRaw = opts.includeRaw ?? false;
  const includeOffsets = opts.includeOffsets ?? true;
  const encoding: EncodingMode = (opts.encoding ?? DART_DEFAULT_ENCODING) as EncodingMode;
  const maxChunkBytes = Math.max(rawMaxChunkBytes, MIN_CHUNK_BYTES);
  const rawOverlap = Math.min(DART_CHUNK_OVERLAP_BYTES, maxChunkBytes - 1);
  const overlapBytes = rawOverlap - (rawOverlap % 2);
  const rules = mergeRules(defaultRules, opts.customRules, opts.ruleMode ?? 'append');
  const bounds = resolveScanBounds(opts);

  return {
    minLength,
    includeRaw,
    includeOffsets,
    encoding,
    maxChunkBytes,
    overlapBytes,
    maxOffsetsPerString,
    maxUniqueStrings,
    rules,
    ...bounds,
    regexTimeoutMs: opts.regexTimeoutMs,
  };
}

async function scanFileHits(
  filePath: string,
  config: ResolvedExtractConfig,
  recordHit: (hit: Hit) => void,
): Promise<void> {
  // Stream-read with overlap so cross-boundary strings are still detected.
  const stream = createReadStream(filePath, { highWaterMark: config.maxChunkBytes });
  // `Buffer.alloc(0)` infers `Buffer<ArrayBuffer>` but `subarray()` returns
  // the wider `Buffer<ArrayBufferLike>` — widen the slot so reassignment
  // type-checks under `strict`.
  let pending: Buffer = Buffer.alloc(0);
  let pendingStart = 0;
  let nextChunkAbsolute = 0;

  // Documented per-call budget (was dead code): a huge input must not be
  // able to stream for hours. Checked once per chunk, so the overshoot is
  // at most one chunk of scanning work.
  const startedAt = performance.now();
  for await (const chunk of stream) {
    if (performance.now() - startedAt > DART_MAX_EXTRACT_DURATION_MS) {
      stream.destroy();
      throw new ToolError(
        'TIMEOUT',
        `dart_strings_extract exceeded DART_MAX_EXTRACT_DURATION_MS (${DART_MAX_EXTRACT_DURATION_MS}ms)`,
        { details: { filePath, limit: DART_MAX_EXTRACT_DURATION_MS } },
      );
    }
    const chunkBuf = chunk as Buffer;
    const combined = pending.length === 0 ? chunkBuf : Buffer.concat([pending, chunkBuf]);

    if (config.encoding === 'ascii' || config.encoding === 'both') {
      for (const hit of scanAscii(combined, pendingStart, config.minLength)) recordHit(hit);
    }
    if (config.encoding === 'utf16le' || config.encoding === 'both') {
      for (const hit of scanUtf16le(combined, pendingStart, config.minLength)) recordHit(hit);
    }

    // Keep the trailing `overlapBytes` as the next iteration's prefix, preserving
    // 2-byte even alignment on `pendingStart` for UTF-16LE pair scanning and copying
    // into a standalone Buffer so the previous chunk buffer can be garbage-collected.
    nextChunkAbsolute += chunkBuf.length;
    let keep = Math.min(combined.length, config.overlapBytes);
    if ((nextChunkAbsolute - keep) % 2 !== 0) {
      keep = keep > 0 ? keep - 1 : 0;
    }
    pending = Buffer.from(combined.subarray(combined.length - keep));
    pendingStart = nextChunkAbsolute - keep;
  }
}

function buildExtractedItems(
  merged: Map<string, ExtractedString>,
  includeOffsets: boolean,
): ExtractedString[] {
  const items: ExtractedString[] = [];
  for (const entry of merged.values()) {
    // Ensure ascending order (defensive — insertSortedUnique should already
    // keep it sorted but we re-sort to be safe against future refactors).
    entry.offsets.sort((a, b) => a - b);
    if (!includeOffsets) {
      const stripped: ExtractedString = {
        value: entry.value,
        encoding: entry.encoding,
        offsets: [],
      };
      if (entry.truncated) stripped.truncated = true;
      // Remove the offsets field entirely (callers asked for a slimmer payload).
      delete (stripped as { offsets?: number[] }).offsets;
      items.push(stripped);
    } else {
      items.push(entry);
    }
  }
  return items;
}

export class StringsExtractor {
  private readonly defaultRules: readonly CategoryRule[];
  constructor(defaultRules: readonly CategoryRule[] = DEFAULT_RULES) {
    this.defaultRules = defaultRules;
  }

  async extractFromFile(filePath: string, opts: ExtractOptions = {}): Promise<ExtractedStrings> {
    // Surface a clear NOT_FOUND before we try to open the stream and enforce
    // the same input ceiling the other snapshot readers enforce: without it a
    // multi-GiB input streams indefinitely regardless of the chunk size.
    await statFileWithinLimit(filePath);
    const config = resolveExtractConfig(this.defaultRules, opts);
    const isOffsetEligible = (offset: number): boolean =>
      offset >= config.windowStart && offset < config.windowEnd && offset % config.scanStride === 0;

    const merged = new Map<string, ExtractedString>();
    const seenOffsetsByKey = new Map<string, Set<number>>();

    const recordHit = (hit: Hit) => {
      if (!isOffsetEligible(hit.offset)) return;
      const k = keyOf(hit.encoding, hit.value);
      const existing = merged.get(k);
      if (!existing) {
        if (merged.size >= config.maxUniqueStrings) return;
        const seen = new Set<number>();
        seenOffsetsByKey.set(k, seen);
        if (config.maxOffsetsPerString > 0) {
          seen.add(hit.offset);
          merged.set(k, {
            value: hit.value,
            offsets: [hit.offset],
            encoding: hit.encoding,
          });
        } else {
          merged.set(k, {
            value: hit.value,
            offsets: [],
            encoding: hit.encoding,
            truncated: true,
          });
        }
        return;
      }
      const seen = seenOffsetsByKey.get(k);
      if (seen?.has(hit.offset)) return;
      if (existing.offsets.length < config.maxOffsetsPerString) {
        seen?.add(hit.offset);
        // Insert keeping ascending order. Since we may receive offsets out of
        // order (rare but possible across chunk reflow), use binary insert.
        insertSortedUnique(existing.offsets, hit.offset);
      } else if (!existing.truncated) {
        // Cap the dedupe Set together with `offsets`: the offsets we no longer
        // record are also the ones we no longer need to remember, so a
        // pathological binary with millions of repeats of one string cannot
        // grow `seenOffsets` without bound.
        existing.truncated = true;
      }
    };

    await scanFileHits(filePath, config, recordHit);
    const items = buildExtractedItems(merged, config.includeOffsets);

    return categorize(
      items,
      config.rules,
      config.includeRaw,
      config.regexTimeoutMs,
      basename(filePath),
    );
  }
}

/* ── Scanners ─────────────────────────────────────────────────────── */

function* scanAscii(buf: Buffer, baseOffset: number, minLength: number): Generator<Hit> {
  const lo = DART_PRINTABLE_ASCII_MIN;
  const hi = DART_PRINTABLE_ASCII_MAX;
  let start = -1;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i] as number;
    const printable = b >= lo && b <= hi;
    if (printable) {
      if (start === -1) start = i;
      continue;
    }
    if (start !== -1) {
      const length = i - start;
      if (length >= minLength) {
        yield {
          value: buf.toString('ascii', start, i),
          offset: baseOffset + start,
          encoding: 'ascii',
        };
      }
      start = -1;
    }
  }
  if (start !== -1) {
    const length = buf.length - start;
    if (length >= minLength) {
      yield {
        value: buf.toString('ascii', start, buf.length),
        offset: baseOffset + start,
        encoding: 'ascii',
      };
    }
  }
}

function* scanUtf16le(buf: Buffer, baseOffset: number, minLength: number): Generator<Hit> {
  const lo = DART_PRINTABLE_ASCII_MIN;
  const hi = DART_PRINTABLE_ASCII_MAX;
  let start = -1;
  // Iterate over byte pairs (little-endian: byte0 = low, byte1 = high).
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const low = buf[i] as number;
    const high = buf[i + 1] as number;
    const printable = high === 0x00 && low >= lo && low <= hi;
    if (printable) {
      if (start === -1) start = i;
      continue;
    }
    if (start !== -1) {
      const length = (i - start) / 2;
      if (length >= minLength) {
        yield {
          value: buf.toString('utf16le', start, i),
          offset: baseOffset + start,
          encoding: 'utf16le',
        };
      }
      start = -1;
    }
  }
  if (start !== -1) {
    const end = buf.length - (buf.length % 2);
    const length = (end - start) / 2;
    if (length >= minLength) {
      yield {
        value: buf.toString('utf16le', start, end),
        offset: baseOffset + start,
        encoding: 'utf16le',
      };
    }
  }
}

/* ── Helpers ──────────────────────────────────────────────────────── */

function insertSortedUnique(sorted: number[], value: number): void {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const at = sorted[mid] as number;
    if (at === value) return; // already present
    if (at < value) lo = mid + 1;
    else hi = mid;
  }
  sorted.splice(lo, 0, value);
}
