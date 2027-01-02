/**
 * `plan` — one-shot, budget-bounded tool plan for a task.
 *
 * The retrieval half of discovery (`search_tools` → `describe_tool` →
 * `activate_tools`) costs a round trip per hop and mutates `tools/list`. This
 * handler replaces that with a single call that returns the first three steps
 * plus the exact `call_tool` invocation for each. It never activates anything:
 * `call_tool` works without activation, and planning must stay side-effect
 * free so a plan can be discarded for free.
 *
 * Replanning is the same call with `failure: { tool, error }` — the failed
 * tool is dropped from the candidate pool and its declared alternatives and
 * predecessors are priced into the next plan.
 */
import type { MCPServerContext } from '@server/MCPServer.context';
import { R } from '@server/domains/shared/ResponseBuilder';
import { argString } from '@server/domains/shared/parse-args';
import { ToolError } from '@errors/ToolError';
import type { ToolResponse } from '@server/types';
import { buildCallToolCommand } from '@server/ToolRouter.renderer';
import { loadSearchCatalog } from '@server/registry/SearchCatalog';
import {
  getBaseTier,
  getReachableToolNames,
  getSearchEngine,
  getVisibleDomainsForTier,
} from '@server/MCPServer.search.helpers';
import { buildToolPlan, type PlanFailure } from '@server/search/ToolPlanBuilder';

/**
 * Seeds per plan. Larger than a `search_tools` top-K on purpose: the closure
 * can only chain what it can see, and 12 seeds still cost one BM25 pass.
 */
const PLAN_SEED_TOP_K = 12;
/** Candidates echoed back. The budget counts them all; the payload does not. */
const PLAN_CANDIDATES_SHOWN = 12;

function parseFailure(raw: unknown): PlanFailure | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'string') {
    // Clients that stringify nested arguments send '{"tool":"…"}'.
    try {
      return parseFailure(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }
  if (typeof raw !== 'object') return undefined;
  const candidate = raw as { tool?: unknown; error?: unknown };
  if (typeof candidate.tool !== 'string' || candidate.tool.trim() === '') return undefined;
  return {
    tool: candidate.tool.trim(),
    ...(typeof candidate.error === 'string' ? { error: candidate.error } : {}),
  };
}

export async function handlePlan(
  ctx: MCPServerContext,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  const task = argString(args, 'task')?.trim() ?? '';
  if (task === '') {
    throw new ToolError('VALIDATION', 'task is required (a short description of the goal)', {
      toolName: 'plan',
    });
  }
  const failure = parseFailure(args['failure']);

  const engine = await getSearchEngine(ctx);
  const seeds = await engine.search(
    task,
    PLAN_SEED_TOP_K,
    getReachableToolNames(ctx),
    getVisibleDomainsForTier(ctx),
    getBaseTier(ctx),
  );

  const catalog = await loadSearchCatalog();
  const extensionTools = ctx.extensionToolsByName;
  const domainRoster = new Map<string, string[]>();
  const domainRosterSeen = new Map<string, Set<string>>();

  const addToRoster = (domain: string, toolName: string): void => {
    let seen = domainRosterSeen.get(domain);
    if (seen === undefined) {
      seen = new Set<string>();
      domainRosterSeen.set(domain, seen);
    }
    if (seen.has(toolName)) return;
    seen.add(toolName);
    const bucket = domainRoster.get(domain);
    if (bucket === undefined) domainRoster.set(domain, [toolName]);
    else bucket.push(toolName);
  };

  for (const entry of catalog.entries) {
    const extRecord = extensionTools?.get(entry.tool.name);
    addToRoster(extRecord?.domain ?? entry.domain, entry.tool.name);
  }
  if (extensionTools) {
    for (const [name, record] of extensionTools) {
      addToRoster(record.domain, name);
    }
  }

  const resolveDomain = (name: string): string | null =>
    extensionTools?.get(name)?.domain ?? catalog.domainByToolName.get(name) ?? null;
  const resolveTool = (name: string) =>
    extensionTools?.get(name)?.tool ?? catalog.toolByName.get(name);

  const plan = buildToolPlan({
    seeds: seeds.map((seed) => ({ name: seed.name, score: seed.score, domain: seed.domain })),
    source: {
      domainOf: resolveDomain,
      toolOf: resolveTool,
      toolsInDomain: (domain) => domainRoster.get(domain) ?? [],
    },
    ...(failure !== undefined ? { failure } : {}),
  });

  const steps = plan.steps.map((step) => ({
    ...step,
    callCommand: buildCallToolCommand(
      step.tool,
      resolveTool(step.tool)?.inputSchema ?? { type: 'object' },
    ),
  }));

  return R.ok()
    .set('task', task)
    .set('steps', steps)
    .set('candidates', plan.candidates.slice(0, PLAN_CANDIDATES_SHOWN))
    .set('candidateCount', plan.candidates.length)
    .set('budget', plan.budget)
    .set('replan', plan.replan)
    .set(
      'note',
      'Steps are calls, not activations: call_tool works without activating. ' +
        'Pass failure: { tool, error } to replan after a step fails.',
    )
    .json();
}
