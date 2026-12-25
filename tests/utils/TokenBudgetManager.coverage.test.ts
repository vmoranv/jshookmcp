import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenBudgetManager } from '@utils/TokenBudgetManager';
import type { ToolCallRecord } from '@utils/TokenBudgetManager';
import { RingBuffer } from '@utils/RingBuffer';

/** Replace the private history buffer with a RingBuffer seeded from records. */
function setHistory(m: TokenBudgetManager, records: ToolCallRecord[]): void {
  const buffer = new RingBuffer<ToolCallRecord>(2000);
  for (const record of records) {
    buffer.push(record);
  }
  (m as any).toolCallHistory = buffer;
  (m as any).headTimestamp = records[0]?.timestamp ?? null;
}

/**
 * Coverage tests targeting the v8 ignore next branches and
 * other hard-to-reach paths in TokenBudgetManager.
 */
describe('TokenBudgetManager – v8 ignore branch coverage', () => {
  let manager: TokenBudgetManager;

  beforeEach(() => {
    manager = new TokenBudgetManager();
    manager.setTrackingEnabled(true);
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // ── estimateValueBytes / calculateSize coverage paths ───────────────────

  it('calculateSize handles class instances without cloning or JSON.stringify', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const result = (manager as any).calculateSize(
      new (class Foo {
        public bar = 1;
      })(),
    );
    expect(result).toBeGreaterThan(0);
    expect(stringifySpy).not.toHaveBeenCalled();
  });

  it('calculateSize handles symbol type', () => {
    const sym = Symbol('test');
    const result = (manager as any).calculateSize(sym);
    expect(result).toBe(2 + sym.toString().length);
  });

  it('calculateSize handles function type', () => {
    const result = (manager as any).calculateSize(() => {});
    expect(result).toBe(12);
  });

  it('calculateSize handles Error objects and truncates oversized stack', () => {
    const err = new Error('test error');
    const baseSize = (manager as any).calculateSize(err);
    expect(baseSize).toBeGreaterThan(20);

    const hugeErr = new Error('tiny');
    hugeErr.stack = 'x'.repeat(5000);
    const hugeSize = (manager as any).calculateSize(hugeErr);
    expect(hugeSize).toBeLessThan(2500);
  });

  it('calculateSize handles Buffer', () => {
    const buf = Buffer.from('hello world');
    const result = (manager as any).calculateSize(buf);
    expect(result).toBe(13); // "[Buffer:11]"
  });

  it('calculateSize handles bigint', () => {
    const result = (manager as any).calculateSize(BigInt(123456789));
    expect(result).toBe(11); // "123456789"
  });

  it('calculateSize handles null, undefined, boolean, and number primitives', () => {
    const calc = (v: unknown) => (manager as any).calculateSize(v);
    expect(calc(null)).toBe(4);
    expect(calc(undefined)).toBe(0);
    expect(calc(true)).toBe(4);
    expect(calc(false)).toBe(5);
    expect(calc(0)).toBe(1);
    expect(calc(42)).toBe(2);
    expect(calc(3.14)).toBe(4);
    expect(calc(-1)).toBe(2);
    expect(calc(Number.NaN)).toBe(4);
    expect(calc([null, undefined, 1])).toBeGreaterThan(0);
    expect(calc({ a: null, b: undefined })).toBeGreaterThan(0);
  });

  it('estimateValueBytes handles depth limit for objects and arrays', () => {
    const deepObj = { a: { b: { c: { d: { e: 1 } } } } };
    expect((manager as any).estimateValueBytes(deepObj, 4, 1024, null)).toBe(10);

    const deepArr = [[[[[1]]]]];
    expect((manager as any).estimateValueBytes(deepArr, 4, 1024, null)).toBe(11);
  });

  it('calculateSize bounds truncated arrays and wide objects', () => {
    const longArr = Array.from({ length: 100 }, (_, i) => i);
    const shortArr = Array.from({ length: 50 }, (_, i) => i);
    expect((manager as any).calculateSize(longArr)).toBeGreaterThan(
      (manager as any).calculateSize(shortArr),
    );

    const wideObj: Record<string, number> = {};
    for (let i = 0; i < 100; i++) {
      wideObj[`k${i}`] = i;
    }
    const narrowObj: Record<string, number> = {};
    for (let i = 0; i < 50; i++) {
      narrowObj[`k${i}`] = i;
    }
    expect((manager as any).calculateSize(wideObj)).toBeGreaterThan(
      (manager as any).calculateSize(narrowObj),
    );
  });

  it('calculateSize handles direct and nested circular references', () => {
    const circ: Record<string, unknown> = { name: 'root' };
    circ.self = circ;
    expect((manager as any).calculateSize(circ)).toBeGreaterThan(15);

    const a: Record<string, unknown> = { name: 'a' };
    const b: Record<string, unknown> = { name: 'b', ref: a };
    a.ref = b;
    expect((manager as any).calculateSize(a)).toBeGreaterThan(20);
  });

  it('calculateSize caps long string estimation without slicing', () => {
    const longStr = 'x'.repeat(5000);
    expect((manager as any).calculateSize(longStr)).toBe(2000);
    const wrapped = (manager as any).calculateSize({ text: longStr });
    expect(wrapped).toBeLessThan(2100);
  });

  it('calculateSize handles exotic objects safely', () => {
    const exotic = { [Symbol.toStringTag]: 'Exotic' };
    expect((manager as any).calculateSize(exotic)).toBeGreaterThanOrEqual(2);
  });

  // ── hasDetailedSummarySize ────────────────────────────────────────────────

  it('hasDetailedSummarySize returns false for null summary', () => {
    const result = (manager as any).hasDetailedSummarySize({
      detailId: 'x',
      summary: null,
    });
    expect(result).toBe(false);
  });

  it('hasDetailedSummarySize returns false for undefined summary', () => {
    const result = (manager as any).hasDetailedSummarySize({ detailId: 'x' });
    expect(result).toBe(false);
  });

  it('hasDetailedSummarySize returns false for non-object summary', () => {
    const result = (manager as any).hasDetailedSummarySize({
      detailId: 'x',
      summary: 'string',
    });
    expect(result).toBe(false);
  });

  it('hasDetailedSummarySize returns false for NaN size', () => {
    const result = (manager as any).hasDetailedSummarySize({
      detailId: 'x',
      summary: { size: NaN },
    });
    expect(result).toBe(false);
  });

  it('hasDetailedSummarySize returns false for negative size', () => {
    const result = (manager as any).hasDetailedSummarySize({
      detailId: 'x',
      summary: { size: -1 },
    });
    expect(result).toBe(false);
  });

  it('hasDetailedSummarySize returns false for Infinity size', () => {
    const result = (manager as any).hasDetailedSummarySize({
      detailId: 'x',
      summary: { size: Infinity },
    });
    expect(result).toBe(false);
  });

  it('hasDetailedSummarySize returns true for valid detail summary with size > 0', () => {
    const result = (manager as any).hasDetailedSummarySize({
      detailId: 'x',
      summary: { size: 12345 },
    });
    expect(result).toBe(true);
  });

  // ── tryEstimateMcpEnvelope ─────────────────────────────────────────────────

  it('tryEstimateMcpEnvelope handles empty content array', () => {
    const result = (manager as any).tryEstimateMcpEnvelope({ content: [] });
    expect(result).toBeNull();
  });

  it('tryEstimateMcpEnvelope handles null first content item', () => {
    const result = (manager as any).tryEstimateMcpEnvelope({ content: [null] });
    expect(result).toBeNull();
  });

  it('tryEstimateMcpEnvelope handles non-object first content item', () => {
    const result = (manager as any).tryEstimateMcpEnvelope({ content: ['string' as any] });
    expect(result).toBeNull();
  });

  it('tryEstimateMcpEnvelope handles non-text type', () => {
    const result = (manager as any).tryEstimateMcpEnvelope({
      content: [{ type: 'image', text: 'url' }],
    });
    expect(result).toBeNull();
  });

  it('tryEstimateMcpEnvelope handles missing text field', () => {
    const result = (manager as any).tryEstimateMcpEnvelope({
      content: [{ type: 'text' }],
    });
    expect(result).toBeNull();
  });

  it('tryEstimateMcpEnvelope handles valid text envelope', () => {
    const result = (manager as any).tryEstimateMcpEnvelope({
      content: [{ type: 'text', text: 'hello world' }],
    });
    expect(result).toBeGreaterThan(0);
    expect(result).toBeLessThan(100); // small text
  });

  it('tryEstimateMcpEnvelope truncates long text', () => {
    const longText = 'x'.repeat(5000);
    const result = (manager as any).tryEstimateMcpEnvelope({
      content: [{ type: 'text', text: longText }],
    });
    // Should truncate to MAX_ESTIMATION_STRING_LENGTH
    expect(result).toBeLessThan(3000 + 50);
  });

  it('tryEstimateMcpEnvelope includes isError overhead', () => {
    const normal = (manager as any).tryEstimateMcpEnvelope({
      content: [{ type: 'text', text: 'test' }],
    });
    const withError = (manager as any).tryEstimateMcpEnvelope({
      content: [{ type: 'text', text: 'test' }],
      isError: true,
    });
    expect(withError).toBeGreaterThan(normal);
  });

  // ── calculateSize ────────────────────────────────────────────────────────

  it('calculateSize handles zero remaining budget safely', () => {
    expect((manager as any).estimateValueBytes({ some: 'data' }, 0, 0, null)).toBe(0);
  });

  it('calculateSize handles throwing estimator gracefully', () => {
    const mockEst = vi.spyOn(manager as any, 'estimateValueBytes').mockImplementationOnce(() => {
      throw new Error('estimate failed');
    });
    const result = (manager as any).calculateSize({ some: 'data' });
    expect(result).toBe(0);
    mockEst.mockRestore();
  });

  it('calculateSize caps result at MAX_ESTIMATION_BYTES', () => {
    const largeData = { text: 'x'.repeat(1_000_000) };
    const result = (manager as any).calculateSize(largeData);
    expect(result).toBeLessThanOrEqual(256 * 1024); // MAX_ESTIMATION_BYTES
  });

  // ── estimateTokens ───────────────────────────────────────────────────────

  it('estimateTokens computes bytes / 4 with ceiling', () => {
    const result = (manager as any).estimateTokens(7);
    expect(result).toBe(2); // ceil(7/4) = 2
    expect((manager as any).estimateTokens(8)).toBe(2); // ceil(8/4) = 2
    expect((manager as any).estimateTokens(9)).toBe(3); // ceil(9/4) = 3
  });

  // ── getUsagePercentage ───────────────────────────────────────────────────

  it('getUsagePercentage computes current/max ratio', () => {
    // Default MAX_TOKENS is 200000
    (manager as any).currentUsage = 100000;
    expect((manager as any).getUsagePercentage()).toBe(50);
    (manager as any).currentUsage = 200000;
    expect((manager as any).getUsagePercentage()).toBe(100);
  });

  // ── checkWarnings ───────────────────────────────────────────────────────

  it('checkWarnings fires each threshold exactly once', () => {
    // Push usage past 80%
    (manager as any).currentUsage = (manager as any).MAX_TOKENS * 0.85;
    (manager as any).checkWarnings();
    expect((manager as any).warnings.has(0.8)).toBe(true);

    // Push past 90%
    (manager as any).currentUsage = (manager as any).MAX_TOKENS * 0.95;
    (manager as any).checkWarnings();
    expect((manager as any).warnings.has(0.9)).toBe(true);

    // Verify 80% is NOT re-added
    const sizeBefore = (manager as any).warnings.size;
    (manager as any).currentUsage = (manager as any).MAX_TOKENS;
    (manager as any).checkWarnings();
    expect((manager as any).warnings.size).toBe(sizeBefore); // no new additions
  });

  // ── shouldAutoCleanup ───────────────────────────────────────────────────

  it('shouldAutoCleanup returns true at 90%+ usage', () => {
    (manager as any).currentUsage = (manager as any).MAX_TOKENS * 0.89;
    expect((manager as any).shouldAutoCleanup()).toBe(false);
    (manager as any).currentUsage = (manager as any).MAX_TOKENS * 0.9;
    expect((manager as any).shouldAutoCleanup()).toBe(true);
  });

  // ── autoCleanup ─────────────────────────────────────────────────────────

  it('autoCleanup filters old records and recalculates usage', () => {
    const now = Date.now();
    setHistory(manager, [
      {
        toolName: 'old',
        timestamp: now - 10 * 60 * 1000, // older than HISTORY_RETENTION
        requestSize: 1000,
        responseSize: 1000,
        estimatedTokens: 500,
        cumulativeTokens: 500,
      },
      {
        toolName: 'recent',
        timestamp: now,
        requestSize: 100,
        responseSize: 100,
        estimatedTokens: 50,
        cumulativeTokens: 550,
      },
    ]);
    (manager as any).currentUsage = 550;
    (manager as any).warnings = new Set([0.8]);

    (manager as any).autoCleanup();

    expect((manager as any).toolCallHistory.length).toBe(1);
    expect((manager as any).toolCallHistory.toArray()[0]?.toolName).toBe('recent');
    expect((manager as any).currentUsage).toBe(50); // recalculated
    // Warnings should be cleared since usage dropped below threshold
    expect((manager as any).warnings.size).toBe(0);
  });

  it('autoCleanup handles missing external cleanup function', () => {
    (manager as any).externalCleanupFn = null;
    (manager as any).currentUsage = (manager as any).MAX_TOKENS * 0.95;
    expect(() => (manager as any).autoCleanup()).not.toThrow();
  });

  it('re-arms auto-cleanup after a no-op cleanup once usage grows', () => {
    vi.useFakeTimers();
    const cleanupFn = vi.fn();
    manager.setExternalCleanup(cleanupFn);

    // Each round-trip is capped at 131,072 estimated tokens, so two calls cross
    // the 90% trigger of the 200k default budget.
    const big = { detailId: 'detail_big', summary: { size: 760_000 } };
    manager.recordToolCall('big', big, big);
    manager.recordToolCall('big', big, big);
    expect(cleanupFn).toHaveBeenCalledTimes(1);

    // The first cleanup frees nothing (records are inside the retention window),
    // so it must not disarm cleanup forever.
    vi.advanceTimersByTime(2_000);
    const grown = { detailId: 'detail_grown', summary: { size: 80_000 } };
    manager.recordToolCall('grown', grown, grown);
    expect(cleanupFn).toHaveBeenCalledTimes(2);
  });

  it('does not retry a no-op cleanup without meaningful growth', () => {
    vi.useFakeTimers();
    const cleanupFn = vi.fn();
    manager.setExternalCleanup(cleanupFn);

    const big = { detailId: 'detail_big', summary: { size: 760_000 } };
    manager.recordToolCall('big', big, big);
    manager.recordToolCall('big', big, big);
    expect(cleanupFn).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_000);
    const tiny = { detailId: 'detail_tiny', summary: { size: 400 } };
    manager.recordToolCall('tiny', tiny, tiny);
    expect(cleanupFn).toHaveBeenCalledTimes(1);
  });

  // ── recalculateUsage ───────────────────────────────────────────────────

  it('recalculateUsage sums all token estimates', () => {
    setHistory(manager, [
      {
        estimatedTokens: 100,
        timestamp: Date.now(),
        requestSize: 0,
        responseSize: 0,
        toolName: 'a',
        cumulativeTokens: 100,
      },
      {
        estimatedTokens: 200,
        timestamp: Date.now(),
        requestSize: 0,
        responseSize: 0,
        toolName: 'b',
        cumulativeTokens: 300,
      },
      {
        estimatedTokens: 50,
        timestamp: Date.now(),
        requestSize: 0,
        responseSize: 0,
        toolName: 'c',
        cumulativeTokens: 350,
      },
    ]);
    (manager as any).currentUsage = 1000;
    (manager as any).recalculateUsage();
    expect((manager as any).currentUsage).toBe(350);
  });

  // ── getStats / generateSuggestions ─────────────────────────────────────

  it('getStats returns healthy suggestion when usage is low', () => {
    (manager as any).currentUsage = 1000;
    setHistory(manager, [
      {
        estimatedTokens: 1000,
        timestamp: Date.now(),
        requestSize: 0,
        responseSize: 0,
        toolName: 'tool1',
        cumulativeTokens: 1000,
      },
    ]);
    const stats = (manager as any).getStats();
    expect(stats.suggestions.some((s: string) => s.includes('healthy'))).toBe(true);
  });

  it('getStats handles top tools sorted by token usage', () => {
    const now = Date.now();
    setHistory(manager, [
      {
        toolName: 'small',
        estimatedTokens: 100,
        timestamp: now,
        requestSize: 0,
        responseSize: 0,
        cumulativeTokens: 100,
      },
      {
        toolName: 'big',
        estimatedTokens: 900,
        timestamp: now,
        requestSize: 0,
        responseSize: 0,
        cumulativeTokens: 1000,
      },
    ]);
    (manager as any).currentUsage = 1000;
    const stats = (manager as any).getStats();
    expect(stats.topTools[0]?.tool).toBe('big');
    expect(stats.topTools[0]?.percentage).toBe(90);
  });

  it('getStats includes recentCalls (last 20)', () => {
    const now = Date.now();
    for (let i = 0; i < 30; i++) {
      (manager as any).toolCallHistory.push({
        toolName: `tool${i}`,
        timestamp: now + i,
        requestSize: 10,
        responseSize: 10,
        estimatedTokens: 5,
        cumulativeTokens: (i + 1) * 5,
      });
    }
    (manager as any).currentUsage = 150;
    const stats = (manager as any).getStats();
    expect(stats.recentCalls.length).toBeLessThanOrEqual(20);
  });

  it('generateSuggestions provides network_get_requests advice', () => {
    (manager as any).currentUsage = 150000;
    setHistory(manager, [
      {
        toolName: 'network_get_requests_helper',
        estimatedTokens: 100000,
        timestamp: Date.now(),
        requestSize: 0,
        responseSize: 0,
        cumulativeTokens: 100000,
      },
    ]);
    const stats = (manager as any).getStats();
    expect(stats.suggestions.some((s: string) => s.includes('network_get_requests'))).toBe(true);
  });

  it('generateSuggestions provides page_evaluate advice', () => {
    (manager as any).currentUsage = 150000;
    setHistory(manager, [
      {
        toolName: 'page_evaluate_helper',
        estimatedTokens: 100000,
        timestamp: Date.now(),
        requestSize: 0,
        responseSize: 0,
        cumulativeTokens: 100000,
      },
    ]);
    const stats = (manager as any).getStats();
    expect(stats.suggestions.some((s: string) => s.includes('page_evaluate'))).toBe(true);
  });

  // ── isRecord ─────────────────────────────────────────────────────────────

  it('isRecord correctly identifies records vs primitives', () => {
    const isRecord = (v: unknown) => (manager as any).isRecord(v);
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord([])).toBe(true);
    expect(isRecord([1, 2])).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord(42)).toBe(false);
    expect(isRecord('string')).toBe(false);
    expect(isRecord(true)).toBe(false);
    expect(isRecord(() => {})).toBe(false);
  });
});
