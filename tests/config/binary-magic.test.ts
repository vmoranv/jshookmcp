import { describe, expect, it } from 'vitest';
import {
  BINARY_MAGIC_HINTS,
  DEFAULT_BINARY_MAGIC_CONFIG,
  createBinaryMagicHints,
  matchBinaryMagicHints,
  resolveBinaryMagicConfig,
  resolveBinaryMagicHints,
} from '@src/config/binary-magic';

describe('config/binary-magic', () => {
  it('resolves specification defaults without depending on utils/config', () => {
    const config = resolveBinaryMagicConfig();
    expect(config.hintPrefixMaxBytes).toBeGreaterThan(0);
    expect(DEFAULT_BINARY_MAGIC_CONFIG).toEqual({
      hintPrefixMaxBytes: 64,
      dexMagicAscii: 'dex\n',
      compactDexMagicAscii: 'cdex',
    });
    expect(BINARY_MAGIC_HINTS.map((hint) => hint.label).toSorted()).toEqual([
      'cdex',
      'dex',
      'elf',
      'gzip',
      'zip',
    ]);
  });

  it('supports injecting custom binary magic config overrides', () => {
    const hints = createBinaryMagicHints({ dexMagicAscii: 'DEX!' });
    const matched = matchBinaryMagicHints(Buffer.from('DEX!035'), hints);
    expect(matched).toEqual(['dex']);

    expect(() =>
      resolveBinaryMagicHints([{ label: 'too-long', prefixHex: '0102030405' }], {
        hintPrefixMaxBytes: 4,
      }),
    ).toThrow(/too long/i);
  });
});
