import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { ToolError } from '@errors/ToolError';

const mockFile = vi.hoisted(() => ({
  buffer: globalThis.Buffer.alloc(0),
}));

vi.mock('node:fs/promises', () => ({
  stat: vi.fn(async () => ({ size: mockFile.buffer.length })),
}));

vi.mock('node:fs', () => ({
  createReadStream: vi.fn((_path: unknown, options?: { highWaterMark?: number }) => {
    const step = options?.highWaterMark ?? 65_536;
    const chunks: Buffer[] = [];
    for (let pos = 0; pos < mockFile.buffer.length; pos += step) {
      chunks.push(mockFile.buffer.subarray(pos, Math.min(pos + step, mockFile.buffer.length)));
    }
    return Readable.from(chunks);
  }),
}));

import { StringsExtractor } from '@modules/dart-inspector/StringsExtractor';

describe('StringsExtractor NaN validation, UTF-16LE chunk parity, and maxUniqueStrings cap', () => {
  it('rejects NaN scanWindow bounds and non-integer chunk sizes with ToolError VALIDATION', async () => {
    mockFile.buffer = globalThis.Buffer.alloc(512, 0);
    const extractor = new StringsExtractor();

    await expect(
      extractor.extractFromFile('/virtual/app.so', {
        scanWindow: { start: Number.NaN, end: 128 },
      }),
    ).rejects.toThrow(ToolError);

    await expect(
      extractor.extractFromFile('/virtual/app.so', {
        maxChunkBytes: Number.NaN,
      }),
    ).rejects.toThrow(ToolError);
  });

  it('preserves UTF-16LE 2-byte alignment across 256-byte chunk boundaries and enforces maxUniqueStrings', async () => {
    const raw = globalThis.Buffer.alloc(1024, 0xff);
    const straddling = 'UTF16_CROSS_256_BOUNDARY';
    const secondChunk = 'UTF16_IN_SECOND_CHUNK_OK';
    raw.write(straddling, 240, 'utf16le');
    raw.writeUInt16LE(0, 240 + straddling.length * 2);
    raw.write(secondChunk, 600, 'utf16le');
    raw.writeUInt16LE(0, 600 + secondChunk.length * 2);
    raw.write('alpha_unique_1\0beta_unique_2\0gamma_unique_3\0', 760, 'ascii');
    mockFile.buffer = raw;

    const extractor = new StringsExtractor();
    const res = await extractor.extractFromFile('/virtual/app.so', {
      encoding: 'utf16le',
      maxChunkBytes: 256,
      includeRaw: true,
    });

    const values = (res.raw ?? []).map((entry) => entry.value);
    expect(values).toContain(straddling);
    expect(values).toContain(secondChunk);

    const capped = await extractor.extractFromFile('/virtual/app.so', {
      encoding: 'ascii',
      minLength: 6,
      maxUniqueStrings: 2,
      includeRaw: true,
    });
    expect((capped.raw ?? []).length).toBeLessThanOrEqual(2);
  });
});
