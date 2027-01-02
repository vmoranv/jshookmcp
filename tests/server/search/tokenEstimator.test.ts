import { describe, expect, it } from 'vitest';
import { estimateToolTokens } from '@server/search/tokenEstimator';
import { estimateToolTokens as reExportedEstimateToolTokens } from '@server/MCPServer.search.helpers';

describe('server/search/tokenEstimator', () => {
  it('estimates tool tokens as ceil((name + description + schemaJson) / 4)', () => {
    expect(estimateToolTokens({ name: '' })).toBe(0);
    expect(estimateToolTokens({ name: 'abcd' })).toBe(1);
    expect(estimateToolTokens({ name: 'abcd', description: '', inputSchema: {} })).toBe(2);
    expect(
      estimateToolTokens({
        name: 'page_navigate',
        description: 'Navigate page',
        inputSchema: { type: 'object' },
      }),
    ).toBe(Math.ceil('page_navigateNavigate page{"type":"object"}'.length / 4));
  });

  it('is re-exported identically from MCPServer.search.helpers', () => {
    expect(reExportedEstimateToolTokens).toBe(estimateToolTokens);
  });
});
