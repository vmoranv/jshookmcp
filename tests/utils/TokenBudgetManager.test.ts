import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenBudgetManager } from '@utils/TokenBudgetManager';

describe('TokenBudgetManager', () => {
  beforeEach(() => {
    const manager = TokenBudgetManager.getInstance();
    manager.reset();
    manager.setTrackingEnabled(true);
    vi.restoreAllMocks();
  });

  it('returns singleton instance', () => {
    const a = TokenBudgetManager.getInstance();
    const b = TokenBudgetManager.getInstance();
    expect(a).toBe(b);
  });

  it('supports direct construction (DI pattern)', () => {
    const a = new TokenBudgetManager();
    const b = new TokenBudgetManager();
    expect(a).not.toBe(b);
  });

  it('records tool calls and aggregates stats', () => {
    const manager = TokenBudgetManager.getInstance();
    manager.recordToolCall('page_evaluate', { x: 1 }, { ok: true });
    manager.recordToolCall('page_evaluate', { x: 2 }, { ok: true });

    const stats = manager.getStats();
    expect(stats.toolCallCount).toBe(2);
    expect(stats.currentUsage).toBeGreaterThan(0);
    expect(stats.topTools[0]?.tool).toBe('page_evaluate');
  });

  it('does not track when tracking is disabled', () => {
    const manager = TokenBudgetManager.getInstance();
    manager.setTrackingEnabled(false);
    manager.recordToolCall('collect_code', { x: 1 }, { y: 2 });

    const stats = manager.getStats();
    expect(stats.toolCallCount).toBe(0);
    expect(stats.currentUsage).toBe(0);
  });

  it('does not subtract usage for invalid negative content lengths', () => {
    const manager = new TokenBudgetManager();
    manager.recordToolCall('sample', { contentLength: -500 }, 'ok');
    const stats = manager.getStats();
    expect(stats.currentUsage).toBeGreaterThan(0);
    expect(stats.recentCalls[0]?.requestSize).toBeGreaterThan(0);
  });

  it('keeps estimating ordinary data without calling enumerable getters', () => {
    const manager = new TokenBudgetManager();
    const read = vi.fn(() => {
      throw new Error('a size estimate must not evaluate computed properties');
    });
    const details = Object.defineProperty({ text: 'some data' }, 'derived', {
      enumerable: true,
      get: read,
    });
    const request = Object.defineProperty({ details }, 'contentLength', {
      enumerable: true,
      get: read,
    });
    const response = Object.defineProperty({ details }, 'content', { enumerable: true, get: read });
    manager.recordToolCall('sample', request, response);
    const call = manager.getStats().recentCalls[0];
    expect(read).not.toHaveBeenCalled();
    expect(call?.requestSize).toBeGreaterThan(10);
    expect(call?.responseSize).toBe(call?.requestSize);
  });

  it('does not invoke array or envelope accessors while estimating size', () => {
    const manager = new TokenBudgetManager();
    const read = vi.fn(() => 'value');
    const items = Object.defineProperty(['safe', 'data'], '1', { enumerable: true, get: read });
    const item = Object.defineProperty({ type: 'text' }, 'text', { enumerable: true, get: read });
    manager.recordToolCall('sample', items, { content: [item] });
    expect(read).not.toHaveBeenCalled();
    expect(manager.getStats().currentUsage).toBeGreaterThan(0);
  });

  it('uses the validated summary size without reading a proxied property again', () => {
    const manager = new TokenBudgetManager();
    const get = vi.fn(() => {
      throw new Error('summary is lazy');
    });
    const summary = { size: 512 };
    const request = new Proxy({ detailId: 'sample', summary }, { get });
    const response = { detailId: 'sample', summary: new Proxy(summary, { get }) };

    manager.recordToolCall('sample', request, response);

    expect(get.mock.calls.length).toBe(0);
    expect(manager.getStats().recentCalls[0]).toMatchObject({
      requestSize: 512,
      responseSize: 512,
    });
  });

  it('measures a buffer without reading a shadowed byteLength accessor', () => {
    const manager = new TokenBudgetManager();
    const get = vi.fn(() => {
      throw new Error('byteLength is lazy');
    });
    const data = Object.defineProperty(Buffer.from('example'), 'byteLength', { get });

    manager.recordToolCall('sample', { data }, { data: Buffer.from('example') });

    const call = manager.getStats().recentCalls[0];
    expect(get.mock.calls.length).toBe(0);
    expect(call?.responseSize).toBeGreaterThan(0);
    expect(call?.requestSize).toBe(call?.responseSize);
  });

  it('ignores inherited size metadata when measuring an object', () => {
    const manager = new TokenBudgetManager();
    const request = Object.assign(Object.create({ contentLength: 5000 }), { text: 'ok' });
    manager.recordToolCall('sample', request, { text: 'ok' });
    const call = manager.getStats().recentCalls[0];
    expect(call?.requestSize).toBe(call?.responseSize);
  });

  it('includes JSON escapes for nested string values and property names', () => {
    const manager = new TokenBudgetManager();
    const request = {
      'key"\\': ['"quoted"\n'.repeat(150), '\b\f\r\t\u0000\u001f', '中文😀', '\ud800', '\udfff'],
    };
    const response = { text: '\n'.repeat(1800) };
    manager.recordToolCall('sample', request, response);
    const call = manager.getStats().recentCalls[0];
    expect(call?.requestSize).toBe(Buffer.byteLength(JSON.stringify(request)));
    expect(call?.responseSize).toBe(Buffer.byteLength(JSON.stringify(response)));
  });

  it('keeps raw text and MCP text content on the unescaped byte path', () => {
    const manager = new TokenBudgetManager();
    const text = '"quoted"\n';
    manager.recordToolCall('sample', text, { content: [{ type: 'text', text }] });
    const call = manager.getStats().recentCalls[0];
    expect(call?.requestSize).toBe(Buffer.byteLength(text));
    expect(call?.responseSize).toBe(42 + Buffer.byteLength(text));
  });

  it('skips lazy Error fields and preserves the rest of the request', () => {
    const get = vi.fn(() => {
      throw new Error('lazy field');
    });
    const error = Object.defineProperties(new Error('sample'), {
      name: { get },
      message: { get },
      stack: { get },
    });
    const manager = new TokenBudgetManager();
    manager.recordToolCall('sample', { text: 'a'.repeat(100), error }, 'ok');
    expect(get).not.toHaveBeenCalled();
    expect(manager.getStats().recentCalls[0]?.requestSize).toBeGreaterThan(100);
  });

  it('counts repeated sibling values as data rather than cycles', () => {
    const manager = new TokenBudgetManager();
    const shared = { text: 'a'.repeat(100) };
    manager.recordToolCall('sample', { a: shared, b: shared }, { a: shared, b: { ...shared } });
    const call = manager.getStats().recentCalls[0];
    expect(call?.requestSize).toBe(call?.responseSize);
  });

  it('records cumulative usage after the previous window expires', () => {
    vi.useFakeTimers();
    try {
      const manager = new TokenBudgetManager();
      manager.recordToolCall('sample', 'previous', 'window');
      vi.advanceTimersByTime(6 * 60 * 1000);
      manager.recordToolCall('sample', 'current', 'window');
      const stats = manager.getStats();
      expect(stats.recentCalls).toHaveLength(1);
      expect(stats.recentCalls[0]?.cumulativeTokens).toBe(stats.currentUsage);
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles circular structures without throwing', () => {
    const manager = TokenBudgetManager.getInstance();
    const circular: Record<string, unknown> = { name: 'root' };
    circular.self = circular;

    expect(() =>
      manager.recordToolCall('detect_obfuscation', circular, { ok: true }),
    ).not.toThrow();
    expect(manager.getStats().toolCallCount).toBe(1);
  });

  it('triggers auto cleanup via external callback on high usage', () => {
    const manager = TokenBudgetManager.getInstance();
    const cleanupFn = vi.fn();
    manager.setExternalCleanup(cleanupFn);

    const largeRef = { detailId: 'detail_x', summary: { size: 262_144 } };
    manager.recordToolCall('network_get_requests', largeRef, largeRef);
    manager.recordToolCall('network_get_requests', largeRef, largeRef);
    manager.recordToolCall('network_get_requests', largeRef, largeRef);

    expect(cleanupFn).toHaveBeenCalledTimes(1);
    expect(manager.getStats().warnings.some((w) => w >= 90)).toBe(true);
  });

  it('manual cleanup removes old call history and recalculates usage', () => {
    vi.useFakeTimers();
    try {
      const manager = TokenBudgetManager.getInstance();
      const cleanupFn = vi.fn();
      manager.setExternalCleanup(cleanupFn);

      // Record a call, then advance past the retention window so it becomes stale.
      manager.recordToolCall('old_call', { x: 1 }, { y: 2 });
      vi.advanceTimersByTime(10 * 60 * 1000);

      manager.manualCleanup();

      expect(cleanupFn).toHaveBeenCalledTimes(1);
      expect(manager.getStats().toolCallCount).toBe(0);
      expect(manager.getStats().currentUsage).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps toolCallHistory at a hard record limit', () => {
    const manager = TokenBudgetManager.getInstance();
    for (let i = 0; i < 5000; i++) {
      manager.recordToolCall(`tool_${i % 10}`, { i }, null);
    }

    const stats = manager.getStats();
    expect(stats.toolCallCount).toBe(2000);
  });

  it('prunes over-age records on push', () => {
    vi.useFakeTimers();
    try {
      const manager = TokenBudgetManager.getInstance();
      manager.recordToolCall('old_tool', { x: 1 }, null);

      // Six minutes later the old record is beyond retention and the next
      // push must drop it instead of keeping it until auto-cleanup.
      vi.advanceTimersByTime(6 * 60 * 1000);
      manager.recordToolCall('new_tool', { x: 2 }, null);

      const stats = manager.getStats();
      expect(stats.toolCallCount).toBe(1);
      expect(stats.recentCalls[0]?.toolName).toBe('new_tool');
      expect(stats.currentUsage).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps usage accounting consistent when the cap evicts oldest records', () => {
    const manager = TokenBudgetManager.getInstance();
    // Each record: 10_000 (request) + 10_000 (response) bytes → 5_000 tokens.
    const largeRef = { detailId: 'detail_x', summary: { size: 10_000 } };

    for (let i = 0; i < 2010; i++) {
      manager.recordToolCall('network_get_requests', largeRef, largeRef);
    }

    const stats = manager.getStats();
    // 2000 retained records × 5_000 tokens each = 10_000_000.
    expect(stats.toolCallCount).toBe(2000);
    expect(stats.currentUsage).toBe(10_000_000);
  });

  it('advances the stale-prune head to the new oldest record after cap eviction', () => {
    const manager = TokenBudgetManager.getInstance();
    // 2005 pushes evict the first 5 records via the hard cap; the 6th becomes
    // the oldest retained record and must drive future stale-pruning.
    for (let i = 0; i < 2005; i++) {
      manager.recordToolCall(`tool_${i}`, { i }, null);
    }

    const oldest = (
      manager as unknown as { toolCallHistory: { peek(): { timestamp: number } | undefined } }
    ).toolCallHistory.peek()?.timestamp;
    const headTimestamp = (manager as unknown as { headTimestamp: number | null }).headTimestamp;
    expect(headTimestamp).toBe(oldest);
  });

  it('handles errors gracefully in recordToolCall', () => {
    const manager = TokenBudgetManager.getInstance();
    const toxic: Record<string, unknown> = { detailId: 'x' };
    Object.defineProperty(toxic, 'summary', {
      get() {
        throw new Error('toxic');
      },
    });

    expect(() => manager.recordToolCall('test', toxic, null)).not.toThrow();
  });

  it('triggers mcp envelope fallback branches', () => {
    const manager = TokenBudgetManager.getInstance();
    manager.recordToolCall('test', null, null);
    manager.recordToolCall('test', { content: null }, null);
    manager.recordToolCall('test', { content: [] }, null);
    manager.recordToolCall('test', { content: ['string'] }, null);
    manager.recordToolCall('test', { content: [{ type: 'image' }] }, null);
  });

  it('handles extreme depths and non-records in normalization', () => {
    const manager = TokenBudgetManager.getInstance();
    const bigString = 'x'.repeat(2500);

    manager.recordToolCall('test', [[[[[1]]]]], null);
    manager.recordToolCall('test', { a: { b: { c: { d: { e: 1 } } } } }, null);
    manager.recordToolCall('test', BigInt(123), Symbol('test'));
    manager.recordToolCall('test', () => {}, null);
    manager.recordToolCall('test', new Error('test error'), null);
    manager.recordToolCall('test', Buffer.from('test'), null);
    manager.recordToolCall('test', bigString, null);

    // Simulate oversized error stack
    const hugeError = new Error('huge');
    hugeError.stack = bigString;
    manager.recordToolCall('test', hugeError, null);

    // Test Detailed summary with invalid summary type
    manager.recordToolCall('test', { detailId: 'x', summary: 'invalid' }, null);
    manager.recordToolCall('test', { detailId: 'x', summary: { size: 'NaN' } }, null);

    // Test undefined serialization (hits !serialized fallback)
    manager.recordToolCall('test', undefined, undefined);
  });

  it('hits outer catch block when internal operations throw', () => {
    const manager = TokenBudgetManager.getInstance();
    const loggerMock = vi.spyOn(manager as any, 'checkWarnings').mockImplementationOnce(() => {
      throw new Error('Forced internal error');
    });

    manager.recordToolCall('test', { valid: true }, null);
    expect(loggerMock).toHaveBeenCalled();
  });

  it('avoids JSON.stringify on plain request args and avoids toArray() during stale pruning', () => {
    vi.useFakeTimers();
    try {
      const manager = new TokenBudgetManager();
      const stringifySpy = vi.spyOn(JSON, 'stringify');

      manager.recordToolCall(
        'page_evaluate',
        { expression: 'window.location.href', timeout: 5000, nested: { a: [1, 2, 3] } },
        { content: [{ type: 'text', text: 'https://example.com' }] },
      );
      expect(stringifySpy).not.toHaveBeenCalled();

      // Advance past 5-minute retention and spy on RingBuffer.toArray().
      vi.advanceTimersByTime(6 * 60 * 1000);
      const history = (manager as unknown as { toolCallHistory: { toArray: () => unknown[] } })
        .toolCallHistory;
      const toArraySpy = vi.spyOn(history, 'toArray');

      manager.recordToolCall('page_evaluate', { expression: '1+1' }, null);
      expect(toArraySpy).not.toHaveBeenCalled();
      expect(manager.getStats().toolCallCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
