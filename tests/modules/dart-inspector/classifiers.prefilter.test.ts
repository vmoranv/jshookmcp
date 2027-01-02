import { describe, expect, it, vi } from 'vitest';
import { categorize } from '@modules/dart-inspector/classifiers';

import type { CategoryRule } from '@modules/dart-inspector/types';

describe('dart-inspector classifiers filename rule pre-filtering', () => {
  it('evaluates fileNameMatches once per batch rather than once per extracted string', () => {
    const fileNameRegex = /libapp\.so$/i;
    const testSpy = vi.spyOn(fileNameRegex, 'test');

    const rules: CategoryRule[] = [
      {
        category: 'custom_endpoint',
        pattern: /^\/v1\//,
        enableWhen: { fileNameMatches: fileNameRegex },
      },
    ];

    const extracted = Array.from({ length: 100 }, (_, idx) => ({
      value: `/v1/item/${idx}`,
      offsets: [idx * 32],
      encoding: 'ascii' as const,
      count: 1,
    }));

    const out = categorize(extracted, rules, false, 50, 'libapp.so');

    expect(Reflect.get(out, 'custom_endpoint')).toHaveLength(100);
    expect(testSpy).toHaveBeenCalledTimes(1);
  });
});
