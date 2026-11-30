/**
 * Domain-mention predicate (src/server/search/DomainMention.ts).
 *
 * The multiplier it gates is measured across corpora; the predicate only has
 * to answer "did the query name this family", including the boundary plural.
 */
import { describe, expect, it } from 'vitest';
import { foldPluralTokens, matchesDomainName } from '@server/search/DomainMention';

const parts = (domain: string): string[] => domain.split(/[^a-z0-9]+/).filter(Boolean);

describe('foldPluralTokens', () => {
  it('folds a boundary plural onto the singular stem', () => {
    const folded = foldPluralTokens(['processes', 'browser', 'network']);
    expect(folded.has('process')).toBe(true);
    expect(folded.has('browser')).toBe(true);
  });
});

describe('matchesDomainName', () => {
  it('matches a domain word named in the query', () => {
    expect(matchesDomainName(parts('proxy'), foldPluralTokens(['http', 'proxy']))).toBe(true);
    expect(matchesDomainName(parts('binary-instrument'), foldPluralTokens(['elf']))).toBe(false);
  });

  it('matches through the boundary plural', () => {
    // Naming the domain is what "list running processes" does for the process
    // family, where the query word is plural and the domain name is not.
    expect(matchesDomainName(parts('process'), foldPluralTokens(['processes']))).toBe(true);
  });

  it('matches the verb stem of a domain word', () => {
    // "networking" folds to "network": the same family, so it counts.
    expect(matchesDomainName(parts('network'), foldPluralTokens(['networking']))).toBe(true);
  });

  it('does not match an unrelated word', () => {
    expect(matchesDomainName(parts('proxy'), foldPluralTokens(['browser', 'history']))).toBe(false);
  });
});
