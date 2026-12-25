import { describe, expect, it } from 'vitest';
import { flattenIndexedSourceMap } from '@server/domains/sourcemap/handlers/sourcemap-parsing';
import {
  decodeMappings,
  decodeMappingsWithStats,
  decodeVlqSegment,
} from '@server/domains/sourcemap/handlers/shared';
import type { IndexedSourceMap } from '@server/domains/sourcemap/handlers/shared';

describe('flattenIndexedSourceMap', () => {
  it('merges section sources into a global sources array', () => {
    const indexed: IndexedSourceMap = {
      version: 3,
      sections: [
        {
          offset: { line: 0, column: 0 },
          map: { version: 3, sources: ['a.ts'], names: [], mappings: '' },
        },
        {
          offset: { line: 5, column: 0 },
          map: { version: 3, sources: ['b.ts'], names: [], mappings: '' },
        },
      ],
    };

    const flat = flattenIndexedSourceMap(indexed);
    expect(flat.version).toBe(3);
    expect(flat.sources).toEqual(['a.ts', 'b.ts']);
  });

  it('deduplicates sources shared across sections and aligns sourcesContent', () => {
    const indexed: IndexedSourceMap = {
      version: 3,
      sections: [
        {
          offset: { line: 0, column: 0 },
          map: {
            version: 3,
            sources: ['shared.ts', 'a-only.ts'],
            sourcesContent: ['shared body', 'a body'],
            names: [],
            mappings: '',
          },
        },
        {
          offset: { line: 2, column: 0 },
          map: {
            version: 3,
            sources: ['shared.ts', 'b-only.ts'],
            sourcesContent: ['shared body', 'b body'],
            names: [],
            mappings: '',
          },
        },
      ],
    };

    const flat = flattenIndexedSourceMap(indexed);
    expect(flat.sources).toEqual(['shared.ts', 'a-only.ts', 'b-only.ts']);
    expect(flat.sourcesContent).toEqual(['shared body', 'a body', 'b body']);
  });

  it('concatenates section names into a global names array', () => {
    const indexed: IndexedSourceMap = {
      version: 3,
      sections: [
        {
          offset: { line: 0, column: 0 },
          map: { version: 3, sources: ['a.ts'], names: ['alpha'], mappings: '' },
        },
        {
          offset: { line: 1, column: 0 },
          map: { version: 3, sources: ['b.ts'], names: ['beta'], mappings: '' },
        },
      ],
    };

    const flat = flattenIndexedSourceMap(indexed);
    expect(flat.names).toEqual(['alpha', 'beta']);
  });

  it('produces a decodable mappings string', () => {
    const indexed: IndexedSourceMap = {
      version: 3,
      sections: [
        {
          offset: { line: 0, column: 0 },
          map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' },
        },
        {
          offset: { line: 3, column: 0 },
          map: { version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' },
        },
      ],
    };

    const flat = flattenIndexedSourceMap(indexed);
    expect(typeof flat.mappings).toBe('string');
    const decoded = decodeMappings(flat.mappings);
    expect(decoded.length).toBeGreaterThan(0);
  });

  it('flattens an empty sections array to an empty map (tc39: index-map-empty-sections is valid)', () => {
    const flat = flattenIndexedSourceMap({ version: 3, sections: [] });
    expect(flat.sources).toEqual([]);
    expect(flat.mappings).toBe('');
  });

  it('deduplicates large overlapping source/name tables in O(N) via Map lookup', () => {
    const sharedNames = Array.from({ length: 500 }, (_, i) => `sym_${i}`);
    const indexed: IndexedSourceMap = {
      version: 3,
      sections: [
        {
          offset: { line: 0, column: 0 },
          map: {
            version: 3,
            sources: ['shared.ts', 'sec0.ts'],
            sourcesContent: ['shared', 's0'],
            names: sharedNames,
            mappings: 'AAAAA,CAAAA',
          },
        },
        {
          offset: { line: 2, column: 4 },
          map: {
            version: 3,
            sources: ['shared.ts', 'sec1.ts'],
            sourcesContent: ['shared', 's1'],
            names: [...sharedNames, 'extra_sym'],
            mappings: 'AAAAC',
          },
        },
      ],
    };

    const flat = flattenIndexedSourceMap(indexed);
    expect(flat.sources).toEqual(['shared.ts', 'sec0.ts', 'sec1.ts']);
    expect(flat.names).toHaveLength(501);
    expect(flat.names[500]).toBe('extra_sym');

    const { mappings, mappingsCount } = decodeMappingsWithStats(flat.mappings);
    expect(mappingsCount).toBe(2);
    expect(mappings).toHaveLength(3);
    expect(mappings[2]).toMatchObject({
      generatedLine: 3,
      generatedColumn: 4,
      sourceIndex: 0,
      nameIndex: 1,
    });
  });

  it('decodes 32-bit boundary VLQ values and rejects invalid segments identically', () => {
    // 2^31 - 1 = 2147483647 -> unsigned = 4294967294 -> VLQ "+/////D"
    expect(decodeVlqSegment('+/////D')).toEqual([2147483647]);
    expect(decodeMappingsWithStats('AAAA;;CAAA,EAAA')).toMatchObject({
      mappingsCount: 2,
    });
    expect(() => decodeMappings('AA')).toThrow(/2 fields \(must be 1, 4, or 5\)/);
    expect(() => decodeMappings('D')).toThrow(/generated column -1 is negative/);
    expect(() => decodeMappings('g')).toThrow(/Unexpected end of VLQ segment/);
    expect(() => decodeMappings('A!')).toThrow(/Invalid VLQ base64 char "!"/);
  });
});
