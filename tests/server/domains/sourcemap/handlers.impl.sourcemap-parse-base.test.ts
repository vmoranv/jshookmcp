import { describe, it, expect, vi, beforeEach } from 'vitest';
import { lookup } from 'node:dns/promises';
import { SourcemapToolHandlersParseBase } from '../../../../src/server/domains/sourcemap/handlers.impl.sourcemap-parse-base';
import { TEST_FTP_URLS, TEST_HTTP_URLS, TEST_URLS, withPath } from '@tests/shared/test-urls';
import { SOURCE_MAP_MAX_BYTES } from '@server/domains/sourcemap/handlers/sourcemap-fetch';

class TestParseBase extends SourcemapToolHandlersParseBase {
  public async testParseSourceMap(u: string, s?: string) {
    return this.parseSourceMap(u, s);
  }
  public async testLoadSourceMap(u: string, s?: string) {
    return this.loadSourceMap(u, s);
  }
  public testNormalizeSourceMap(v: unknown) {
    return this.normalizeSourceMap(v);
  }
  public testDecodeMappings(m: string) {
    return this.decodeMappings(m);
  }
  public testDecodeVlqSegment(s: string) {
    return this.decodeVlqSegment(s);
  }
  public testFromVlqSigned(v: number) {
    return this.fromVlqSigned(v);
  }
  public async testFetchSourceMapText(u: string) {
    return this.fetchSourceMapText(u);
  }
  public testValidateFetchUrl(u: string) {
    return this.validateFetchUrl(u);
  }
  public testDecodeDataUriJson(u: string) {
    return this.decodeDataUriJson(u);
  }
  public testResolveSourceMapUrl(su: string, scu: string) {
    return this.resolveSourceMapUrl(su, scu);
  }
  public testExtractSourceMappingUrlFromScript(s: string) {
    return this.extractSourceMappingUrlFromScript(s);
  }
  public testHasProtocol(v: string) {
    return this.hasProtocol(v);
  }
  public testAsRecord(v: unknown) {
    return this.asRecord(v);
  }
  public testAsString(v: unknown) {
    return this.asString(v);
  }
}

const { pinnedRequest } = vi.hoisted(() => ({ pinnedRequest: vi.fn() }));
vi.mock('@utils/network/pinned-request', () => ({ requestPinnedText: pinnedRequest }));
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (hostname: string) => {
    if (hostname === 'metadata' || hostname === 'metadata.google.internal')
      throw new Error('ENOTFOUND');
    return [{ address: '93.184.216.34', family: 4 }];
  }),
}));

const mockEvaluateWithTimeout = vi.fn();
vi.mock('../../../../src/modules/collector/PageController', () => ({
  evaluateWithTimeout: (...args: any[]) => mockEvaluateWithTimeout(...args),
}));

