import type { CodeCollector } from '@server/domains/shared/modules/collector';
import {
  fetchSourceMapTextSecure,
  validateSourceMapFetchUrl,
  decodeSourceMapDataUri,
} from './handlers/sourcemap-fetch';
import {
  decodeSegmentAtCursor,
  decodeVlqSegment as decodeVlqSegmentShared,
  type CdpSessionLike,
  type DecodedMapping,
  type DiscoverItem,
  type ExtensionTarget,
  type JsonRecord,
  type MutableDiscoverItem,
  type ParsedSourceMapResult,
  type SourceMapV3,
  type TextToolResponse,
} from './handlers/shared';

export type {
  CdpSessionLike,
  DecodedMapping,
  DiscoverItem,
  ExtensionTarget,
  JsonRecord,
  MutableDiscoverItem,
  ParsedSourceMapResult,
  SourceMapV3,
  TextToolResponse,
};

const CHAR_SEMICOLON = 59; // ';'
const CHAR_COMMA = 44; // ','

export class SourcemapToolHandlersParseBase {
  protected collector: CodeCollector;

  constructor(collector: CodeCollector) {
    this.collector = collector;
  }

  protected async parseSourceMap(
    sourceMapUrl: string,
    scriptUrl?: string,
  ): Promise<ParsedSourceMapResult> {
    const loaded = await this.loadSourceMap(sourceMapUrl, scriptUrl);
    const { mappings, mappingsCount } = this.decodeMappingsWithStats(loaded.map.mappings);

    return {
      resolvedUrl: loaded.resolvedUrl,
      map: loaded.map,
      mappings,
      mappingsCount,
      segmentCount: mappings.length,
    };
  }

  protected async parseSourceMapStats(
    sourceMapUrl: string,
    scriptUrl?: string,
  ): Promise<{
    resolvedUrl: string;
    map: SourceMapV3;
    mappingsCount: number;
    segmentCount: number;
  }> {
    const loaded = await this.loadSourceMap(sourceMapUrl, scriptUrl);
    const { mappingsCount, segmentCount } = this.countMappingsStats(loaded.map.mappings);
    return { resolvedUrl: loaded.resolvedUrl, map: loaded.map, mappingsCount, segmentCount };
  }

  protected async loadSourceMap(
    sourceMapUrl: string,
    scriptUrl?: string,
  ): Promise<{ resolvedUrl: string; map: SourceMapV3 }> {
    const resolvedUrl = this.resolveSourceMapUrl(sourceMapUrl, scriptUrl ?? '');

    let sourceMapText = '';
    if (resolvedUrl.startsWith('data:')) {
      sourceMapText = this.decodeDataUriJson(resolvedUrl);
    } else {
      sourceMapText = await this.fetchSourceMapText(resolvedUrl);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(sourceMapText);
    } catch {
      throw new Error(`Invalid SourceMap JSON: ${resolvedUrl}`);
    }

    const map = this.normalizeSourceMap(parsedJson);
    return { resolvedUrl, map };
  }

  protected normalizeSourceMap(value: unknown): SourceMapV3 {
    const record = this.asRecord(value);
    const versionRaw = record.version;
    if (versionRaw !== 3) {
      throw new Error('Only SourceMap version 3 is supported');
    }
    const mappings = this.asString(record.mappings);
    if (mappings === undefined) {
      throw new Error('SourceMap.mappings is required');
    }
    if (!Array.isArray(record.sources)) {
      throw new Error('SourceMap.sources must be an array');
    }
    if (record.names !== undefined && !Array.isArray(record.names)) {
      throw new Error('SourceMap.names must be an array');
    }
    if (record.sourcesContent !== undefined && !Array.isArray(record.sourcesContent)) {
      throw new Error('SourceMap.sourcesContent must be an array');
    }

    const rawSources = Array.isArray(record.sources) ? record.sources : [];
    // ECMA-426 (tc39/source-map-tests): `sources` entries may be null (legal placeholder)
    // so the array length — and therefore mapping sourceIndex ranges — must be preserved.
    // Non-string, non-null entries make the map invalid.
    const sources = rawSources.map((item) => {
      if (item === null) return null as unknown as string;
      const str = this.asString(item);
      if (typeof str !== 'string') {
        throw new Error('SourceMap.sources entries must be strings or null');
      }
      return str;
    });

    const rawNames = Array.isArray(record.names) ? record.names : [];
    // Names entries must all be strings (tc39 names-not-string expects rejection).
    const names = rawNames.map((item) => {
      const str = this.asString(item);
      if (typeof str !== 'string') {
        throw new Error('SourceMap.names entries must be strings');
      }
      return str;
    });

    if (record.file !== undefined && typeof record.file !== 'string') {
      throw new Error('SourceMap.file must be a string');
    }
    if (record.sourceRoot !== undefined && typeof record.sourceRoot !== 'string') {
      throw new Error('SourceMap.sourceRoot must be a string');
    }
    if (record.ignoreList !== undefined && !Array.isArray(record.ignoreList)) {
      throw new Error('SourceMap.ignoreList must be an array');
    }
    if (Array.isArray(record.ignoreList)) {
      for (const item of record.ignoreList) {
        if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) {
          throw new Error('SourceMap.ignoreList entries must be non-negative integer indices');
        }
      }
    }
    const sourceRoot = this.asString(record.sourceRoot);

