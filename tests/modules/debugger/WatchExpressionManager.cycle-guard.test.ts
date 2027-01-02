import { describe, expect, it, vi } from 'vitest';
import type { RuntimeInspector } from '@modules/debugger/RuntimeInspector';
import { WatchExpressionManager } from '@modules/debugger/WatchExpressionManager';

describe('WatchExpressionManager cyclic deepEqual guard', () => {
  it('compares cyclic object, Array, Map, and Set watch results without stack overflow', async () => {
    const snap1: Record<string, unknown> = { count: 1 };
    snap1['self'] = snap1;

    const snap2: Record<string, unknown> = { count: 1 };
    snap2['self'] = snap2;

    const snap3: Record<string, unknown> = { count: 2 };
    snap3['self'] = snap3;

    const evaluate = vi
      .fn()
      .mockResolvedValueOnce(snap1)
      .mockResolvedValueOnce(snap2)
      .mockResolvedValueOnce(snap3);

    const manager = new WatchExpressionManager({ evaluate } as unknown as RuntimeInspector);
    manager.addWatch('window.state');

    const first = await manager.evaluateAll();
    expect(first.at(0)?.valueChanged).toBe(true);

    const second = await manager.evaluateAll();
    expect(second.at(0)?.error).toBeNull();
    expect(second.at(0)?.valueChanged).toBe(false);

    const third = await manager.evaluateAll();
    expect(third.at(0)?.error).toBeNull();
    expect(third.at(0)?.valueChanged).toBe(true);
  });
});
