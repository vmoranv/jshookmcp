import { beforeEach, describe, expect, it } from 'vitest';
import { BM25ScorerImpl } from '@server/search/BM25Scorer';
import { SEARCH_BM25_K1, SEARCH_BM25_B } from '@src/constants';

describe('search/BM25Scorer', () => {
  const scorer = new BM25ScorerImpl();

  beforeEach(() => {
    // Keep a stable test structure.
  });

  it('uses default query category profiles and boosts matched domains', () => {
    expect(scorer.detectQueryCategoryBoosts('debug breakpoint request')).toEqual(
      new Map([
        ['debugger', 1.6],
        ['v8-inspector', 1.2],
        ['network', 1.6],
        ['browser', 1.1],
      ]),
    );
  });

  it('routes emulator queries to native-emulator while Android stays ADB', () => {
    expect(scorer.detectQueryCategoryBoosts('run the function in an emulator')).toEqual(
      new Map([['native-emulator', 1.8]]),
    );
    expect(scorer.detectQueryCategoryBoosts('list android devices').get('adb-bridge')).toBe(1.6);
  });

  it('expands built-in CJK aliases using the default alias list', () => {
    expect(scorer.expandCjkAliasTokens('账号注册验证码')).toEqual(
      expect.arrayContaining(['account', 'user', 'register']),
    );
    expect(scorer.expandCjkAliasTokens('plain english')).toEqual([]);
  });

  it('tokenises separators, camelCase, and CJK text', () => {
    expect(scorer.tokenise('page_navigate userToken')).toEqual(
      expect.arrayContaining(['page', 'navigate', 'user', 'token', 'usertoken']),
    );
    expect(scorer.tokenise('api capture')).toEqual(expect.arrayContaining(['api', 'capture']));
  });

  it('canonicalises anti-debug left-hand terms to the catalog spelling', () => {
    const tokens = scorer.tokenise('anti-debugging checks');
    expect(tokens).toContain('antidebug');
    expect(tokens).not.toContain('debugging');
  });

  it('keeps WebGPU as a technology token without the broad web prefix', () => {
    const tokens = scorer.tokenise('dump a WebGPU pipeline');
    expect(tokens).toEqual(expect.arrayContaining(['webgpu', 'gpu', 'pipeline']));
    expect(tokens).not.toContain('web');
  });

  it('keeps WebRTC split tokens intact (protocol acronym)', () => {
    const tokens = scorer.tokenise('capture WebRTC data');
    expect(tokens).toEqual(expect.arrayContaining(['web', 'rtc', 'webrtc']));
  });

  it('returns the BM25 tuning constants', () => {
    expect(scorer.getK1()).toBe(SEARCH_BM25_K1);
    expect(scorer.getB()).toBe(SEARCH_BM25_B);
  });

  it('compiles and applies custom search config rules', () => {
    const customScorer = new BM25ScorerImpl({
      queryCategoryProfiles: [
        {
          pattern: '自定义查询',
          flags: 'i',
          domainBoosts: [{ domain: 'workflow', weight: 2.4 }],
        },
      ],
      cjkQueryAliases: [
        {
          pattern: '特征词',
          tokens: ['feature-flag'],
        },
      ],
    });

    expect(customScorer.detectQueryCategoryBoosts('自定义查询')).toEqual(
      new Map([['workflow', 2.4]]),
    );
    expect(customScorer.expandCjkAliasTokens('特征词')).toEqual(['feature-flag']);
  });

  it('ignores invalid custom search config rules', () => {
    const customScorer = new BM25ScorerImpl({
      queryCategoryProfiles: [
        {
          pattern: '[invalid',
          domainBoosts: [{ domain: 'workflow', weight: 2.4 }],
        },
      ],
      cjkQueryAliases: [
        {
          pattern: '[invalid',
          tokens: ['feature-flag'],
        },
      ],
    });

    expect(customScorer.detectQueryCategoryBoosts('自定义查询')).toEqual(new Map());
    expect(customScorer.expandCjkAliasTokens('特征词')).toEqual([]);
  });
});