    let sourcesContent: Array<string | null> | undefined;
    if (Array.isArray(record.sourcesContent)) {
      sourcesContent = record.sourcesContent.map((item) => {
        if (item === null || typeof item === 'string') return item as string | null;
        throw new Error('SourceMap.sourcesContent entries must be strings or null');
      });
    }

    return {
      version: 3,
      sources,
      sourcesContent,
      mappings,
      names,
      sourceRoot,
    };
  }

  protected decodeMappings(mappings: string): DecodedMapping[] {
    return this.decodeMappingsWithStats(mappings).mappings;
  }

  protected decodeMappingsWithStats(mappings: string): {
    mappings: DecodedMapping[];
    mappingsCount: number;
  } {
    if (!mappings) {
      return { mappings: [], mappingsCount: 0 };
    }

    const decoded: DecodedMapping[] = [];
    const fields = new Float64Array(5);
    const len = mappings.length;

    let previousSource = 0;
    let previousOriginalLine = 0;
    let previousOriginalColumn = 0;
    let previousName = 0;
    let pos = 0;
    let lineIndex = 0;
    let generatedColumn = 0;
    let lineHasSegment = false;
    let mappingsCount = 0;

    while (pos < len) {
      const ch = mappings.charCodeAt(pos);
      if (ch === CHAR_SEMICOLON) {
        lineIndex += 1;
        generatedColumn = 0;
        lineHasSegment = false;
        pos += 1;
        continue;
      }
      if (ch === CHAR_COMMA) {
        pos += 1;
        continue;
      }

      const { end, count } = decodeSegmentAtCursor(mappings, pos, len, fields);
      pos = end;
      if (count === 0) {
        continue;
      }

      generatedColumn += fields[0]!;
      const generatedLine = lineIndex + 1;
      if (!lineHasSegment) {
        lineHasSegment = true;
        mappingsCount += 1;
      }

      if (count >= 4) {
        previousSource += fields[1]!;
        previousOriginalLine += fields[2]!;
        previousOriginalColumn += fields[3]!;
        if (count >= 5) {
          previousName += fields[4]!;
          decoded.push({
            generatedLine,
            generatedColumn,
            sourceIndex: previousSource,
            originalLine: previousOriginalLine + 1,
            originalColumn: previousOriginalColumn,
            nameIndex: previousName,
          });
        } else {
          decoded.push({
            generatedLine,
            generatedColumn,
            sourceIndex: previousSource,
            originalLine: previousOriginalLine + 1,
            originalColumn: previousOriginalColumn,
          });
        }
      } else {
        decoded.push({ generatedLine, generatedColumn });
      }
    }

    return { mappings: decoded, mappingsCount };
  }

  protected countMappingsStats(mappings: string): { mappingsCount: number; segmentCount: number } {
    if (!mappings) return { mappingsCount: 0, segmentCount: 0 };
    let mappingsCount = 0;
    let segmentCount = 0;
    let inNonEmptyLine = false;
    for (let i = 0; i < mappings.length; i++) {
      const ch = mappings.charCodeAt(i);
      if (ch === CHAR_SEMICOLON) {
        if (inNonEmptyLine) mappingsCount++;
        inNonEmptyLine = false;
      } else if (ch === CHAR_COMMA) {
        segmentCount++;
      } else if (!inNonEmptyLine) {
        inNonEmptyLine = true;
        segmentCount++;
      }
    }
    if (inNonEmptyLine) mappingsCount++;
    return { mappingsCount, segmentCount };
  }

  protected decodeVlqSegment(segment: string): number[] {
    return decodeVlqSegmentShared(segment);
  }

  protected fromVlqSigned(value: number): number {
    const isNegative = (value & 1) === 1;
    const shifted = value >> 1;
    return isNegative ? -shifted : shifted;
  }

  protected async fetchSourceMapText(resolvedUrl: string): Promise<string> {
    return fetchSourceMapTextSecure(resolvedUrl, this.collector);
  }

  protected async validateFetchUrl(url: string): Promise<void> {
    return validateSourceMapFetchUrl(url);
  }

  protected decodeDataUriJson(dataUri: string): string {
    return decodeSourceMapDataUri(dataUri);
  }

  protected resolveSourceMapUrl(sourceMapUrl: string, scriptUrl: string): string {
    const trimmed = sourceMapUrl.trim();
    if (!trimmed) {
      return '';
    }

    if (trimmed.startsWith('data:')) {
      return trimmed;
    }

    if (this.hasProtocol(trimmed)) {
      return trimmed;
    }

    if (!scriptUrl) {
      return trimmed;
    }

    try {
      return new URL(trimmed, scriptUrl).toString();
    } catch {
      return trimmed;
    }
  }

  protected extractSourceMappingUrlFromScript(scriptSource: string): string | null {
    const tail = scriptSource.slice(-8192);
    const regex =
      /(?:\/\/[@#]\s*sourceMappingURL=([^\s]+)|\/\*[@#]\s*sourceMappingURL=([^*]+)\*\/)/g;

    let match: RegExpExecArray | null;
    let found: string | null = null;

    while (true) {
      match = regex.exec(tail);
      if (!match) {
        break;
      }
      const candidate = (match[1] ?? match[2] ?? '').trim();
      if (candidate) {
        found = candidate;
      }
    }

    return found;
  }

  protected hasProtocol(value: string): boolean {
    return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value);
  }

  protected asRecord(value: unknown): JsonRecord {
    return typeof value === 'object' && value !== null ? (value as JsonRecord) : {};
  }

  protected asString(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
  }
}
