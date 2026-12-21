import { TEST_URLS, withPath } from '@tests/shared/test-urls';
import { describe, expect, it } from 'vitest';
import {
  detectSignaturePatternsInternal,
  detectTokenPatternsInternal,
} from '@modules/analyzer/PatternDetectorAuthPatterns';

describe('PatternDetectorAuthPatterns non-object JSON POST body guard', () => {
  it('handles JSON null, primitive, and array POST bodies without throwing TypeError', () => {
    const requests = [
      { url: withPath(TEST_URLS.root, '/a'), method: 'POST', headers: {}, postData: 'null' },
      { url: withPath(TEST_URLS.root, '/b'), method: 'POST', headers: {}, postData: '12345' },
      { url: withPath(TEST_URLS.root, '/c'), method: 'POST', headers: {}, postData: '["x","y"]' },
    ].map((request, index) => ({ ...request, requestId: String(index), timestamp: index }));

    expect(() => detectSignaturePatternsInternal(requests)).not.toThrow();
    expect(() => detectTokenPatternsInternal(requests)).not.toThrow();
    expect(detectSignaturePatternsInternal(requests)).toEqual([]);
    expect(detectTokenPatternsInternal(requests)).toEqual([]);
  });
});
