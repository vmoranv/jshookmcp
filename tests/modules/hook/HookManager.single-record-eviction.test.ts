import { describe, expect, it, vi } from 'vitest';

vi.mock('@utils/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
}));

import { HookManager } from '@modules/hook/HookManager';

describe('HookManager cleanupOldestRecords single-record eviction', () => {
  it('evicts single-record oldest hooks instead of splicing 0 entries when MAX_TOTAL_RECORDS is exceeded', () => {
    const manager = new HookManager();
    Reflect.set(manager, 'MAX_TOTAL_RECORDS', 5);

    for (let i = 0; i < 8; i += 1) {
      manager.recordHookCall(`one-shot-hook-${i}`, {
        hookId: `one-shot-hook-${i}`,
        timestamp: 1000 + i,
        context: { target: 'test', args: [i], callStack: [], timestamp: 1000 + i },
      });
    }

    const stats = manager.getHookRecordsStats();
    expect(stats.totalRecords).toBeLessThanOrEqual(5);
    expect(stats.recordsByHook['one-shot-hook-0']).toBeUndefined();
    expect(stats.recordsByHook['one-shot-hook-7']).toBe(1);
  });
});
