/**
 * Judgment-audit invariants.
 *
 * The audit is the input to any relabeling decision, so it must not silently
 * agree with itself: the counts have to partition the cases, and the fixture
 * corpus (where every expectation was authored) must report no unsatisfiable
 * judgments. A regression in either would make a relabeling pass look cleaner
 * than it is.
 */
import { describe, expect, it } from 'vitest';

import { runJudgmentAudit } from '../../../scripts/search-tune/judgment-audit';

describe('search-tune/judgment-audit', () => {
  it('partitions the fixture cases and finds every expectation satisfiable', async () => {
    const audit = await runJudgmentAudit('fixture');
    expect(audit.corpus).toBe('fixture');
    expect(audit.unsatisfiable).toEqual([]);
    // hit + misses must cover every case, and the verdict split must cover the misses.
    const { hit, sibling, crossFamily } = audit.counts;
    expect(hit + audit.misses.length).toBe(audit.caseCount);
    expect(sibling + crossFamily).toBe(audit.misses.length);
    expect(audit.misses.every((row) => row.verdict !== 'hit')).toBe(true);
    expect(audit.misses.every((row) => row.rank !== 1)).toBe(true);
  });

  it('scores family-extended judgments no worse than the shipped ones', async () => {
    // A sibling set is a superset of the expected tools by construction, so a
    // lower family score would mean the closure is broken.
    const audit = await runJudgmentAudit('fixture');
    const { original, familyExtended } = audit.aggregate;
    expect(familyExtended.mrr).toBeGreaterThanOrEqual(original.mrr);
    expect(familyExtended.pAt1).toBeGreaterThanOrEqual(original.pAt1);
    expect(familyExtended.pAt3).toBeGreaterThanOrEqual(original.pAt3);
  });
});
