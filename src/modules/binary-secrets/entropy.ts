/**
 * Shannon entropy helpers for the binary-secrets module.
 *
 * The implementation is intentionally tight: it uses a fixed 256-slot
 * histogram array (no Map allocation) and a precomputed Float64 lookup table
 * of `-(c / N) * log2(c / N)` terms so sliding updates are O(1) per byte with
 * zero `Math.log2` calls in the inner loop.
 *
 * Three flavours are exported:
 *
 *  - {@link shannonEntropy}: compute entropy over a slice in O(N).
 *  - {@link scanSlidingEntropy}: callback-based threshold scanner with zero
 *    per-byte tuple/iterator allocations.
 *  - {@link slidingEntropy}: emit a stride-1 sequence of entropy
 *    values for every position whose window fits inside the buffer.
 *
 * All treat inputs as **bytes** (0..255) and never throw on out-of-range
 * slice indices — callers are expected to pass valid `start`/`length` pairs.
 */

const MAX_CACHED_LUT_WINDOW = 4096;
const MAX_LUT_CACHE_ENTRIES = 64;
const MAX_DIRECT_LUT_WINDOW = 65_536;
/** Recompute running entropy from the histogram periodically to bound IEEE-754 drift. */
const RESYNC_INTERVAL = 65_536;

const ENTROPY_LUT_CACHE = new Map<number, Float64Array>();

/**
 * Return a Float64 lookup table where `lut[c] = -(c / windowSize) * log2(c / windowSize)`
 * for `0 <= c <= windowSize`. Tables up to 4096 bytes are cached across calls.
 *
 * @param windowSize - Positive byte window length.
 * @returns Precomputed per-count entropy contribution table.
 */
function getEntropyTermLut(windowSize: number): Float64Array {
  const cached = ENTROPY_LUT_CACHE.get(windowSize);
  if (cached) return cached;

  const lut = new Float64Array(windowSize + 1);
  const invN = 1 / windowSize;
  for (let c = 1; c <= windowSize; c++) {
    const p = c * invN;
    // c is the bounded histogram count for this window.
    // eslint-disable-next-line security/detect-object-injection -- fixed entropy LUT indexed by validated count
    lut[c] = -(p * Math.log2(p));
  }

  if (windowSize <= MAX_CACHED_LUT_WINDOW) {
    if (ENTROPY_LUT_CACHE.size >= MAX_LUT_CACHE_ENTRIES) {
      const oldestKey = ENTROPY_LUT_CACHE.keys().next().value;
      if (oldestKey !== undefined) {
        ENTROPY_LUT_CACHE.delete(oldestKey);
      }
    }
    ENTROPY_LUT_CACHE.set(windowSize, lut);
  }
  return lut;
}

function clampEntropy(h: number): number {
  if (h > 8) return 8;
  if (h < 0) return 0;
  return h;
}

function sumEntropyFromHistWithLut(hist: Uint32Array, lut: Float64Array): number {
  let h = 0;
  for (let i = 0; i < 256; i++) {
    const c = hist[i] as number;
    if (c !== 0) {
      // c is read from the fixed 256-slot histogram and remains a valid LUT index.
      // eslint-disable-next-line security/detect-object-injection -- fixed entropy LUT indexed by histogram count
      h += lut[c] as number;
    }
  }
  return h;
}

/**
 * Compute the Shannon entropy of `length` bytes starting at `start` in
 * `buf`. Returns a value in `[0, 8]`. An empty or zero-length slice
 * deterministically returns `0`.
 *
 * @param buf - Input byte buffer.
 * @param start - Starting byte offset within `buf`.
 * @param length - Number of bytes in the window.
 * @returns Shannon entropy in bits per byte, clamped to `[0, 8]`.
 */
export function shannonEntropy(buf: Uint8Array, start: number, length: number): number {
  if (length <= 0) return 0;
  const end = start + length;
  if (end > buf.length) return 0;

  const hist = new Uint32Array(256);
  for (let i = start; i < end; i++) {
    hist[buf[i] as number] = ((hist[buf[i] as number] as number) + 1) >>> 0;
  }

  if (length <= MAX_CACHED_LUT_WINDOW) {
    return clampEntropy(sumEntropyFromHistWithLut(hist, getEntropyTermLut(length)));
  }

  return computeEntropyFromHist(hist, length);
}

/**
 * Scan `buf` with a stride-1 sliding window of `windowSize` bytes using O(1)
 * incremental Float64 LUT updates, invoking `onHit` only for positions whose
 * entropy is at least `minEntropy`.
 *
 * @param buf - Input byte buffer to scan.
 * @param windowSize - Positive sliding window length in bytes.
 * @param minEntropy - Inclusive minimum entropy floor in `[0, 8]`.
 * @param onHit - Callback invoked with `(offset, entropy)` for qualifying windows.
 */
