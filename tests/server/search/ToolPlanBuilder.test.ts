/**
 * The planner is the one place where "which tool next" is decided without an
 * LLM. So the claims under test are the ones a wrong answer would hide:
 * the closure reaches two hops, the budget actually binds, the order respects
 * declared transitions, and replanning reacts to the failure instead of
 * re-printing the same three steps.
 *
 * Fixtures are real tools from the curated graph (browser_launch → page_navigate
 * → page_click), so a graph edit that breaks these chains fails here rather
 * than in production.
 */
import { describe, expect, it } from 'vitest';
import type { Tool } from '@modelcontextprotocol/server';
import { buildToolPlan, type PlannerToolSource } from '@server/search/ToolPlanBuilder';
import { WorkflowTransitionGraph } from '@server/search/WorkflowTransitionGraph';
import { GENERATED_TOOL_DOMAIN_MAP } from '@server/registry/generated-tool-domains';

function makeTool(name: string, padding = ''): Tool {
  return {
    name,
    description: `tool ${name} ${padding}`,
    inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
  };
}

function makeSource(
  defs: ReadonlyArray<{ name: string; domain: string; padding?: string }>,
): PlannerToolSource {
  const tools = new Map(defs.map((def) => [def.name, makeTool(def.name, def.padding)]));
  const domains = new Map(defs.map((def) => [def.name, def.domain]));
  const byDomain = new Map<string, string[]>();
  for (const def of defs) {
    const bucket = byDomain.get(def.domain);
    if (bucket === undefined) byDomain.set(def.domain, [def.name]);
    else bucket.push(def.name);
  }
  return {
    domainOf: (name) => domains.get(name) ?? null,
    toolOf: (name) => tools.get(name),
    toolsInDomain: (domain) => byDomain.get(domain) ?? [],
  };
}

const BASE_DEFS = [
  { name: 'browser_launch', domain: 'browser' },
  { name: 'browser_attach', domain: 'browser' },
  { name: 'page_navigate', domain: 'browser' },
  { name: 'page_click', domain: 'browser' },
  { name: 'page_screenshot', domain: 'browser' },
  { name: 'page_evaluate', domain: 'browser' },
  { name: 'network_get_requests', domain: 'network' },
  { name: 'network_get_response_body', domain: 'network' },
  { name: 'network_export_har', domain: 'network' },
  // Not reachable from any of the seeds above — the budget and the
  // ordering assertions need a tool that exists but should not crowd the plan.
  { name: 'memory_scan', domain: 'memory' },
] as const;

function names(plan: ReturnType<typeof buildToolPlan>): string[] {
  return plan.candidates.map((candidate) => candidate.name);
}

