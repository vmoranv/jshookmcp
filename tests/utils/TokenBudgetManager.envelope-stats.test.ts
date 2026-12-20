import { beforeEach, describe, expect, it } from 'vitest';
import { TokenBudgetManager } from '@utils/TokenBudgetManager';

describe('TokenBudgetManager multi-content envelope estimation and zero-usage stats', () => {
  beforeEach(() => {
    TokenBudgetManager.getInstance().reset();
  });

  it('accounts for every text block in multi-item MCP content envelopes', () => {
    const manager = TokenBudgetManager.getInstance();
    const singlePayload = {
      content: [{ type: 'text', text: 'ok' }],
    };
    const multiPayload = {
      content: [
        { type: 'text', text: 'ok' },
        { type: 'text', text: 'a'.repeat(16_000) },
      ],
    };

    manager.recordToolCall('single_tool', {}, singlePayload);
    const singleUsage = manager.getStats().currentUsage;

    manager.reset();
    manager.recordToolCall('multi_tool', {}, multiPayload);
    const multiUsage = manager.getStats().currentUsage;

    expect(multiUsage).toBeGreaterThan(singleUsage + 400);
  });

  it('falls back cleanly on mixed non-text content items and avoids NaN percentages at zero usage', () => {
    const manager = TokenBudgetManager.getInstance();
    const mixedPayload = {
      content: [
        { type: 'text', text: 'summary' },
        { type: 'image', data: 'B'.repeat(4_000), mimeType: 'image/png' },
      ],
    };
    manager.recordToolCall('mixed_tool', {}, mixedPayload);
    expect(manager.getStats().currentUsage).toBeGreaterThan(400);

    manager.reset();
    Reflect.set(manager, 'currentUsage', 0);
    const callHistory = Reflect.get(manager, 'toolCallHistory') as {
      push: (record: {
        toolName: string;
        timestamp: number;
        requestSize: number;
        responseSize: number;
        estimatedTokens: number;
        cumulativeTokens: number;
      }) => void;
    };
    callHistory.push({
      toolName: 'zero_tool',
      timestamp: Date.now(),
      requestSize: 0,
      responseSize: 0,
      estimatedTokens: 0,
      cumulativeTokens: 0,
    });
    const stats = manager.getStats();
    expect(stats.topTools.at(0)?.percentage).toBe(0);
    expect(Number.isNaN(stats.topTools.at(0)?.percentage)).toBe(false);
  });
});
