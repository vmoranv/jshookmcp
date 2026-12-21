import { describe, expect, it } from 'vitest';
import {
  detectSignaturePatternsInternal,
  detectTokenPatternsInternal,
} from '@modules/analyzer/PatternDetectorAuthPatterns';

describe('PatternDetectorAuthPatterns non-object JSON POST body guard', () => {
  it('handles JSON null, primitive, and array POST bodies without throwing TypeError', () => {
    const requests = [
      { url: 'https://api.example.test/a', method: 'POST', headers: {}, postData: 'null' },
      { url: 'https://api.example.test/b', method: 'POST', headers: {}, postData: '12345' },
      { url: 'https://api.example.test/c', method: 'POST', headers: {}, postData: '["x","y"]' },
    ].map((request, index) => ({ ...request, requestId: String(index), timestamp: index }));

    expect(() => detectSignaturePatternsInternal(requests)).not.toThrow();
    expect(() => detectTokenPatternsInternal(requests)).not.toThrow();
    expect(detectSignaturePatternsInternal(requests)).toEqual([]);
    expect(detectTokenPatternsInternal(requests)).toEqual([]);
  });
});
