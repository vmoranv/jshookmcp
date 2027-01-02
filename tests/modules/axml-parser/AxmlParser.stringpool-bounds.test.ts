import { describe, expect, it, vi } from 'vitest';
import {
  AxmlParser,
  MAX_AXML_NESTING_DEPTH,
  MAX_AXML_STRING_COUNT,
  MAX_AXML_STYLE_COUNT,
  parseAxml,
} from '@modules/axml-parser/AxmlParser';

function buildMinimalStringPoolChunk(strings: readonly string[], aliasCount = 0): Buffer {
  const encodedStrings = strings.map((s) => {
    const raw = Buffer.from(s, 'utf8');
    const entry = Buffer.alloc(2 + raw.length + 1);
    entry.writeUInt8(s.length, 0);
    entry.writeUInt8(raw.length, 1);
    raw.copy(entry, 2);
    entry.writeUInt8(0, 2 + raw.length);
    return entry;
  });
  const stringData = Buffer.concat(encodedStrings);
  const totalStringCount = strings.length + aliasCount;
  const headerAndOffsets = 28 + totalStringCount * 4;
  const paddedSize = (headerAndOffsets + stringData.length + 3) & ~3;
  const chunk = Buffer.alloc(paddedSize, 0);

  chunk.writeUInt32LE(0x001c0001, 0);
  chunk.writeUInt32LE(paddedSize, 4);
  chunk.writeUInt32LE(totalStringCount, 8);
  chunk.writeUInt32LE(0, 12);
  chunk.writeUInt32LE(0x00000100, 16);
  chunk.writeUInt32LE(headerAndOffsets, 20);
  chunk.writeUInt32LE(0, 24);

  let relOffset = 0;
  let idx = 0;
  for (const encoded of encodedStrings) {
    chunk.writeUInt32LE(relOffset, 28 + idx * 4);
    relOffset += encoded.length;
    idx += 1;
  }
  for (let i = 0; i < aliasCount; i++) {
    chunk.writeUInt32LE(0, 28 + (strings.length + i) * 4);
  }
  stringData.copy(chunk, headerAndOffsets);
  return chunk;
}

function buildStartTagChunk(nameIdx: number): Buffer {
  const chunk = Buffer.alloc(36, 0);
  chunk.writeUInt32LE(0x00100102, 0);
  chunk.writeUInt32LE(36, 4);
  chunk.writeUInt32LE(1, 8);
  chunk.writeUInt32LE(0xffffffff, 12);
  chunk.writeUInt32LE(0xffffffff, 16);
  chunk.writeUInt32LE(nameIdx, 20);
  chunk.writeUInt16LE(20, 24);
  chunk.writeUInt16LE(20, 26);
  return chunk;
}

function buildEndTagChunk(nameIdx: number): Buffer {
  const chunk = Buffer.alloc(24, 0);
  chunk.writeUInt32LE(0x00100103, 0);
  chunk.writeUInt32LE(24, 4);
  chunk.writeUInt32LE(1, 8);
  chunk.writeUInt32LE(0xffffffff, 12);
  chunk.writeUInt32LE(0xffffffff, 16);
  chunk.writeUInt32LE(nameIdx, 20);
  return chunk;
}

describe('AxmlParser string pool bounds, offset memoization, and nesting depth guard', () => {
  it('does not read a string from the following chunk', () => {
    const pool = Buffer.alloc(40);
    pool.writeUInt32LE(32, 4);
    pool.writeUInt32LE(1, 8);
    pool.writeUInt32LE(32, 20);
    pool.writeUInt16LE(1, 32);
    pool.writeUInt16LE(65, 34);
    const parser = new AxmlParser(pool);
    expect(() => Reflect.get(parser, 'readStringPool').call(parser)).toThrow(/bounds/);
  });
  it('rejects string pool offset tables overflowing chunkSize', () => {
    expect(MAX_AXML_STRING_COUNT).toBeGreaterThan(1000);
    expect(MAX_AXML_STYLE_COUNT).toBeGreaterThan(1000);
    expect(MAX_AXML_NESTING_DEPTH).toBe(256);

    const buf = Buffer.alloc(64, 0);
    buf.writeUInt32LE(0x00080003, 0);
    buf.writeUInt32LE(64, 4);
    buf.writeUInt32LE(0x001c0001, 8);
    buf.writeUInt32LE(32, 12);
    buf.writeUInt32LE(10, 16);

    expect(() => new AxmlParser(buf).parse()).toThrow('offset table exceeds');
    expect(parseAxml(buf)).toBeNull();
  });

  it('memoizes aliased string pool offsets so duplicate entries decode only once', () => {
    const pool = buildMinimalStringPoolChunk(['manifest'], 2000);
    const startTag = buildStartTagChunk(1500);
    const endTag = buildEndTagChunk(1500);
    const totalSize = 8 + pool.length + startTag.length + endTag.length;
    const header = Buffer.alloc(8);
    header.writeUInt32LE(0x00080003, 0);
    header.writeUInt32LE(totalSize, 4);

    const axml = Buffer.concat([header, pool, startTag, endTag]);
    const parserInstance = new AxmlParser(axml);
    const spy = vi.spyOn(
      parserInstance as unknown as { readStringAt: (offset: number, utf8: boolean) => string },
      'readStringAt',
    );

    const xml = parserInstance.parse();
    expect(xml).toContain('<manifest>');
    expect(xml).toContain('</manifest>');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('rejects excessive XML tag nesting and stray root END_TAGs without negative repeat RangeError', () => {
    const pool = buildMinimalStringPoolChunk(['node']);
    const depth = MAX_AXML_NESTING_DEPTH + 1;
    const tags: Buffer[] = [];
    for (let i = 0; i < depth; i++) tags.push(buildStartTagChunk(0));
    for (let i = 0; i < depth; i++) tags.push(buildEndTagChunk(0));

    const body = Buffer.concat([pool, ...tags]);
    const header = Buffer.alloc(8);
    header.writeUInt32LE(0x00080003, 0);
    header.writeUInt32LE(8 + body.length, 4);
    const deepAxml = Buffer.concat([header, body]);

    expect(() => new AxmlParser(deepAxml).parse()).toThrow('nesting depth exceeds maximum');
    expect(parseAxml(deepAxml)).toBeNull();

    const strayEndBody = Buffer.concat([pool, buildEndTagChunk(0)]);
    const strayHeader = Buffer.alloc(8);
    strayHeader.writeUInt32LE(0x00080003, 0);
    strayHeader.writeUInt32LE(8 + strayEndBody.length, 4);
    const strayAxml = Buffer.concat([strayHeader, strayEndBody]);

    expect(() => new AxmlParser(strayAxml).parse()).toThrow('Mismatched XML tags');
  });
});