describe('buildToolPlan', () => {
  it('rescales legacy raw seed scores onto the blended [0,1] scale', () => {
    const plan = buildToolPlan({
      seeds: [
        { name: 'browser_launch', score: 100, domain: 'browser' },
        { name: 'page_navigate', score: 50, domain: 'browser' },
      ],
      source: makeSource(BASE_DEFS),
    });

    expect(plan.candidates[0]?.name).toBe('browser_launch');
    expect(plan.candidates[0]?.score).toBe(1);
    expect(plan.candidates.find((candidate) => candidate.name === 'page_navigate')?.score).toBe(
      0.5,
    );
    for (const candidate of plan.candidates) {
      expect(candidate.score).toBeGreaterThanOrEqual(0);
      expect(candidate.score).toBeLessThanOrEqual(1);
    }
    for (const step of plan.steps) {
      expect(step.score).toBeGreaterThanOrEqual(0);
      expect(step.score).toBeLessThanOrEqual(1);
      expect(step.score).toBe(
        plan.candidates.find((candidate) => candidate.name === step.tool)?.score,
      );
    }
  });

  it('walks two hops and prices the second one lower than the first', () => {
    const plan = buildToolPlan({
      seeds: [{ name: 'browser_launch', score: 1, domain: 'browser' }],
      source: makeSource(BASE_DEFS),
      maxSteps: 3,
    });

    const hop1 = plan.candidates.find((candidate) => candidate.name === 'page_navigate')!;
    // browser_launch → page_navigate → page_click: no direct edge exists, so
    // reaching page_click at all is the closure working.
    const hop2 = plan.candidates.find((candidate) => candidate.name === 'page_click')!;
    expect(hop1.hop).toBe(1);
    expect(hop2.hop).toBe(2);
    expect(hop2.score).toBeLessThan(hop1.score);

    // network_get_response_body is two hops from the seed: browser_launch has
    // no network edge, so this asserts the closure does NOT invent a shortcut.
    expect(
      plan.candidates.some((candidate) => candidate.name === 'network_get_response_body'),
    ).toBe(false);
  });

  it('reaches a second-hop tool through a first-hop one, decayed', () => {
    const plan = buildToolPlan({
      seeds: [{ name: 'browser_launch', score: 1, domain: 'browser' }],
      source: makeSource(BASE_DEFS),
    });
    // page_evaluate has no edge from browser_launch: it is only reachable as
    // browser_launch → page_navigate → page_evaluate.
    const evaluate = plan.candidates.find((candidate) => candidate.name === 'page_evaluate')!;
    const navigate = plan.candidates.find((candidate) => candidate.name === 'page_navigate')!;
    expect(evaluate.hop).toBe(2);
    expect(evaluate.score).toBeLessThan(navigate.score * 0.45);
  });

  it('fills a domain the graph does not describe, by name kinship', () => {
    const source = makeSource([
      { name: 'deobfuscate_auto', domain: 'deobfuscator' },
      { name: 'deobfuscate_strings', domain: 'deobfuscator' },
      { name: 'deobfuscate_control_flow', domain: 'deobfuscator' },
      // Same domain, no shared word: the real catalog puts this first in the
      // roster, and offering it was the bug the gate fixes.
      { name: 'memory_scan', domain: 'deobfuscator' },
    ]);
    const plan = buildToolPlan({
      seeds: [{ name: 'deobfuscate_auto', score: 1, domain: 'deobfuscator' }],
      source,
    });
    // deobfuscate_auto declares no transitions, so its domain siblings are the
    // only way the plan can offer a next step.
    const siblings = plan.candidates.filter((candidate) => candidate.reason === 'domain-fill');
    expect(siblings.map((candidate) => candidate.name).toSorted()).toEqual([
      'deobfuscate_control_flow',
      'deobfuscate_strings',
    ]);
    expect(siblings.every((candidate) => candidate.score === 0.5)).toBe(true);
  });

  it('stops at the tool budget instead of returning everything reachable', () => {
    const plan = buildToolPlan({
      seeds: [{ name: 'browser_launch', score: 1, domain: 'browser' }],
      source: makeSource(BASE_DEFS),
      maxTools: 2,
    });
    expect(plan.candidates).toHaveLength(2);
    expect(plan.budget.tools).toBe(2);
    expect(plan.steps).toHaveLength(2);
  });

  it('stops at the token budget and says so in the accounting', () => {
    const fat = makeTool('page_navigate', 'x'.repeat(40_000));
    const source: PlannerToolSource = {
      domainOf: (name) =>
        name === 'browser_launch' ? 'browser' : name === 'page_navigate' ? 'browser' : null,
      toolOf: (name) =>
        name === 'browser_launch' ? makeTool(name) : name === 'page_navigate' ? fat : undefined,
      toolsInDomain: () => [],
    };
    const plan = buildToolPlan({
      seeds: [{ name: 'browser_launch', score: 1, domain: 'browser' }],
      source,
      maxTokens: 1_000,
    });
    // The seed costs ~30 tokens, the successor ~10k: only the seed fits.
    expect(names(plan)).toEqual(['browser_launch']);
    expect(plan.budget.tokens).toBeLessThanOrEqual(1_000);
  });

  it('orders a declared prerequisite before its successor', () => {
    const plan = buildToolPlan({
      seeds: [
        // The successor scores higher than its own prerequisite: a naive
        // score sort would put the step that needs the browser first.
        { name: 'page_click', score: 1, domain: 'browser' },
        { name: 'browser_launch', score: 0.4, domain: 'browser' },
      ],
      source: makeSource(BASE_DEFS),
    });
    const order = plan.steps.map((step) => step.tool);
    expect(order.indexOf('browser_launch')).toBeLessThan(
      order.indexOf('page_click') === -1 ? Infinity : order.indexOf('page_click'),
    );
    expect(plan.steps[0]!.step).toBe(1);
    expect(plan.steps.map((step) => step.step)).toEqual(plan.steps.map((_, index) => index + 1));
  });

  it('replans: drops the failed tool and prices in its alternatives and predecessors', () => {
    const source = makeSource(BASE_DEFS);
    const first = buildToolPlan({
      seeds: [{ name: 'browser_launch', score: 1, domain: 'browser' }],
      source,
    });
    expect(names(first)).toContain('page_navigate');

    const replanned = buildToolPlan({
      seeds: [{ name: 'browser_launch', score: 1, domain: 'browser' }],
      source,
      failure: { tool: 'page_navigate', error: 'net::ERR_CONNECTION_REFUSED' },
    });

    expect(names(replanned)).not.toContain('page_navigate');
    expect(replanned.replan).toMatchObject({
      failedTool: 'page_navigate',
      error: 'net::ERR_CONNECTION_REFUSED',
      excluded: true,
    });
    // The successor branch of the same predecessor (browser_launch) is the
    // branch not taken; the step that produced the input is the re-anchor.
    expect(replanned.replan!.addedAlternatives.length).toBeGreaterThan(0);
    expect(replanned.replan!.addedPredecessors).toContain('browser_launch');
    // and both are still callable choices, not just a record
    expect(replanned.steps.length).toBeGreaterThan(0);
    expect(replanned.steps.map((step) => step.tool)).not.toContain('page_navigate');
  });

  it('keeps every declared transition pointing at a registered tool', () => {
    const registered = new Set(Object.keys(GENERATED_TOOL_DOMAIN_MAP));
    const sources = WorkflowTransitionGraph.getDeclaredSources();
    const dangling: string[] = [];
    let edges = 0;
    for (const source of sources) {
      if (!registered.has(source)) dangling.push(`source:${source}`);
      for (const edge of WorkflowTransitionGraph.getSuccessorEdges(source)) {
        edges += 1;
        if (!registered.has(edge.targetTool)) dangling.push(edge.targetTool);
      }
    }
    expect(dangling).toEqual([]);
    // The curation is a deliberate, small graph — pin its size so growth is a
    // decision rather than an accident.
    expect(sources).toHaveLength(21);
    expect(edges).toBe(63);
  });
});
