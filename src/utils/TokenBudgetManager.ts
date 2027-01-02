import { logger } from '@utils/logger';
import { RingBuffer } from '@utils/RingBuffer';
import { TOKEN_BUDGET_MAX_TOKENS } from '@src/constants';

export interface ToolCallRecord {
  toolName: string;
  timestamp: number;
  requestSize: number;
  responseSize: number;
  estimatedTokens: number;
  cumulativeTokens: number;
}

export interface TokenBudgetStats {
  currentUsage: number;
  maxTokens: number;
  usagePercentage: number;
  toolCallCount: number;
  topTools: Array<{ tool: string; tokens: number; percentage: number }>;
  warnings: number[];
  recentCalls: ToolCallRecord[];
  suggestions: string[];
}

/** Optional cleanup callback invoked during auto-cleanup (e.g., clearing DetailedDataManager). */
export type ExternalCleanupFn = () => void;

const TRUNCATED_MARKER_FIXED_BYTES = 15; // "...[truncated:]"
const OBJECT_TRUNCATED_KEYS_ESTIMATE_BYTES = 24; // ',"__truncatedKeys":999'

// Size accounting must not invoke user-defined getters or treat inherited
// properties as response metadata. Read only the individual fields inspected.
function ownDataValue(obj: object, key: string | number): unknown {
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

/**
 * Count decimal digits of a non-negative integer without string allocation.
 *
 * @param value - Non-negative integer to measure.
 * @returns Number of ASCII decimal digits.
 */
function countDecimalDigits(value: number): number {
  if (value < 10) return 1;
  if (value < 100) return 2;
  if (value < 1000) return 3;
  if (value < 10_000) return 4;
  if (value < 100_000) return 5;
  if (value < 1_000_000) return 6;
  return Math.floor(Math.log10(value)) + 1;
}

// JSON emits short escapes for these five controls and six-byte
// Unicode escapes for the remaining controls and unpaired surrogates.
function jsonControlBytes(code: number): number {
  return code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
}

/**
 * Measure UTF-8 byte length of at most `maxChars` UTF-16 code units without
 * allocating a sliced substring when the input exceeds `maxChars`.
 *
 * @param text - Input string to measure.
 * @param maxChars - Maximum UTF-16 prefix length to inspect.
 * @param escaped - Account for JSON string escaping, without the enclosing quotes.
 * @returns UTF-8 byte length of the prefix.
 */
function measureUtf8PrefixBytes(text: string, maxChars: number, escaped = false): number {
  if (!escaped && text.length <= maxChars) {
    return Buffer.byteLength(text, 'utf8');
  }
  let bytes = 0;
  const end = Math.min(maxChars, text.length);
  for (let i = 0; i < end; i++) {
    const code = text.charCodeAt(i);
    if (escaped && code < 0x20) {
      bytes += jsonControlBytes(code);
    } else if (escaped && (code === 0x22 || code === 0x5c)) {
      bytes += 2;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdfff) {
      const next = code <= 0xdbff && i + 1 < end ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += escaped ? 6 : 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Estimate byte length of a numeric value in JSON without allocating strings
 * for common integers.
 *
 * @param value - Numeric value to estimate.
 * @returns JSON byte length of the number (`4` for non-finite values serialized as `null`).
 */
function estimateNumberBytes(value: number): number {
  if (!Number.isFinite(value)) {
    return 4;
  }
  if (Number.isInteger(value) && value >= -1_000_000_000 && value <= 1_000_000_000) {
    return value < 0 ? 1 + countDecimalDigits(-value) : countDecimalDigits(value);
  }
  return String(value).length;
}

export class TokenBudgetManager {
  private static instance: TokenBudgetManager;

  private readonly MAX_TOKENS = TOKEN_BUDGET_MAX_TOKENS;
  private readonly WARNING_THRESHOLDS = [0.8, 0.9, 0.95];
  private readonly BYTES_PER_TOKEN = 4;
  private readonly AUTO_CLEANUP_THRESHOLD = 0.9;
  private readonly AUTO_CLEANUP_REARM_THRESHOLD = 0.8;
  /**
   * After a cleanup that freed nothing, wait for usage to grow by this fraction
   * of the budget before retrying. Prevents a no-op cleanup from disarming
   * auto-cleanup forever while still avoiding cleanup thrash.
   */
  private readonly AUTO_CLEANUP_RETRY_GROWTH = 0.05;
  private readonly HISTORY_RETENTION = 5 * 60 * 1000;
  /** Hard cap on retained tool-call records; bounds memory in long-lived sessions. */
  private readonly HISTORY_MAX_RECORDS = 2000;

  private currentUsage = 0;
  private toolCallHistory = new RingBuffer<ToolCallRecord>(this.HISTORY_MAX_RECORDS);
  /** Timestamp of the oldest buffered record (records are pushed in time order). */
  private headTimestamp: number | null = null;
  private warnings = new Set<number>();
  private sessionStartTime = Date.now();
  private trackingEnabled = true;
  private autoCleanupArmed = true;
  /** Usage level at which the last auto-cleanup attempt ran (retry hysteresis). */
  private autoCleanupWatermark = 0;

  /** Guards against re-entrant auto-cleanup through the external cleanup callback. */
  private cleanupRunning = false;
  /** Cooldown after an auto-cleanup before another one may trigger (prevents async callback loops). */
  private lastCleanupAt = 0;
  private static readonly AUTO_CLEANUP_COOLDOWN_MS = 1000;

  private readonly MAX_ESTIMATION_DEPTH = 4;
  private readonly MAX_ESTIMATION_ARRAY_ITEMS = 50;
  private readonly MAX_ESTIMATION_OBJECT_KEYS = 50;
  private readonly MAX_ESTIMATION_STRING_LENGTH = 2000;
  private readonly MAX_ESTIMATION_BYTES = 256 * 1024;

  private externalCleanupFn: ExternalCleanupFn | null = null;

  constructor() {
    logger.info('TokenBudgetManager initialized');
  }

  /** @deprecated Use constructor injection. Kept for backward compatibility. */
  static getInstance(): TokenBudgetManager {
    if (!this.instance) {
      this.instance = new TokenBudgetManager();
    }
    return this.instance;
  }

  /**
   * Register a callback invoked during auto-cleanup to clear external caches.
   * This replaces the previous hard dependency on DetailedDataManager.getInstance().
   */
  setExternalCleanup(fn: ExternalCleanupFn): void {
    this.externalCleanupFn = fn;
  }

  recordToolCall(toolName: string, request: unknown, response: unknown): void {
    if (!this.trackingEnabled) {
      return;
    }

    try {
      const requestSize = this.calculateSize(request);
      const responseSize = this.calculateSize(response);
      const totalSize = requestSize + responseSize;
      const estimatedTokens = this.estimateTokens(totalSize);

      // Bound the history: drop over-age records, then make room at the hard
      // cap (RingBuffer would otherwise silently overwrite the oldest record
      // and drift the running token total).
      this.pruneStaleHistory();
      this.evictForCap();
      this.currentUsage += estimatedTokens;

      const record: ToolCallRecord = {
        toolName,
        timestamp: Date.now(),
        requestSize,
        responseSize,
        estimatedTokens,
        cumulativeTokens: this.currentUsage,
      };
      this.toolCallHistory.push(record);
      if (this.headTimestamp === null) {
        this.headTimestamp = record.timestamp;
      }

      logger.debug(
        `Token usage: ${this.currentUsage}/${this.MAX_TOKENS} (${this.getUsagePercentage()}%) | ` +
          `Tool: ${toolName} | Size: ${(totalSize / 1024).toFixed(1)}KB | Tokens: ${estimatedTokens}`,
      );

      this.checkWarnings();

      if (this.isAutoCleanupDue()) {
        this.autoCleanup();
      }
    } catch (error) {
      logger.error('Failed to record tool call:', error);
    }
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object';
  }

  private getDetailedSummarySize(value: unknown): number | null {
    if (!this.isRecord(value) || !Object.hasOwn(value, 'detailId')) return null;

    const summary = ownDataValue(value, 'summary');
    if (!this.isRecord(summary)) return null;

    const size = ownDataValue(summary, 'size');
    return typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : null;
  }

  /**
   * Fast path for common MCP tool response envelopes:
   *   { content: [{ type: 'text', text: string }, ...], isError?: boolean }
   *
   * Accounts for every text item in `content` (falling back to general
   * estimation if any item is non-text) and avoids full recursive normalization.
   *
   * @param data - Candidate tool response payload.
   * @returns Estimated byte size, or `null` when the payload does not match the text-envelope shape.
   */
  private tryEstimateMcpEnvelope(data: unknown): number | null {
    if (!this.isRecord(data)) return null;
    const content = ownDataValue(data, 'content');
    if (!Array.isArray(content) || content.length === 0) return null;

    const baseOverheadBytes = 14 + (ownDataValue(data, 'isError') === true ? 14 : 0);
    const perItemOverheadBytes = 28;
    let totalBytes = baseOverheadBytes;

    for (let index = 0; index < content.length; index++) {
      const item = ownDataValue(content, index);
      if (!this.isRecord(item) || ownDataValue(item, 'type') !== 'text') return null;
      const text = ownDataValue(item, 'text');
      if (typeof text !== 'string') return null;
      const textBytes = this.estimateCappedStringBytes(text);

      totalBytes += perItemOverheadBytes + textBytes;
      if (totalBytes >= this.MAX_ESTIMATION_BYTES) {
        return this.MAX_ESTIMATION_BYTES;
      }
    }

    return Math.min(totalBytes, this.MAX_ESTIMATION_BYTES);
  }

  private estimateCappedStringBytes(text: string, escaped = false): number {
    const bytes = measureUtf8PrefixBytes(text, this.MAX_ESTIMATION_STRING_LENGTH, escaped);
    if (text.length <= this.MAX_ESTIMATION_STRING_LENGTH) return bytes;
    return bytes + TRUNCATED_MARKER_FIXED_BYTES + countDecimalDigits(text.length);
  }

  private calculateSize(data: unknown): number {
    try {
      // Fast path 0: Plain string input (no slice allocation for oversized strings)
      if (typeof data === 'string') {
        return Math.min(
          measureUtf8PrefixBytes(data, this.MAX_ESTIMATION_STRING_LENGTH),
          this.MAX_ESTIMATION_BYTES,
        );
      }

      // Fast path 1: DetailedDataResponse with pre-computed size
      const summarySize = this.getDetailedSummarySize(data);
      if (summarySize !== null) {
        return Math.min(summarySize, this.MAX_ESTIMATION_BYTES);
      }

      // Fast path 2: Direct pre-measured contentLength attribute
      const length = this.isRecord(data) ? ownDataValue(data, 'contentLength') : undefined;
      if (typeof length === 'number' && Number.isSafeInteger(length) && length >= 0) {
        return Math.min(length, this.MAX_ESTIMATION_BYTES);
      }

      // Fast path 3: Common MCP envelope — skip general traversal
      const mcpSize = this.tryEstimateMcpEnvelope(data);
      if (mcpSize !== null) return mcpSize;

      // Streaming/bounded byte estimator: avoids recursive cloning, WeakSet
      // allocation on flat objects, and JSON.stringify on every tool call.
      return this.estimateValueBytes(data, 0, this.MAX_ESTIMATION_BYTES, null);
    } catch (error) {
      logger.warn('Failed to calculate data size:', error);
      return 0;
    }
  }

  private estimatePrimitiveBytes(value: unknown): number | null {
    if (value === null) return 4;
    if (value === undefined) return 0;

    const valueType = typeof value;
    if (value === true) return 4;
    if (value === false) return 5;
    if (valueType === 'number') return estimateNumberBytes(value as number);
    if (valueType === 'string') {
      return 2 + this.estimateCappedStringBytes(value as string, true);
    }
    if (valueType === 'bigint') return 2 + (value as bigint).toString().length;
    if (valueType === 'symbol') return 2 + (value as symbol).toString().length;
    if (valueType === 'function') return 12; // "[Function]"
    return null;
  }

  private estimateSpecialObjectBytes(value: object): number | null {
    if (value instanceof Error) {
      // {"name":"...","message":"...","stack":"..."}
      const name = ownDataValue(value, 'name');
      const message = ownDataValue(value, 'message');
      const stack = ownDataValue(value, 'stack');
      let bytes = 26;
      bytes += this.estimateCappedStringBytes(typeof name === 'string' ? name : 'Error', true);
      if (typeof message === 'string') bytes += this.estimateCappedStringBytes(message, true);
      if (typeof stack === 'string') {
        bytes += 11 + measureUtf8PrefixBytes(stack, this.MAX_ESTIMATION_STRING_LENGTH, true);
      }
      return bytes;
    }
    if (Buffer.isBuffer(value)) {
      // Use the typed array's intrinsic length even if the instance shadows it.
      const byteLength = Reflect.get(Uint8Array.prototype, 'byteLength', value);
      return 11 + countDecimalDigits(byteLength); // "[Buffer:N]"
    }
    return null;
  }

  private estimateArrayBytes(
    items: readonly unknown[],
    depth: number,
    budget: number,
    seen: WeakSet<object> | null,
  ): number {
    let total = 2; // "[]"
    let activeSeen = seen;
    const limit = Math.min(items.length, this.MAX_ESTIMATION_ARRAY_ITEMS);
    for (let i = 0; i < limit; i++) {
      if (i > 0) total += 1; // ","
      const item = ownDataValue(items, i);
      if (item === undefined) {
        total += 4; // JSON serializes undefined array elements as null
      } else {
        if (activeSeen === null && item !== null && typeof item === 'object') {
          activeSeen = new WeakSet<object>();
          activeSeen.add(items);
        }
        total += this.estimateValueBytes(item, depth + 1, budget - total, activeSeen);
      }
      if (total >= budget) {
        return budget;
      }
    }
    if (items.length > this.MAX_ESTIMATION_ARRAY_ITEMS) {
      total += 15 + countDecimalDigits(items.length - this.MAX_ESTIMATION_ARRAY_ITEMS);
    }
    return Math.min(total, budget);
  }

  private estimateObjectBytes(
    obj: Record<string, unknown>,
    depth: number,
    budget: number,
    seen: WeakSet<object> | null,
  ): number {
    let total = 2; // "{}"
    let count = 0;
    let activeSeen = seen;
    for (const key in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) {
        continue;
      }
      if (count >= this.MAX_ESTIMATION_OBJECT_KEYS) {
        total += OBJECT_TRUNCATED_KEYS_ESTIMATE_BYTES;
        break;
      }
      const nestedValue = ownDataValue(obj, key);
      if (nestedValue === undefined) {
        count++;
        continue;
      }
      if (total > 2) total += 1; // comma after at least one emitted property
      total += 3 + measureUtf8PrefixBytes(key, budget - total, true); // '"key":'
      if (activeSeen === null && nestedValue !== null && typeof nestedValue === 'object') {
        activeSeen = new WeakSet<object>();
        activeSeen.add(obj);
      }
      total += this.estimateValueBytes(nestedValue, depth + 1, budget - total, activeSeen);
      count++;
      if (total >= budget) {
        return budget;
      }
    }
    return Math.min(total, budget);
  }

  private estimateValueBytes(
    value: unknown,
    depth: number,
    budget: number,
    seen: WeakSet<object> | null,
  ): number {
    if (budget <= 0) {
      return 0;
    }

    const primitiveBytes = this.estimatePrimitiveBytes(value);
    if (primitiveBytes !== null) {
      return Math.min(primitiveBytes, budget);
    }

    const obj = value as object;
    const specialBytes = this.estimateSpecialObjectBytes(obj);
    if (specialBytes !== null) {
      return Math.min(specialBytes, budget);
    }

    if (depth >= this.MAX_ESTIMATION_DEPTH) {
      const markerBytes = Array.isArray(obj) ? 10 + countDecimalDigits(obj.length) : 10;
      return Math.min(markerBytes, budget);
    }

    // Track only the current path. Sibling properties can legitimately
    // reference the same value, which is serialized once per occurrence.
    if (seen?.has(obj)) return Math.min(12, budget);
    seen?.add(obj);
    const size = Array.isArray(obj)
      ? this.estimateArrayBytes(obj, depth, budget, seen)
      : this.estimateObjectBytes(obj as Record<string, unknown>, depth, budget, seen);
    seen?.delete(obj);
    return size;
  }

  private estimateTokens(bytes: number): number {
    return Math.ceil(bytes / this.BYTES_PER_TOKEN);
  }

  getUsagePercentage(): number {
    return Math.round((this.currentUsage / this.MAX_TOKENS) * 100);
  }

  private checkWarnings(): void {
    const ratio = this.currentUsage / this.MAX_TOKENS;

    for (const threshold of this.WARNING_THRESHOLDS) {
      if (ratio >= threshold && !this.warnings.has(threshold)) {
        this.emitWarning(threshold);
        this.warnings.add(threshold);
      }
    }
  }

  private emitWarning(threshold: number): void {
    const percentage = Math.round(threshold * 100);
    const remaining = this.MAX_TOKENS - this.currentUsage;

    logger.warn(
      `Token Budget Warning: ${percentage}% used! ` +
        `(${this.currentUsage}/${this.MAX_TOKENS}, ${remaining} tokens remaining)`,
    );

    if (threshold >= 0.95) {
      logger.warn('CRITICAL: Consider clearing caches or starting a new session.');
    } else if (threshold >= 0.9) {
      logger.warn('HIGH: Auto-cleanup will trigger soon. Consider using summary modes.');
    } else if (threshold >= 0.8) {
      logger.warn('MODERATE: Monitor usage. Use get_token_budget_stats for details.');
    }
  }

  private shouldAutoCleanup(): boolean {
    const ratio = this.currentUsage / this.MAX_TOKENS;
    if (ratio < this.AUTO_CLEANUP_REARM_THRESHOLD) {
      this.autoCleanupArmed = true;
      this.autoCleanupWatermark = 0;
    } else if (!this.autoCleanupArmed) {
      // A cleanup that freed nothing (all records still inside the retention
      // window, or an external callback that cleared nothing) must not disarm
      // cleanup until usage drops below 80%: re-arm once usage has grown
      // measurably past the level the last attempt ran at.
      const growthSinceAttempt = this.currentUsage - this.autoCleanupWatermark;
      if (growthSinceAttempt >= this.MAX_TOKENS * this.AUTO_CLEANUP_RETRY_GROWTH) {
        this.autoCleanupArmed = true;
      }
    }
    return this.autoCleanupArmed && ratio >= this.AUTO_CLEANUP_THRESHOLD;
  }

  /**
   * Whether an automatic cleanup may fire right now. Enforces both the armed
   * state and a cooldown after the last cleanup, so an async external cleanup
   * callback that records more tool calls cannot chain-trigger cleanups.
   */
  private isAutoCleanupDue(): boolean {
    if (Date.now() - this.lastCleanupAt < TokenBudgetManager.AUTO_CLEANUP_COOLDOWN_MS) {
      return false;
    }
    return this.shouldAutoCleanup();
  }

  private autoCleanup(): void {
    // Re-entrance guard: the external cleanup callback may synchronously call
    // manualCleanup() or recordToolCall(), which would otherwise recurse into
    // autoCleanup() until the stack overflows.
    if (this.cleanupRunning) {
      return;
    }
    this.cleanupRunning = true;
    try {
      this.autoCleanupArmed = false;
      logger.info('Auto-cleanup triggered at 90% usage.');

      const beforeUsage = this.currentUsage;

      if (this.externalCleanupFn) {
        try {
          this.externalCleanupFn();
          logger.info('External cleanup callback invoked');
        } catch (e) {
          logger.warn('External cleanup callback failed:', e);
        }
      }

      const cutoff = Date.now() - this.HISTORY_RETENTION;
      const beforeCount = this.toolCallHistory.length;
      const retained = this.toolCallHistory.toArray().filter((call) => call.timestamp > cutoff);
      const next = new RingBuffer<ToolCallRecord>(this.HISTORY_MAX_RECORDS);
      for (const call of retained) {
        next.push(call);
      }
      this.toolCallHistory = next;
      this.headTimestamp = retained[0]?.timestamp ?? null;
      const removedCount = beforeCount - this.toolCallHistory.length;
      logger.info(`Removed ${removedCount} old tool call records`);

      this.recalculateUsage();

      const afterUsage = this.currentUsage;
      const freed = beforeUsage - afterUsage;
      const freedPercentage = Math.round((freed / this.MAX_TOKENS) * 100);

      logger.info(
        `Cleanup complete. Freed ${freed} tokens (${freedPercentage}%). ` +
          `Usage: ${afterUsage}/${this.MAX_TOKENS} (${this.getUsagePercentage()}%)`,
      );

      const newRatio = afterUsage / this.MAX_TOKENS;
      this.autoCleanupWatermark = afterUsage;
      // Re-arm only when the attempt made progress (or usage is comfortably
      // below the trigger). A zero-freed attempt stays disarmed until
      // shouldAutoCleanup() sees enough new growth, so the budget cannot
      // silently blow past 100% after one futile cleanup.
      if (freed > 0 || newRatio < this.AUTO_CLEANUP_REARM_THRESHOLD) {
        this.autoCleanupArmed = true;
      }
      this.warnings = new Set(
        Array.from(this.warnings).filter((threshold) => newRatio >= threshold),
      );
    } finally {
      this.cleanupRunning = false;
      this.lastCleanupAt = Date.now();
    }
  }

  /**
   * Drop records that fell out of the retention window. Records are pushed
   * in time order, so stale entries form a contiguous prefix. The O(1)
   * fast path (fresh head) keeps the per-push cost constant.
   */
  private pruneStaleHistory(): void {
    if (this.headTimestamp === null) {
      return;
    }
    const cutoff = Date.now() - this.HISTORY_RETENTION;
    if (this.headTimestamp > cutoff) {
      return;
    }

    let prunedTokens = 0;
    let head = this.toolCallHistory.peek();
    while (head !== undefined && head.timestamp <= cutoff) {
      const evicted = this.toolCallHistory.shift();
      if (evicted) {
        prunedTokens += evicted.estimatedTokens;
      }
      head = this.toolCallHistory.peek();
    }
    this.currentUsage -= prunedTokens;
    this.headTimestamp = head?.timestamp ?? null;
  }

  /**
   * Drop the oldest record when the buffer sits at the hard cap, so evicted
   * tokens leave the running total instead of being silently overwritten.
   */
  private evictForCap(): void {
    if (this.toolCallHistory.length < this.HISTORY_MAX_RECORDS) {
      return;
    }
    const evicted = this.toolCallHistory.shift();
    if (evicted) {
      this.currentUsage -= evicted.estimatedTokens;
    }
    this.headTimestamp = this.toolCallHistory.peek()?.timestamp ?? null;
  }

  private recalculateUsage(): void {
    let sum = 0;
    for (const call of this.toolCallHistory) {
      sum += call.estimatedTokens;
    }
    this.currentUsage = sum;
  }

  getStats(): TokenBudgetStats & { sessionStartTime: number } {
    const toolUsage = new Map<string, number>();
    for (const call of this.toolCallHistory) {
      const current = toolUsage.get(call.toolName) || 0;
      toolUsage.set(call.toolName, current + call.estimatedTokens);
    }

    const topTools = Array.from(toolUsage.entries())
      .map(([tool, tokens]) => ({
        tool,
        tokens,
        percentage: this.currentUsage > 0 ? Math.round((tokens / this.currentUsage) * 100) : 0,
      }))
      .toSorted((a, b) => b.tokens - a.tokens)
      .slice(0, 10);

    const suggestions = this.generateSuggestions(topTools);

    const recentCalls = this.toolCallHistory.toArray().slice(-20);

    return {
      currentUsage: this.currentUsage,
      maxTokens: this.MAX_TOKENS,
      usagePercentage: this.getUsagePercentage(),
      toolCallCount: this.toolCallHistory.length,
      topTools,
      warnings: Array.from(this.warnings).map((t) => Math.round(t * 100)),
      recentCalls,
      suggestions,
      sessionStartTime: this.sessionStartTime,
    };
  }

  private generateSuggestions(
    topTools: Array<{ tool: string; tokens: number; percentage: number }>,
  ): string[] {
    const suggestions: string[] = [];
    const ratio = this.currentUsage / this.MAX_TOKENS;

    if (ratio >= 0.95) {
      suggestions.push(' CRITICAL: Clear all caches immediately or start a new session');
    } else if (ratio >= 0.9) {
      suggestions.push('HIGH: Auto-cleanup triggered. Consider manual cleanup for better control');
    } else if (ratio >= 0.8) {
      suggestions.push('MODERATE: Monitor usage closely. Use summary modes for large data');
    }

    for (const { tool, percentage } of topTools) {
      if (percentage > 30) {
        if (tool.includes('collect_code')) {
          suggestions.push(
            ` ${tool} uses ${percentage}% tokens. Try smartMode="summary" or "priority"`,
          );
        } else if (tool.includes('get_script_source')) {
          suggestions.push(` ${tool} uses ${percentage}% tokens. Try preview=true first`);
        } else if (tool.includes('network_get_requests')) {
          suggestions.push(` ${tool} uses ${percentage}% tokens. Reduce limit or use filters`);
        } else if (tool.includes('page_evaluate')) {
          suggestions.push(
            ` ${tool} uses ${percentage}% tokens. Query specific properties instead of full objects`,
          );
        }
      }
    }

    if (suggestions.length === 0) {
      suggestions.push(' Token usage is healthy. Continue monitoring.');
    }

    return suggestions;
  }

  manualCleanup(): void {
    logger.info('Manual cleanup requested.');
    this.autoCleanup();
  }

  setTrackingEnabled(enabled: boolean): void {
    if (this.trackingEnabled === enabled) {
      return;
    }

    this.trackingEnabled = enabled;
    logger.warn(`Token budget tracking ${enabled ? 'enabled' : 'disabled'}`);
  }

  isTrackingEnabled(): boolean {
    return this.trackingEnabled;
  }

  reset(): void {
    logger.info('Resetting token budget...');
    this.currentUsage = 0;
    this.toolCallHistory = new RingBuffer<ToolCallRecord>(this.HISTORY_MAX_RECORDS);
    this.headTimestamp = null;
    this.warnings.clear();
    this.autoCleanupArmed = true;
    this.autoCleanupWatermark = 0;
    this.sessionStartTime = Date.now();
    logger.info('Token budget reset complete');
  }
}
