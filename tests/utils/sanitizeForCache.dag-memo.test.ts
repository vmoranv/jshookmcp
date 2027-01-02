import { describe, expect, it } from 'vitest';
import { sanitizeForCache } from '@utils/sanitizeForCache';

interface OffloadPlaceholderLeaf {
  leaf: {
    _offload: {
      type: string;
      size: string;
      sample: string;
    };
  };
}

describe('sanitizeForCache shared-reference DAG memoization', () => {
  it('sanitizes a 24-level diamond shared DAG in linear O(V + E) time and allocates one placeholder', async () => {
    let dag: unknown = { leaf: 'X'.repeat(32 * 1024) };
    // Without cross-branch memoization, 24 levels expand to 2^24 = 16,777,216 traversals.
    for (let level = 0; level < 24; level++) {
      dag = { left: dag, right: dag };
    }

    const startedAt = performance.now();
    const sanitized = (await sanitizeForCache(dag, {
      threshold: 4 * 1024,
      writeFile: false,
    })) as { left: unknown; right: unknown };
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1500);
    expect(sanitized.left).toBe(sanitized.right);

    // Walk down both spines to verify every shared level and leaf placeholder share exact identity
    let leftCursor: unknown = sanitized;
    let rightCursor: unknown = sanitized;
    while (
      leftCursor &&
      typeof leftCursor === 'object' &&
      'left' in leftCursor &&
      rightCursor &&
      typeof rightCursor === 'object' &&
      'right' in rightCursor
    ) {
      const leftBranch = leftCursor as { left: unknown; right: unknown };
      const rightBranch = rightCursor as { left: unknown; right: unknown };
      expect(leftBranch.left).toBe(leftBranch.right);
      leftCursor = leftBranch.left;
      rightCursor = rightBranch.right;
    }
    expect(leftCursor).toBe(rightCursor);
    const terminal = leftCursor as OffloadPlaceholderLeaf;
    expect(terminal.leaf._offload.type).toBe('file');
    expect(terminal.leaf._offload.size).toBe('32.0KB');
    expect(terminal.leaf._offload.sample.startsWith('XXXX')).toBe(true);
  });
});
