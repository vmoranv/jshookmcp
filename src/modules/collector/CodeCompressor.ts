import { gzip, gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { logger } from '@utils/logger';
import {
  CODE_COMPRESSOR_RETRY_BACKOFF_MS,
  CODE_COMPRESSOR_MIN_THRESHOLD_BYTES,
  CODE_COMPRESSOR_MAX_RECURSION_DEPTH,
} from '@src/constants/browser';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** Chunked-envelope format name used by compressStream. */
const CHUNKED_FORMAT = 'code-compressor-chunks';
/** JSON envelope marker used by compressStream to wrap per-chunk payloads. */
const CHUNKED_FORMAT_PREFIX = `{"format":"${CHUNKED_FORMAT}"`;
/** Base (ms) for the linear retry backoff: `base * attempt`. */
const RETRY_BACKOFF_BASE_MS = CODE_COMPRESSOR_RETRY_BACKOFF_MS;
/** Compression-level selection tiers (bytes). */
const LEVEL_SMALL_THRESHOLD_BYTES = 10 * 1024;
const LEVEL_MEDIUM_THRESHOLD_BYTES = 100 * 1024;
const LEVEL_LARGE_THRESHOLD_BYTES = 1024 * 1024;
/** gzip levels chosen per size tier. */
const LEVEL_SMALL = 1;
const LEVEL_MEDIUM = 6;
const LEVEL_LARGE = 9;
/** Default compression level for compress() when no tier applies. */
const DEFAULT_LEVEL = LEVEL_MEDIUM;
/** Default `shouldCompress` threshold (bytes) — content below this is kept raw. */
const COMPRESS_MIN_THRESHOLD_BYTES = CODE_COMPRESSOR_MIN_THRESHOLD_BYTES;
/** Max nesting depth for chunked payloads — guards decompress() recursion
 *  against adversarial deeply-nested `{"format":"code-compressor-chunks"}` envelopes. */
const MAX_RECURSION_DEPTH = CODE_COMPRESSOR_MAX_RECURSION_DEPTH;
/** Upper bound on chunks in one envelope (crafted payloads otherwise expand
 *  into an unbounded number of concurrent decompressions). */
const MAX_CHUNKS = 10_000;
/** Upper bound on a single gunzip output and cumulative chunked decompress output (zip-bomb guard). */
const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
/** Maximum concurrent chunk decompressions inside a single chunked envelope. */
const MAX_DECOMPRESS_CONCURRENCY = 8;
/** Marks the compressBatch passthrough fallback so decompress() can tell it
 *  apart from gzip output instead of failing every retry. */
const RAW_FALLBACK_PREFIX = 'raw:';

interface DecompressBudget {
  remainingBytes: number;
}

export interface CompressedCode {
  compressed: string;
  originalSize: number;
  compressedSize: number;
  compressionRatio: number;
  level?: number;
  chunks?: number;
  metadata?: {
    hash: string;
    timestamp: number;
    compressionTime: number;
  };
}

export interface CompressOptions {
  level?: number;
  chunkSize?: number;
  useCache?: boolean;
  maxRetries?: number;
  onProgress?: (progress: number) => void;
}

export interface BatchCompressOptions extends CompressOptions {
  concurrency?: number;
  onFileProgress?: (file: string, progress: number) => void;
}

export interface CompressionStats {
  totalCompressed: number;
  totalOriginalSize: number;
  totalCompressedSize: number;
  averageRatio: number;
  cacheHits: number;
  cacheMisses: number;
  totalTime: number;
}

interface CacheEntry {
  compressed: string;
  originalSize: number;
  compressedSize: number;
  compressionRatio: number;
  timestamp: number;
}

export class CodeCompressor {
  private readonly DEFAULT_CHUNK_SIZE = 100 * 1024;
  private readonly DEFAULT_CONCURRENCY = 5;
  private readonly DEFAULT_MAX_RETRIES = 3;
  private readonly CACHE_MAX_SIZE = 100;
  private readonly CACHE_TTL = 3600 * 1000;

  private cache: Map<string, CacheEntry> = new Map();

  private stats: CompressionStats = {
    totalCompressed: 0,
    totalOriginalSize: 0,
    totalCompressedSize: 0,
    averageRatio: 0,
    cacheHits: 0,
    cacheMisses: 0,
    totalTime: 0,
  };

  async compress(code: string, options: CompressOptions = {}): Promise<CompressedCode> {
    const startTime = Date.now();
    const level = options.level ?? DEFAULT_LEVEL;
    const useCache = options.useCache ?? true;
    const maxRetries = options.maxRetries ?? this.DEFAULT_MAX_RETRIES;

    const cacheKey = this.generateCacheKey(code, level);

    if (useCache && this.cache.has(cacheKey)) {
      const cached = this.cache.get(cacheKey)!;
      if (Date.now() - cached.timestamp < this.CACHE_TTL) {
        this.stats.cacheHits++;
        logger.debug(`Cache hit for compression (${code.length} bytes)`);
        return {
          compressed: cached.compressed,
          originalSize: cached.originalSize,
          compressedSize: cached.compressedSize,
          compressionRatio: cached.compressionRatio,
          level,
        };
      } else {
        this.cache.delete(cacheKey);
      }
    }

    this.stats.cacheMisses++;

    let lastError: Error | null = null;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const buffer = Buffer.from(code, 'utf-8');
        const compressed = await gzipAsync(buffer, { level });
        const base64 = compressed.toString('base64');

        const originalSize = buffer.length;
        const compressedSize = compressed.length;
        const compressionRatio = originalSize > 0 ? (1 - compressedSize / originalSize) * 100 : 0;
        const compressionTime = Date.now() - startTime;

        this.stats.totalCompressed++;
        this.stats.totalOriginalSize += originalSize;
        this.stats.totalCompressedSize += compressedSize;
        this.stats.averageRatio =
          this.stats.totalOriginalSize > 0
            ? (1 - this.stats.totalCompressedSize / this.stats.totalOriginalSize) * 100
            : 0;
        this.stats.totalTime += compressionTime;

        const result: CompressedCode = {
          compressed: base64,
          originalSize,
          compressedSize,
          compressionRatio,
          level,
          metadata: {
            hash: cacheKey,
            timestamp: Date.now(),
            compressionTime,
          },
        };

        if (useCache) {
          this.addToCache(cacheKey, {
            compressed: base64,
            originalSize,
            compressedSize,
            compressionRatio,
            timestamp: Date.now(),
          });
        }

        logger.debug(
          `Compressed code: ${originalSize} -> ${compressedSize} bytes (${compressionRatio.toFixed(1)}% reduction, ` +
            `level ${level}, ${compressionTime}ms)`,
        );

        return result;
      } catch (error) {
        lastError = error as Error;
        logger.warn(`Compression attempt ${attempt + 1}/${maxRetries} failed:`, error);

        if (attempt < maxRetries - 1) {
          await new Promise((resolve) =>
            setTimeout(resolve, RETRY_BACKOFF_BASE_MS * (attempt + 1)),
          );
        }
      }
    }

    logger.error('Failed to compress code after retries:', lastError);
    throw lastError || new Error('Compression failed');
  }

  /**
   * Decompress a gzip+base64, raw passthrough, or chunked envelope payload while
   * enforcing recursion depth, concurrency, and cumulative output byte budgets.
   *
   * @param compressed - Encoded payload produced by `compress`, `compressStream`, or `compressBatch`.
   * @param maxRetries - Optional retry count for single-chunk gunzip attempts.
   * @param depth - Current nesting depth for chunked envelopes.
   * @returns Decompressed UTF-8 source text.
   */
  async decompress(compressed: string, maxRetries?: number, depth = 0): Promise<string> {
    const budget: DecompressBudget = { remainingBytes: MAX_DECOMPRESSED_BYTES };
    return this.decompressWithBudget(compressed, maxRetries, depth, budget);
  }

  /**
   * Internal budget-tracked decompression supporting bounded chunk concurrency.
   *
   * @param compressed - Encoded payload string.
   * @param maxRetries - Optional retry limit.
   * @param depth - Current recursion depth.
   * @param budget - Shared remaining output byte budget across all nested chunks.
   * @returns Decompressed UTF-8 text.
   */
  private async decompressWithBudget(
    compressed: string,
    maxRetries: number | undefined,
    depth: number,
    budget: DecompressBudget,
  ): Promise<string> {
    const retries = maxRetries ?? this.DEFAULT_MAX_RETRIES;
    if (compressed.startsWith(RAW_FALLBACK_PREFIX)) {
      const decoded = Buffer.from(compressed.slice(RAW_FALLBACK_PREFIX.length), 'base64');
      this.consumeDecompressBudget(budget, decoded.length);
      return decoded.toString('utf-8');
    }

    if (compressed.startsWith(CHUNKED_FORMAT_PREFIX)) {
      return this.decompressChunkedEnvelope(compressed, retries, depth, budget);
    }

    return this.gunzipSingleChunk(compressed, retries, budget);
  }

  /**
   * Deduct `byteLength` from the shared decompression budget or throw on overflow.
   *
   * @param budget - Shared remaining byte budget.
   * @param byteLength - Decoded chunk byte length.
   * @throws {Error} When cumulative decoded bytes exceed `MAX_DECOMPRESSED_BYTES`.
   */
  private consumeDecompressBudget(budget: DecompressBudget, byteLength: number): void {
    if (byteLength > budget.remainingBytes) {
      throw new Error(`Decompressed payload exceeds max output budget ${MAX_DECOMPRESSED_BYTES}`);
    }
    budget.remainingBytes -= byteLength;
  }

  /**
   * Decompress a JSON chunked envelope with bounded worker concurrency and shared budget.
   *
   * @param compressed - JSON chunked envelope payload.
   * @param retries - Retry count per chunk.
   * @param depth - Current recursion depth.
   * @param budget - Shared remaining output byte budget.
   * @returns Joined decompressed text.
   */
  private async decompressChunkedEnvelope(
    compressed: string,
    retries: number,
    depth: number,
    budget: DecompressBudget,
  ): Promise<string> {
    try {
      if (depth >= MAX_RECURSION_DEPTH) {
        throw new Error(
          `Nested chunked payload exceeds max recursion depth ${MAX_RECURSION_DEPTH}`,
        );
      }
      const parsed = JSON.parse(compressed) as { chunks?: unknown };
      if (parsed.chunks === undefined) {
        return this.gunzipSingleChunk(compressed, retries, budget);
      }
      if (
        !Array.isArray(parsed.chunks) ||
        !parsed.chunks.every((chunk): chunk is string => typeof chunk === 'string')
      ) {
        throw new Error('Chunked payload chunks must be an array of strings');
      }
      if (parsed.chunks.length > MAX_CHUNKS) {
        throw new Error(`Chunked payload exceeds max chunk count ${MAX_CHUNKS}`);
      }
      const parts = await this.decompressChunksBounded(parsed.chunks, retries, depth + 1, budget);
      return parts.join('');
    } catch (error) {
      logger.error('Failed to decompress chunked payload:', error);
      throw new Error('Failed to decompress chunked payload', { cause: error });
    }
  }

  /**
   * Decompress an array of chunks with bounded worker concurrency, preserving chunk order.
   *
   * @param chunks - Array of encoded chunk strings.
   * @param retries - Retry limit per chunk.
   * @param nextDepth - Recursion depth for child chunks.
   * @param budget - Shared output byte budget.
   * @returns Ordered array of decompressed chunk strings.
   */
  private async decompressChunksBounded(
    chunks: readonly string[],
    retries: number,
    nextDepth: number,
    budget: DecompressBudget,
  ): Promise<string[]> {
    const results = Array.from({ length: chunks.length }, () => '');
    let cursor = 0;
    // Only the outermost envelope starts concurrent workers. Nested envelopes
    // stay on their parent's worker so fan-out cannot multiply at each level.
    const workerCount = nextDepth === 1 ? Math.min(MAX_DECOMPRESS_CONCURRENCY, chunks.length) : 1;

    const worker = async (): Promise<void> => {
      while (cursor < chunks.length) {
        const currentIndex = cursor;
        cursor += 1;
        const chunk = chunks.at(currentIndex);
        if (chunk === undefined) {
          continue;
        }
        results.splice(
          currentIndex,
          1,
          await this.decompressWithBudget(chunk, retries, nextDepth, budget),
        );
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
  }

  /**
   * Gunzip a single base64-encoded chunk within the remaining byte budget.
   *
   * @param compressed - Base64-encoded gzip chunk.
   * @param retries - Maximum retry attempts.
   * @param budget - Shared output byte budget.
   * @returns Decompressed UTF-8 text.
   */
  private async gunzipSingleChunk(
    compressed: string,
    retries: number,
    budget: DecompressBudget,
  ): Promise<string> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const buffer = Buffer.from(compressed, 'base64');
        const maxAllowed = Math.max(1, budget.remainingBytes);
        const decompressed = await gunzipAsync(buffer, { maxOutputLength: maxAllowed });
        this.consumeDecompressBudget(budget, decompressed.length);
        return decompressed.toString('utf-8');
      } catch (error) {
        lastError = error as Error;
        logger.warn(`Decompression attempt ${attempt + 1}/${retries} failed:`, error);

        if (attempt < retries - 1) {
          await new Promise<void>((resolve) => {
            setTimeout(
              () => {
                resolve();
              },
              RETRY_BACKOFF_BASE_MS * (attempt + 1),
            );
          });
        }
      }
    }

    logger.error('Failed to decompress code after retries:', lastError);
    throw lastError || new Error('Decompression failed');
  }

  async compressBatch(
    files: Array<{ url: string; content: string }>,
    options: BatchCompressOptions = {},
  ): Promise<
    Array<{
      url: string;
      compressed: string;
      originalSize: number;
      compressedSize: number;
      compressionRatio: number;
    }>
  > {
    const requestedConcurrency = options.concurrency ?? this.DEFAULT_CONCURRENCY;
    // `concurrency` is the loop step: 0/NaN/negative would never terminate.
    const concurrency =
      Number.isFinite(requestedConcurrency) && requestedConcurrency > 0
        ? Math.floor(requestedConcurrency)
        : this.DEFAULT_CONCURRENCY;
    const results: Array<{
      url: string;
      compressed: string;
      originalSize: number;
      compressedSize: number;
      compressionRatio: number;
    }> = [];

    for (let i = 0; i < files.length; i += concurrency) {
      const batch = files.slice(i, i + concurrency);

      const batchResults = await Promise.all(
        batch.map(async (file) => {
          try {
            const result = await this.compress(file.content, options);

            if (options.onFileProgress) {
              options.onFileProgress(file.url, 100);
            }

            return {
              url: file.url,
              compressed: result.compressed,
              originalSize: result.originalSize,
              compressedSize: result.compressedSize,
              compressionRatio: result.compressionRatio,
            };
          } catch (error) {
            logger.error(`Failed to compress ${file.url}:`, error);
            // Emit a passthrough payload decompress() understands; plain base64
            // here would be interpreted as gzip and fail forever.
            const rawBytes = Buffer.byteLength(file.content, 'utf-8');
            const rawBase64 = Buffer.from(file.content, 'utf-8').toString('base64');
            return {
              url: file.url,
              compressed: `${RAW_FALLBACK_PREFIX}${rawBase64}`,
              originalSize: rawBytes,
              compressedSize: rawBytes,
              compressionRatio: 0,
            };
          }
        }),
      );

      results.push(...batchResults);

      if (options.onProgress) {
        options.onProgress((results.length / files.length) * 100);
      }
    }

    const totalOriginal = results.reduce((sum, r) => sum + r.originalSize, 0);
    const totalCompressed = results.reduce((sum, r) => sum + r.compressedSize, 0);
    const totalRatio = totalOriginal > 0 ? (1 - totalCompressed / totalOriginal) * 100 : 0;

    logger.info(
      `Batch compression: ${results.length} files, ${(totalOriginal / 1024).toFixed(2)} KB -> ` +
        `${(totalCompressed / 1024).toFixed(2)} KB (${totalRatio.toFixed(1)}% reduction)`,
    );

    return results;
  }

  shouldCompress(code: string, threshold: number = COMPRESS_MIN_THRESHOLD_BYTES): boolean {
    return code.length > threshold;
  }

  selectCompressionLevel(size: number): number {
    if (size < LEVEL_SMALL_THRESHOLD_BYTES) {
      return LEVEL_SMALL;
    } else if (size < LEVEL_MEDIUM_THRESHOLD_BYTES) {
      return LEVEL_MEDIUM;
    } else if (size < LEVEL_LARGE_THRESHOLD_BYTES) {
      return LEVEL_LARGE;
    } else {
      return LEVEL_MEDIUM;
    }
  }

  async compressStream(code: string, options: CompressOptions = {}): Promise<CompressedCode> {
    // `chunkSize` drives the loop step: 0/NaN/negative would spin forever.
    const requestedChunkSize = options.chunkSize ?? this.DEFAULT_CHUNK_SIZE;
    const chunkSize =
      Number.isFinite(requestedChunkSize) && requestedChunkSize > 0
        ? Math.floor(requestedChunkSize)
        : this.DEFAULT_CHUNK_SIZE;

    if (code.length <= chunkSize) {
      return this.compress(code, options);
    }

    const startTime = Date.now();
    const chunks: string[] = [];

    // Track the real offset: keeping a surrogate pair intact can make a chunk
    // one code unit longer than chunkSize, so `i * chunkSize` is not reliable.
    let offset = 0;
    while (offset < code.length) {
      let end = Math.min(offset + chunkSize, code.length);
      if (end < code.length) {
        const lastCodeUnit = code.charCodeAt(end - 1);
        // Extend (never shrink) the boundary so both halves of a non-BMP
        // character stay in the same chunk; shrinking would strand the low
        // surrogate at the start of the next chunk and lose the pair.
        if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
          end += 1;
        }
      }
      const chunk = code.substring(offset, end);
      const compressed = await this.compress(chunk, { ...options, useCache: false });
      chunks.push(compressed.compressed);

      if (options.onProgress) {
        options.onProgress((end / code.length) * 100);
      }
      offset = end;
    }

    const combined = JSON.stringify({ format: CHUNKED_FORMAT, chunks });
    // Emit the JSON envelope as-is (not re-base64'd): decompress() recognises
    // the chunked format and restores each chunk individually.
    const finalCompressed = combined;

    const originalSize = code.length;
    const compressedSize = Buffer.byteLength(finalCompressed, 'utf-8');
    const compressionRatio = (1 - compressedSize / originalSize) * 100;
    const compressionTime = Date.now() - startTime;

    logger.info(
      `Stream compression: ${chunks.length} chunks, ${(originalSize / 1024).toFixed(2)} KB -> ` +
        `${(compressedSize / 1024).toFixed(2)} KB (${compressionRatio.toFixed(1)}% reduction, ${compressionTime}ms)`,
    );

    return {
      compressed: finalCompressed,
      originalSize,
      compressedSize,
      compressionRatio,
      chunks: chunks.length,
      metadata: {
        hash: this.generateCacheKey(code, options.level ?? DEFAULT_LEVEL),
        timestamp: Date.now(),
        compressionTime,
      },
    };
  }

  getStats(): CompressionStats {
    return { ...this.stats };
  }

  resetStats(): void {
    this.stats = {
      totalCompressed: 0,
      totalOriginalSize: 0,
      totalCompressedSize: 0,
      averageRatio: 0,
      cacheHits: 0,
      cacheMisses: 0,
      totalTime: 0,
    };
  }

  clearCache(): void {
    this.cache.clear();
    logger.info('Compression cache cleared');
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  private generateCacheKey(code: string, level: number): string {
    const hash = createHash('md5').update(code).digest('hex');
    return `${hash}-${level}`;
  }

  private addToCache(key: string, entry: CacheEntry): void {
    if (this.cache.size >= this.CACHE_MAX_SIZE) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey) {
        this.cache.delete(firstKey);
      }
    }

    this.cache.set(key, entry);
  }
}
