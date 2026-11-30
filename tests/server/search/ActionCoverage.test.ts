/**
 * Action coverage (src/server/search/ActionCoverage.ts) decides the final head
 * order for workflow-shaped queries, after the router's context rerank. The
 * measured contract: rank 1 is never displaced, and a second action is only
 * promoted when the query actually names one.
 */
import { describe, expect, it } from 'vitest';
import { extractActionVerbs, promoteActionCoverage } from '@server/search/ActionCoverage';

const names = (results: readonly { name: string }[]): string[] => results.map((r) => r.name);

const tool = (name: string) => ({ name });

describe('extractActionVerbs', () => {
  it('keeps query order and drops duplicates', () => {
    expect(extractActionVerbs('switch browser tab select page index list tabs')).toEqual([
      'switch',
      'select',
      'list',
    ]);
    expect(extractActionVerbs('click then click again')).toEqual(['click']);
  });

  it('ignores words that are nouns in this catalog', () => {
    // `submit` / `request` name the object of the action here, not an action.
    expect(extractActionVerbs('click the submit button on the confirmation dialog')).toEqual([
      'click',
    ]);
    expect(extractActionVerbs('capture every network request body the page sent')).toEqual([
      'capture',
    ]);
  });
});

describe('promoteActionCoverage', () => {
  const ranked = [
    tool('browser_select_tab'),
    tool('tab_workflow'),
    tool('browser_attach'),
    tool('page_reload'),
    tool('browser_list_tabs'),
  ];

  it('keeps rank 1 and promotes the next named action', () => {
    expect(
      names(promoteActionCoverage(ranked, 'switch browser tab select page index list tabs')),
    ).toEqual([
      'browser_select_tab',
      'browser_list_tabs',
      'tab_workflow',
      'browser_attach',
      'page_reload',
    ]);
  });

  it('leaves single-action queries untouched', () => {
    expect(names(promoteActionCoverage(ranked, 'select a browser tab'))).toEqual(names(ranked));
  });

  it('leaves short two-verb phrases untouched', () => {
    // "click then type" is one task, not a workflow.
    expect(names(promoteActionCoverage(ranked, 'click then type'))).toEqual(names(ranked));
  });

  it('does not promote a tool that no action verb names', () => {
    const results = [tool('page_click'), tool('page_type'), tool('page_reload')];
    // `evaluate` is a verb but no candidate carries it.
    expect(
      names(promoteActionCoverage(results, 'click the box, type a reply, then evaluate it')),
    ).toEqual(['page_click', 'page_type', 'page_reload']);
  });

  it('is idempotent', () => {
    const query = 'switch browser tab select page index list tabs';
    const once = promoteActionCoverage(ranked, query);
    expect(names(promoteActionCoverage(once, query))).toEqual(names(once));
  });
});
