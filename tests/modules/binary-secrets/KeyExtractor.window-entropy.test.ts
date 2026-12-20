import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KeyExtractor, resolveEffectiveMinEntropy } from '@modules/binary-secrets/KeyExtractor';

describe('KeyExtractor raw key window entropy scaling', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('scales 8-bit default minEntropy (7.0) proportionally to window theoretical maximum', () => {
    expect(resolveEffectiveMinEntropy(7.0, 16, true)).toBeCloseTo(3.5, 6);
    expect(resolveEffectiveMinEntropy(7.0, 32, true)).toBeCloseTo(4.375, 6);
    expect(resolveEffectiveMinEntropy(7.0, 256, true)).toBeCloseTo(7.0, 6);
    expect(resolveEffectiveMinEntropy(3.8, 32, false)).toBeCloseTo(3.8, 6);
  });

  it('detects 16-byte and 32-byte high-entropy raw keys under default minEntropy options', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jshook-keys-'));
    tempDirs.push(dir);

    const padding = Buffer.alloc(64, 0x00);
    const highEntropyKey32 = Buffer.from(
      Array.from({ length: 32 }, (_, idx) => (idx * 73 + 19) & 0xff),
    );
    const keyBinPath = join(dir, 'with-keys.bin');
    const lowBinPath = join(dir, 'low-entropy.bin');
    await writeFile(keyBinPath, Buffer.concat([padding, highEntropyKey32, padding]));
    await writeFile(lowBinPath, Buffer.alloc(128, 0x41));

    const extractor = new KeyExtractor();
    const res = await extractor.extractFromFile(keyBinPath, {
      formats: ['raw'],
      keyLengths: [16, 32],
    });

    expect(res.candidates.some((c) => c.length === 32 && c.offset === 64)).toBe(true);
    expect(res.candidates.some((c) => c.length === 16)).toBe(true);

    const lowEntropyRes = await extractor.extractFromFile(lowBinPath, {
      formats: ['raw'],
      keyLengths: [16, 32],
    });
    expect(lowEntropyRes.candidates).toHaveLength(0);
  });
});
