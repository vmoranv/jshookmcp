/**
 * External heap-snapshot import and in-memory cache release.
 *
 * `import` loads a `.heapsnapshot` produced elsewhere (Chrome DevTools, Node.js,
 * a previous `v8_heap_snapshot_export`) into the same snapshot cache the capture
 * path uses, so every other heap tool accepts the returned snapshotId without
 * any CDP session. The file is read in place — it is never copied into
 * artifacts/ and must remain readable only for the duration of the call.
 *
 * `release` is the parity equivalent of DevTools' close_heapsnapshot: it evicts
 * the parsed snapshot from memory and leaves any persisted artifact on disk.
 */

import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { ToolError } from '@errors/ToolError';
import type { HeapSnapshotParser as HeapSnapshotParserType } from '@modules/v8-inspector/HeapSnapshotParser';
import { argString, argStringRequired } from '@server/domains/shared/parse-args';
import type { ToolArgs } from '@server/types';
import { cacheHeapParser } from './heap-parser-cache';
import {
  enforceDefaultSnapshotCacheRetention,
  evictFileSnapshotsById,
  getSnapshotCache,
  storeSnapshot,
} from './heap-snapshot';

/** Upper bound on imported snapshot size (512 MiB). */
const MAX_IMPORT_BYTES = 512 * 1024 * 1024;

const MAX_IMPORT_LABEL = '512 MB';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Parse the imported chunks once so invalid input is rejected before caching it. */
async function parseSnapshotChunks(chunks: string[]): Promise<HeapSnapshotParserType> {
  // Literal dynamic import is deliberate: the parser + dominator builder are
  // heavy and must stay out of the boot path, matching every other heap handler.
  const { HeapSnapshotParser } = await import('@modules/v8-inspector/HeapSnapshotParser');
  const parser = new HeapSnapshotParser();
  try {
    parser.feedChunk(chunks);
    // `nodeCount` forces parsing; feedChunk already parses eagerly, so this is
    // the format verdict: malformed JSON/NDJSON throws or yields zero nodes.
    if (parser.nodeCount === 0) {
      throw new ToolError(
        'VALIDATION',
        'File is not a usable V8 heap snapshot: no nodes could be parsed',
      );
    }
  } catch (error) {
    if (error instanceof ToolError) {
      throw error;
    }
    throw new ToolError(
      'VALIDATION',
      `File is not a valid V8 heap snapshot: ${errorMessage(error)}`,
      {
        cause: error instanceof Error ? error : undefined,
      },
    );
  }
  return parser;
}

/**
 * Import an external `.heapsnapshot` into the in-memory snapshot cache.
 *
 * Accepts the standard single-JSON-document format (Chrome DevTools / Node.js
 * `--heapsnapshot`) as well as the NDJSON line format, matching the parser's
 * own detection. Returns the generated (or caller-supplied) snapshotId.
 */
export async function handleHeapSnapshotImport(args: ToolArgs): Promise<Record<string, unknown>> {
  const filePathArg = argStringRequired(args, 'filePath').trim();
  if (filePathArg.length === 0) {
    throw new ToolError('VALIDATION', 'filePath must be a non-empty path', {
      details: { filePath: '' },
    });
  }

  const requestedId = argString(args, 'snapshotId');
  if (typeof requestedId === 'string' && requestedId.trim().length === 0) {
    throw new ToolError('VALIDATION', 'snapshotId must be a non-empty string when provided');
  }

  const absolutePath = resolve(filePathArg);

  let fileSize: number;
  try {
    const fileStat = await stat(absolutePath);
    if (!fileStat.isFile()) {
      throw new ToolError(
        'NOT_FOUND',
        `Heap snapshot path is not a regular file: ${absolutePath}`,
        {
          details: { filePath: absolutePath },
        },
      );
    }
    fileSize = fileStat.size;
  } catch (error) {
    if (error instanceof ToolError) {
      throw error;
    }
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      throw new ToolError('NOT_FOUND', `Heap snapshot file not found: ${absolutePath}`, {
        details: { filePath: absolutePath, cause: errorMessage(error) },
        cause: error instanceof Error ? error : undefined,
      });
    }
    throw new ToolError('VALIDATION', `Cannot access heap snapshot file: ${errorMessage(error)}`, {
      details: { filePath: absolutePath },
      cause: error instanceof Error ? error : undefined,
    });
  }

  if (fileSize === 0) {
    throw new ToolError('VALIDATION', `Heap snapshot file is empty: ${absolutePath}`, {
      details: { filePath: absolutePath, sizeBytes: 0 },
    });
  }
  if (fileSize > MAX_IMPORT_BYTES) {
    throw new ToolError(
      'VALIDATION',
      `Heap snapshot file is too large: ${fileSize} bytes exceeds the ${MAX_IMPORT_LABEL} import limit`,
      { details: { filePath: absolutePath, sizeBytes: fileSize, maxBytes: MAX_IMPORT_BYTES } },
    );
  }

  let text: string;
  try {
    text = await readFile(absolutePath, 'utf8');
  } catch (error) {
    throw new ToolError('VALIDATION', `Cannot read heap snapshot file: ${errorMessage(error)}`, {
      details: { filePath: absolutePath },
      cause: error instanceof Error ? error : undefined,
    });
  }

  // A stray UTF-8 BOM would defeat the parser's "starts with {" detection.
  const content = text.replace(/^\uFEFF/, '');

  // Both supported formats are JSON-derived and start with an object brace
  // (a standard snapshot is one JSON document; NDJSON starts with a record).
  const head = content.trimStart();
  if (!head.startsWith('{')) {
    throw new ToolError(
      'VALIDATION',
      'File is not a V8 heap snapshot: expected a JSON object ({...) or NDJSON records',
      { details: { filePath: absolutePath, preview: head.slice(0, 40) } },
    );
  }

  const chunks = [content];
  const parser = await parseSnapshotChunks(chunks);
  const nodeCount = parser.nodeCount;

  const cache = getSnapshotCache();
  let snapshotId = typeof requestedId === 'string' ? requestedId.trim() : '';
  if (snapshotId.length === 0) {
    const base = `heap-import-${Date.now().toString(36)}`;
    snapshotId = base;
    for (let suffix = 1; cache.has(snapshotId); suffix += 1) {
      snapshotId = `${base}-${suffix}`;
    }
  }

  storeSnapshot({
    id: snapshotId,
    chunks,
    capturedAt: new Date().toISOString(),
    sizeBytes: Buffer.byteLength(content, 'utf8'),
    simulated: false,
  });
  cacheHeapParser(chunks, parser);
  const evicted = enforceDefaultSnapshotCacheRetention();

  return {
    snapshotId,
    nodeCount,
    filePath: absolutePath,
    persisted: false,
    ...(evicted.length > 0 ? { evicted } : {}),
  };
}

/**
 * Evict a snapshot from the in-memory cache only. Persisted artifacts (if any)
 * are untouched, so `v8_heap_snapshot_export`/`list` can still resolve them.
 */
export async function handleHeapSnapshotRelease(args: ToolArgs): Promise<Record<string, unknown>> {
  const snapshotId = argStringRequired(args, 'snapshotId').trim();
  if (snapshotId.length === 0) {
    throw new ToolError('VALIDATION', 'snapshotId must be a non-empty string');
  }

  const released = getSnapshotCache().delete(snapshotId);
  evictFileSnapshotsById(snapshotId);
  return { snapshotId, released };
}