describe('SourcemapToolHandlersParseBase', () => {
  let handlers: TestParseBase;
  let mockcollector: any;
  let mockPage: any;

  beforeEach(() => {
    vi.clearAllMocks();
    pinnedRequest.mockReset();
    mockPage = {
      url: vi.fn(() => TEST_HTTP_URLS.root),
      cookies: vi.fn().mockResolvedValue([{ name: 'session', value: 'browser-cookie' }]),
    };
    mockcollector = { getActivePage: vi.fn().mockResolvedValue(mockPage) };
    handlers = new TestParseBase(mockcollector as any);
  });

  describe('extractSourceMappingUrlFromScript', () => {
    it('extracts mapped url from comment', async () => {
      expect(
        handlers.testExtractSourceMappingUrlFromScript(
          'var x = 1;\n//# sourceMappingURL=foo.js.map',
        ),
      ).toBe('foo.js.map');
      expect(
        handlers.testExtractSourceMappingUrlFromScript(
          'var x = 1;\n/*# sourceMappingURL=bar.js.map */',
        ),
      ).toBe('bar.js.map');
      expect(handlers.testExtractSourceMappingUrlFromScript('var x = 1;')).toBe(null);
    });
  });

  describe('resolveSourceMapUrl', () => {
    it('resolves bare text', async () => {
      expect(handlers.testResolveSourceMapUrl(' foo ', 'http://script.com/path')).toBe(
        'http://script.com/foo',
      );
    });
    it('handles empty', async () => {
      expect(handlers.testResolveSourceMapUrl(' ', 'scrl')).toBe('');
    });
    it('returns data uri unaltered', async () => {
      expect(handlers.testResolveSourceMapUrl('data:123', 'scrl')).toBe('data:123');
    });
    it('returns full url unaltered', async () => {
      expect(handlers.testResolveSourceMapUrl('http://foo', 'scrl')).toBe('http://foo');
    });
    it('handles missing scriptUrl', async () => {
      expect(handlers.testResolveSourceMapUrl('foo', '')).toBe('foo');
    });
    it('falls back to trimmed if native URL fails', async () => {
      expect(handlers.testResolveSourceMapUrl('foo', 'invalid-script-url')).toBe('foo');
    });
  });

  describe('decodeDataUriJson', () => {
    it('decodes base64', async () => {
      const b64 = Buffer.from('{"ok":1}').toString('base64');
      expect(handlers.testDecodeDataUriJson(`data:application/json;base64,${b64}`)).toBe(
        '{"ok":1}',
      );
    });
    it('decodes uri encoded', async () => {
      expect(handlers.testDecodeDataUriJson(`data:application/json,%7B%22ok%22%3A1%7D`)).toBe(
        '{"ok":1}',
      );
    });
    it('rejects oversized decoded and encoded inline maps', async () => {
      const large = 'a'.repeat(SOURCE_MAP_MAX_BYTES + 1);
      expect(() => handlers.testDecodeDataUriJson('data:application/json,' + large)).toThrow(
        'too large',
      );
      expect(() =>
        handlers.testDecodeDataUriJson(
          'data:application/json;base64,' + Buffer.from(large).toString('base64'),
        ),
      ).toThrow('too large');
      expect(() =>
        handlers.testDecodeDataUriJson(
          'data:application/json,' + 'a'.repeat(SOURCE_MAP_MAX_BYTES * 3 + 1),
        ),
      ).toThrow('too large');
    });
    it('throws on missing comma', async () => {
      expect(() => handlers.testDecodeDataUriJson('data')).toThrow('Invalid data URI');
    });
  });

  describe('validateFetchUrl', () => {
    it('allows valid URLs', async () => {
      await expect(
        handlers.testValidateFetchUrl(`${TEST_HTTP_URLS.root}/`),
      ).resolves.toBeUndefined();
      await expect(handlers.testValidateFetchUrl(`${TEST_URLS.root}/`)).resolves.toBeUndefined();
    });
    it('blocks unsupported protocols', async () => {
      await expect(handlers.testValidateFetchUrl(`${TEST_FTP_URLS.root}/`)).rejects.toThrow(
        'unsupported protocol',
      );
    });
    it('blocks invalid URLs', async () => {
      await expect(handlers.testValidateFetchUrl('not a url')).rejects.toThrow('Invalid URL');
    });
    it('blocks SSRF targets', async () => {
      const targets = [
        'http://localhost',
        'http://metadata.google.internal',
        'http://metadata',
        'http://127.0.0.1',
        'http://10.0.0.1',
        'http://172.16.0.1',
        'http://192.168.1.1',
        'http://0.0.0.0',
        'http://169.254.169.254',
        'http://[::1]',
        'http://[fe80::1]',
        'http://[fc00::1]',
        'http://[fd00::1]',
      ];
      for (const t of targets) {
        await expect(handlers.testValidateFetchUrl(t)).rejects.toThrow('SSRF blocked');
      }
    });
  });
  describe('fetchSourceMapText', () => {
    it.each(['DNS', 'page', 'cookies'] as const)(
      'times out while waiting for %s before a request',
      async (phase) => {
        const controller = new AbortController();
        vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
        const reason = new Error('SourceMap deadline exceeded');
        const pendingWork = new Promise<never>(() => {});
        if (phase === 'DNS') vi.mocked(lookup).mockReturnValueOnce(pendingWork);
        else {
          pinnedRequest.mockResolvedValue({ status: 401, headers: {}, text: '' });
          if (phase === 'page') mockcollector.getActivePage.mockReturnValueOnce(pendingWork);
          else mockPage.cookies.mockReturnValueOnce(pendingWork);
        }
        const result = expect(handlers.testFetchSourceMapText(TEST_HTTP_URLS.root)).rejects.toBe(
          reason,
        );
        if (phase === 'page')
          await vi.waitFor(() => expect(mockcollector.getActivePage).toHaveBeenCalledOnce());
        if (phase === 'cookies')
          await vi.waitFor(() => expect(mockPage.cookies).toHaveBeenCalledOnce());
        controller.abort(reason);
        await result;
        expect(pinnedRequest).toHaveBeenCalledTimes(phase === 'DNS' ? 0 : 1);
      },
    );

    it('fetches using the pinned transport', async () => {
      pinnedRequest.mockResolvedValue({ status: 200, headers: {}, text: 'native-fetch-text' });
      expect(await handlers.testFetchSourceMapText(TEST_HTTP_URLS.root)).toBe('native-fetch-text');
      expect(pinnedRequest.mock.calls[0]![1]).toMatchObject({
        address: '93.184.216.34',
        maxBytes: 20 * 1024 * 1024,
      });
    });

    it('propagates HTTP and timeout failures without browser fetch fallback', async () => {
      pinnedRequest.mockResolvedValueOnce({
        status: 404,
        statusText: 'Not Found',
        headers: {},
        text: '',
      });
      await expect(handlers.testFetchSourceMapText(TEST_HTTP_URLS.root)).rejects.toThrow(
        'HTTP 404',
      );
      pinnedRequest.mockRejectedValueOnce(new Error('Request timed out'));
      await expect(handlers.testFetchSourceMapText(TEST_HTTP_URLS.root)).rejects.toThrow(
        'timed out',
      );
      expect(mockEvaluateWithTimeout).not.toHaveBeenCalled();
    });

    it('retries authorization errors using same-origin cookies and the same pinned address', async () => {
      pinnedRequest
        .mockResolvedValueOnce({ status: 401, headers: {}, text: '' })
        .mockResolvedValueOnce({ status: 200, headers: {}, text: 'authenticated-map' });
      expect(await handlers.testFetchSourceMapText(TEST_HTTP_URLS.root)).toBe('authenticated-map');
      expect(pinnedRequest.mock.calls[1]![1]).toMatchObject({
        address: '93.184.216.34',
        headers: { Cookie: 'session=browser-cookie' },
      });
      expect(mockPage.cookies).toHaveBeenCalledWith(TEST_HTTP_URLS.root + '/');
    });

    it('does not forward cross-origin page cookies', async () => {
      mockPage.url.mockReturnValue(TEST_URLS.root);
      pinnedRequest.mockResolvedValueOnce({ status: 403, headers: {}, text: '' });
      await expect(handlers.testFetchSourceMapText(TEST_HTTP_URLS.root)).rejects.toThrow(
        'HTTP 403',
      );
      expect(mockPage.cookies).not.toHaveBeenCalled();
      expect(pinnedRequest).toHaveBeenCalledOnce();
    });
  });

  describe('vlq logic', () => {
    it('fromVlqSigned', async () => {
      expect(handlers.testFromVlqSigned(0)).toBe(0);
      expect(handlers.testFromVlqSigned(2)).toBe(1);
      expect(handlers.testFromVlqSigned(3)).toBe(-1);
    });

    it('decodeVlqSegment', async () => {
      expect(handlers.testDecodeVlqSegment('A')).toEqual([0]);
      expect(handlers.testDecodeVlqSegment('C')).toEqual([1]);
      expect(handlers.testDecodeVlqSegment('D')).toEqual([-1]);
    });

    it('throws on incomplete vlq', async () => {
      expect(() => handlers.testDecodeVlqSegment('w')).toThrow('Unexpected end');
    });

    it('throws on invalid base64 char', async () => {
      expect(() => handlers.testDecodeVlqSegment('!')).toThrow('Invalid VLQ base64 char');
    });
  });

  describe('decodeMappings', () => {
    it('handles empty', async () => {
      expect(handlers.testDecodeMappings('')).toEqual([]);
    });

    it('decodes basic mappings', async () => {
      // "AAAA" is 0,0,0,0 (all zeros delta)
      // "AAAA;AAAA"
      const res = handlers.testDecodeMappings('AAAA;AACA');
      expect(res.length).toBe(2);
      expect(res[0!]!.generatedLine).toBe(1);
      expect(res[0!]!.generatedColumn).toBe(0);
      expect(res[1!]!.generatedLine).toBe(2);
      expect(res[1!]!.generatedColumn).toBe(0);
    });

    it('handles 5-segment mapping', async () => {
      // 5 segments (column, src, orgLine, orgCol, name)
      const res = handlers.testDecodeMappings('AAAAA');
      expect(res[0!]!.nameIndex).toBe(0);
    });

    it('skips invalid segments', async () => {
      const res = handlers.testDecodeMappings(';;,;');
      expect(res.length).toBe(0);
    });
  });

  describe('normalizeSourceMap', () => {
    it('validates version 3', async () => {
      expect(() => handlers.testNormalizeSourceMap({ version: 2 })).toThrow(
        'Only SourceMap version 3 is supported',
      );
    });
    it('requires mappings', async () => {
      expect(() => handlers.testNormalizeSourceMap({ version: 3 })).toThrow(
        'SourceMap.mappings is required',
      );
    });
    it('normalizes valid json (tc39 semantics)', async () => {
      const res = handlers.testNormalizeSourceMap({
        version: 3,
        mappings: 'A',
        sources: ['a.js', null],
        names: ['var'],
        sourceRoot: 'root',
        sourcesContent: ['console.log(1)', null],
      });
      expect(res.sources).toEqual(['a.js', null]);
      expect(res.names).toEqual(['var']);
      expect(res.sourceRoot).toBe('root');
      expect(res.sourcesContent).toEqual(['console.log(1)', null]);
    });
  });

  describe('loadSourceMap', () => {
    it('loads and normalizes from data URI', async () => {
      const v3 = { version: 3, mappings: 'A', sources: [] };
      const b64 = Buffer.from(JSON.stringify(v3)).toString('base64');
      const loaded = await handlers.testLoadSourceMap(`data:application/json;base64,${b64}`);
      expect(loaded.map.version).toBe(3);
    });

    it('throws on invalid JSON', async () => {
      vi.spyOn(handlers as any, 'fetchSourceMapText').mockResolvedValue('invalid');
      await expect(
        handlers.testLoadSourceMap(withPath(TEST_HTTP_URLS.root, 'map.js')),
      ).rejects.toThrow('Invalid SourceMap JSON');
    });

    it('fetches natively', async () => {
      vi.spyOn(handlers as any, 'fetchSourceMapText').mockResolvedValue(
        JSON.stringify({ version: 3, mappings: 'A', sources: [] }),
      );
      const loaded = await handlers.testLoadSourceMap(withPath(TEST_HTTP_URLS.root, 'map.js'));
      expect(loaded.map.mappings).toBe('A');
    });
  });

  describe('parseSourceMap', () => {
    it('parses map and produces fully parsed result', async () => {
      vi.spyOn(handlers as any, 'loadSourceMap').mockResolvedValue({
        resolvedUrl: 'url',
        map: { version: 3, mappings: 'AAAA', sources: [], names: [] },
      });

      const res = await handlers.testParseSourceMap('url');
      expect(res.resolvedUrl).toBe('url');
      expect(res.segmentCount).toBe(1);
      expect(res.mappingsCount).toBe(1); // One unique line
    });
  });
});