export function scanSlidingEntropy(
  buf: Uint8Array,
  windowSize: number,
  minEntropy: number,
  onHit: (offset: number, entropy: number) => void,
): void {
  if (windowSize <= 0 || windowSize > buf.length) return;

  const hist = new Uint32Array(256);
  for (let i = 0; i < windowSize; i++) {
    hist[buf[i] as number] = ((hist[buf[i] as number] as number) + 1) >>> 0;
  }

  if (windowSize > MAX_DIRECT_LUT_WINDOW) {
    const first = computeEntropyFromHist(hist, windowSize);
    if (first >= minEntropy) onHit(0, first);
    for (let i = windowSize; i < buf.length; i++) {
      const outByte = buf[i - windowSize] as number;
      const inByte = buf[i] as number;
      hist[outByte] = ((hist[outByte] as number) - 1) >>> 0;
      hist[inByte] = ((hist[inByte] as number) + 1) >>> 0;
      const h = computeEntropyFromHist(hist, windowSize);
      if (h >= minEntropy) onHit(i - windowSize + 1, h);
    }
    return;
  }

  const lut = getEntropyTermLut(windowSize);
  let h = sumEntropyFromHistWithLut(hist, lut);
  const firstClamped = clampEntropy(h);
  if (firstClamped >= minEntropy) {
    onHit(0, firstClamped);
  }

  let stepsSinceResync = 0;
  for (let i = windowSize; i < buf.length; i++) {
    const outByte = buf[i - windowSize] as number;
    const inByte = buf[i] as number;
    if (outByte !== inByte) {
      // Byte values are bounded to 0..255 by the Uint8Array input.
      // eslint-disable-next-line security/detect-object-injection -- fixed histogram indexed by byte value
      const outCount = hist[outByte] as number;
      // eslint-disable-next-line security/detect-object-injection -- fixed histogram indexed by byte value
      const inCount = hist[inByte] as number;
      // eslint-disable-next-line security/detect-object-injection -- fixed entropy LUT indexed by histogram count
      h -= (lut[outCount] as number) + (lut[inCount] as number);
      const nextOut = outCount - 1;
      const nextIn = inCount + 1;
      // eslint-disable-next-line security/detect-object-injection -- fixed histogram indexed by byte value
      hist[outByte] = nextOut;
      // eslint-disable-next-line security/detect-object-injection -- fixed histogram indexed by byte value
      hist[inByte] = nextIn;
      // eslint-disable-next-line security/detect-object-injection -- fixed entropy LUT indexed by histogram count
      h += (lut[nextOut] as number) + (lut[nextIn] as number);
    }

    stepsSinceResync++;
    if (stepsSinceResync >= RESYNC_INTERVAL) {
      h = sumEntropyFromHistWithLut(hist, lut);
      stepsSinceResync = 0;
    }

    const clamped = clampEntropy(h);
    if (clamped >= minEntropy) {
      onHit(i - windowSize + 1, clamped);
    }
  }
}

/**
 * Emit Shannon entropy at every byte offset where a window of `windowSize`
 * fits in `buf`, using O(1) Float64 LUT incremental updates with periodic
 * exact resynchronization.
 *
 * Yields `[offset, entropy]` pairs relative to the start of `buf`.
 *
 * @param buf - Input byte buffer.
 * @param windowSize - Positive sliding window length in bytes.
 */
export function* slidingEntropy(
  buf: Uint8Array,
  windowSize: number,
): Generator<readonly [number, number]> {
  if (windowSize <= 0 || windowSize > buf.length) return;

  const hist = new Uint32Array(256);
  for (let i = 0; i < windowSize; i++) {
    hist[buf[i] as number] = ((hist[buf[i] as number] as number) + 1) >>> 0;
  }

  if (windowSize > MAX_DIRECT_LUT_WINDOW) {
    yield [0, computeEntropyFromHist(hist, windowSize)] as const;
    for (let i = windowSize; i < buf.length; i++) {
      const outByte = buf[i - windowSize] as number;
      const inByte = buf[i] as number;
      hist[outByte] = ((hist[outByte] as number) - 1) >>> 0;
      hist[inByte] = ((hist[inByte] as number) + 1) >>> 0;
      yield [i - windowSize + 1, computeEntropyFromHist(hist, windowSize)] as const;
    }
    return;
  }

  const lut = getEntropyTermLut(windowSize);
  let h = sumEntropyFromHistWithLut(hist, lut);
  yield [0, clampEntropy(h)] as const;

  let stepsSinceResync = 0;
  for (let i = windowSize; i < buf.length; i++) {
    const outByte = buf[i - windowSize] as number;
    const inByte = buf[i] as number;
    if (outByte !== inByte) {
      // Byte values are bounded to 0..255 by the Uint8Array input.
      // eslint-disable-next-line security/detect-object-injection -- fixed histogram indexed by byte value
      const outCount = hist[outByte] as number;
      // eslint-disable-next-line security/detect-object-injection -- fixed histogram indexed by byte value
      const inCount = hist[inByte] as number;
      // eslint-disable-next-line security/detect-object-injection -- fixed entropy LUT indexed by histogram count
      h -= (lut[outCount] as number) + (lut[inCount] as number);
      const nextOut = outCount - 1;
      const nextIn = inCount + 1;
      // eslint-disable-next-line security/detect-object-injection -- fixed histogram indexed by byte value
      hist[outByte] = nextOut;
      // eslint-disable-next-line security/detect-object-injection -- fixed histogram indexed by byte value
      hist[inByte] = nextIn;
      // eslint-disable-next-line security/detect-object-injection -- fixed entropy LUT indexed by histogram count
      h += (lut[nextOut] as number) + (lut[nextIn] as number);
    }

    stepsSinceResync++;
    if (stepsSinceResync >= RESYNC_INTERVAL) {
      h = sumEntropyFromHistWithLut(hist, lut);
      stepsSinceResync = 0;
    }

    yield [i - windowSize + 1, clampEntropy(h)] as const;
  }
}

function computeEntropyFromHist(hist: Uint32Array, n: number): number {
  const invN = 1 / n;
  let h = 0;
  for (let i = 0; i < 256; i++) {
    const c = hist[i] as number;
    if (c === 0) continue;
    const p = c * invN;
    h -= p * Math.log2(p);
  }
  return clampEntropy(h);
}
