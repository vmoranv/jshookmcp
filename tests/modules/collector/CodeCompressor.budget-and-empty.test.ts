import { describe, expect, it } from 'vitest';
import { CodeCompressor } from '@modules/collector/CodeCompressor';

describe('CodeCompressor empty ratio guard and bounded chunked decompression', () => {
  it('returns finite zero compressionRatio and averageRatio for empty input', async () => {
    const compressor = new CodeCompressor();
    const res = await compressor.compress('');
    expect(Number.isFinite(res.compressionRatio)).toBe(true);
    expect(res.compressionRatio).toBe(0);

    const stats = compressor.getStats();
    expect(Number.isFinite(stats.averageRatio)).toBe(true);
    expect(stats.averageRatio).toBe(0);
    expect(await compressor.decompress(res.compressed)).toBe('');
  });

  it('decompresses multi-chunk envelopes in exact order with bounded concurrency', async () => {
    const compressor = new CodeCompressor();
    const parts = Array.from(
      { length: 24 },
      (_, idx) => `const chunk_${idx} = ${idx};
`,
    );
    const compressedParts = await Promise.all(
      parts.map(async (part) => (await compressor.compress(part)).compressed),
    );
    const envelope = JSON.stringify({ format: 'code-compressor-chunks', chunks: compressedParts });
    const restored = await compressor.decompress(envelope);
    expect(restored).toBe(parts.join(''));
  });
});
