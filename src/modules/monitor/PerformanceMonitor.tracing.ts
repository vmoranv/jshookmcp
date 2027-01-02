import type { Page } from 'rebrowser-puppeteer-core';
import type { CodeCollector } from '@modules/collector/CodeCollector';
import { PrerequisiteError } from '@errors/PrerequisiteError';
import { logger } from '@utils/logger';
import { cdpLimit } from '@utils/concurrency';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { resolveArtifactPath } from '@utils/artifacts';
import { getSafeOutputRoots } from '@utils/outputPaths';
import { writeOutputFile } from '@utils/safeOutput';
import { countTraceEvents } from './PerformanceMonitor.types';

/** Default cap on saved trace size; larger traces are truncated with a warning. */
const DEFAULT_MAX_TRACE_SIZE_MB = 500;

const gzipAsync = promisify(gzip);

export interface TraceStopResult {
  artifactPath?: string;
  eventCount: number;
  sizeBytes: number;
  truncated?: boolean;
  originalSizeBytes?: number;
  compressed?: boolean;
  contentEncoding?: 'gzip';
  uncompressedSizeBytes?: number;
}

export async function startTracing(
  collector: CodeCollector,
  tracingEnabled: boolean,
  options?: { categories?: string[]; screenshots?: boolean },
): Promise<{ tracingEnabled: true; tracingPage: Page }> {
  return cdpLimit(async () => {
    if (tracingEnabled) {
      throw new Error('Tracing already in progress. Call stopTracing() first.');
    }

    const page = await collector.getActivePage();
    const categories = options?.categories ?? [
      '-*',
      'devtools.timeline',
      'v8.execute',
      'disabled-by-default-devtools.timeline',
      'disabled-by-default-devtools.timeline.frame',
      'toplevel',
      'blink.console',
      'blink.user_timing',
      'latencyInfo',
      ...(options?.screenshots ? ['disabled-by-default-devtools.screenshot'] : []),
    ];

    await page.tracing.start({
      categories,
      screenshots: options?.screenshots,
    });

    logger.info('Performance tracing started', { categories: categories.length });
    return { tracingEnabled: true, tracingPage: page };
  });
}

export async function stopTracing(
  collector: CodeCollector,
  tracingPage: Page | null,
  tracingEnabled: boolean,
  options?: {
    artifactPath?: string;
    maxSizeMB?: number;
  },
): Promise<TraceStopResult> {
  return cdpLimit(async () => {
    if (!tracingEnabled) {
      throw new PrerequisiteError('Tracing not in progress. Call startTracing() first.');
    }

    const page = tracingPage ?? (await collector.getActivePage());
    let rawBuffer: Buffer;
    try {
      const stopped = await page.tracing.stop();
      rawBuffer = stopped
        ? Buffer.isBuffer(stopped)
          ? stopped
          : Buffer.from(stopped.buffer, stopped.byteOffset, stopped.byteLength)
        : Buffer.alloc(0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to stop performance tracing: ${msg}`, { cause: err });
    }

    // Cap trace size: toString + regex scan on a multi-GB trace multiplies
    // memory ~3x; oversized traces are truncated and written as raw Buffer.
    const maxSizeMB = options?.maxSizeMB ?? DEFAULT_MAX_TRACE_SIZE_MB;
    const limitBytes = maxSizeMB * 1024 * 1024;
    const oversized = rawBuffer.length > limitBytes;
    const outBuffer = oversized ? rawBuffer.subarray(0, limitBytes) : rawBuffer;
    if (oversized) {
      logger.warn(
        `Trace is ${rawBuffer.length} bytes, exceeding maxSizeMB=${maxSizeMB}; ` +
          `truncated to ${limitBytes} bytes`,
      );
    }

    // Counting markers is much cheaper than materializing a large trace JSON object.
    const eventCount = countTraceEvents(outBuffer);
    const uncompressedSizeBytes = outBuffer.length;

    // A `.gz` artifact path means gzip-compress the trace; every other path
    // writes the UTF-8 Buffer directly to avoid redundant 500 MB string allocation
    // and V8 ERR_STRING_TOO_LONG crashes.
    const compressed = Boolean(options?.artifactPath?.toLowerCase().endsWith('.gz'));
    let writtenContent: Buffer = outBuffer;
    let sizeBytes = uncompressedSizeBytes;
    if (compressed) {
      writtenContent = await gzipAsync(outBuffer);
      sizeBytes = writtenContent.length;
    }

    // Save to artifact file
    let savedPath: string | undefined;
    if (options?.artifactPath) {
      savedPath = await writeOutputFile(options.artifactPath, writtenContent, {
        allowedRoots: getSafeOutputRoots(),
        allowedRootsDescription: 'project root or system temp directory',
      });
    } else {
      const { absolutePath, displayPath } = await resolveArtifactPath({
        category: 'traces',
        toolName: 'performance-trace',
        ext: 'json',
      });
      await writeFile(absolutePath, outBuffer);
      savedPath = displayPath;
    }

    logger.success('Performance trace saved', {
      eventCount,
      sizeBytes,
      path: savedPath,
      ...(compressed ? { compressed: true, contentEncoding: 'gzip' } : {}),
      ...(oversized ? { truncated: true, originalSizeBytes: rawBuffer.length } : {}),
    });

    return {
      artifactPath: savedPath,
      eventCount,
      sizeBytes,
      ...(compressed
        ? { compressed: true, contentEncoding: 'gzip' as const, uncompressedSizeBytes }
        : {}),
      ...(oversized ? { truncated: true, originalSizeBytes: rawBuffer.length } : {}),
    };
  });
}
