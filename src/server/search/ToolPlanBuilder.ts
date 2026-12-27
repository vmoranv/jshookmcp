/**
 * One-shot tool planning: task → a short, ordered, budget-bounded plan.
 *
 * Why this exists. The discovery chain (`search_tools` → `describe_tool` →
 * `activate_tools` → call) costs a round trip per hop and mutates `tools/list`
 * on the way. A plan collapses the retrieval half into ONE call: seeds come
 * from the existing engine (no second ranker), the closure comes from the
 * curated transition graph (no new model of the domain), and the output is the
 * first few steps with the exact call for each.
 *
 * Deliberate limits:
 *  - Three steps, not a full DAG. Reverse engineering is exploratory; a plan
 *    that predicts step 7 is wrong about steps 4-6 as well. Recovery is
 *    `replan` with the failure as evidence, not a longer plan.
 *  - Pure functions only. No ctx, no engine, no activation side effects: the
 *    planner is unit-testable and a plan costs nothing but tokens.
 */
import type { Tool } from '@modelcontextprotocol/server';
import { WorkflowTransitionGraph } from '@server/search/WorkflowTransitionGraph';
import { estimateToolTokens } from '@server/MCPServer.search.helpers';

export const PLAN_MAX_TOOLS = 50;
export const PLAN_MAX_TOKENS = 30_000;
export const PLAN_MAX_STEPS = 3;
/** A second hop is a guess about a guess; keep it cheaper than a first hop. */
const SECOND_HOP_DECAY = 0.6;
/** A same-domain sibling with no declared edge: related, not sequential. */
const DOMAIN_FILL_FACTOR = 0.5;
/**
 * A same-domain tool only counts as a co-occurrence sibling when its name
 * shares a word with the seed. Measured against the real catalog: without this
 * gate a "set a breakpoint" seed offered `antidebug_bypass` first, because
 * that is simply the first entry of the domain roster.
 */
const DOMAIN_FILL_MIN_SHARED_WORDS = 1;
const DOMAIN_FILL_LIMIT = 3;
/** Replan re-anchors on the step that produced the failed input. */
const REPLAN_PREDECESSOR_FACTOR = 0.8;
const FALLBACK_LIMIT = 2;

export interface PlanSeed {
  readonly name: string;
  /** Blended search score in [0,1]. Raw magnitudes >1 are rescaled by the planner. */
  readonly score: number;
  readonly domain: string | null;
}

/** Everything the planner needs to know about the catalog, injected. */
export interface PlannerToolSource {
  domainOf(toolName: string): string | null;
  toolOf(toolName: string): Tool | undefined;
  /** Every tool in `domain`, in catalog order — the co-occurrence roster. */
  toolsInDomain(domain: string): readonly string[];
}

export interface PlanFailure {
  /** Tool whose step failed. Excluded from the next plan. */
  readonly tool: string;
  /** The error text, echoed back so the caller sees what the plan reacted to. */
  readonly error?: string;
}

export interface PlanCandidate {
  readonly name: string;
  readonly domain: string | null;
  /** Blended-scale plan confidence in [0,1]: seed score discounted by hop/edge. */
  readonly score: number;
  readonly hop: number;
  readonly reason:
    | 'seed'
    | 'transition'
    | 'domain-fill'
    | 'replan-alternative'
    | 'replan-predecessor';
}

export interface PlanStep {
  readonly step: number;
  readonly tool: string;
  readonly domain: string | null;
  /** Blended-scale plan confidence in [0,1], same value as the candidate. */
  readonly score: number;
  readonly reason: string;
  /** Same-domain alternatives if this step is unavailable or fails. */
  readonly fallbacks: readonly string[];
}

export interface PlanResult {
  readonly steps: readonly PlanStep[];
  /** Ordered by score; this is the closure the steps were chosen from. */
  readonly candidates: readonly PlanCandidate[];
  readonly budget: {
    readonly tools: number;
    readonly tokens: number;
    readonly maxTools: number;
    readonly maxTokens: number;
  };
  readonly replan: {
    readonly failedTool: string;
    readonly error: string | null;
    readonly excluded: boolean;
    readonly addedAlternatives: readonly string[];
    readonly addedPredecessors: readonly string[];
  } | null;
}

interface WorkingCandidate {
  name: string;
  domain: string | null;
  score: number;
  hop: number;
  reason: PlanCandidate['reason'];
}

function nameWords(toolName: string): ReadonlySet<string> {
  return new Set(toolName.split('_').filter((word) => word.length > 2));
}

function sharesNameWord(seedName: string, siblingName: string): boolean {
  const seedWords = nameWords(seedName);
  let shared = 0;
  for (const word of nameWords(siblingName)) {
    if (seedWords.has(word)) shared += 1;
  }
  return shared >= DOMAIN_FILL_MIN_SHARED_WORDS;
}

function round(score: number): number {
  return Math.round(score * 10_000) / 10_000;
}

/** Deterministic ordering: score desc, then name asc. */
function compareCandidates(a: WorkingCandidate, b: WorkingCandidate): number {
  if (b.score !== a.score) return b.score - a.score;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * Kahn layering over the selected set: a tool whose declared predecessor is
 * also selected comes after it. Cycles (the graph is curated, not guaranteed
 * acyclic) fall back to score order rather than being dropped.
 */
function topologicalOrder(selected: readonly WorkingCandidate[]): WorkingCandidate[] {
  const byName = new Map(selected.map((candidate) => [candidate.name, candidate]));
  const pending = new Map<string, Set<string>>();
  for (const candidate of selected) {
    const predecessors = new Set<string>();
    for (const other of selected) {
      if (other.name === candidate.name) continue;
      if (
        WorkflowTransitionGraph.getSuccessorEdges(other.name).some(
          (edge) => edge.targetTool === candidate.name,
        )
      ) {
        predecessors.add(other.name);
      }
    }
    pending.set(candidate.name, predecessors);
  }

  const ordered: WorkingCandidate[] = [];
  const remaining = new Set(pending.keys());
  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((name) => {
        const predecessors = pending.get(name)!;
        for (const predecessor of predecessors) {
          if (remaining.has(predecessor)) return false;
        }
        return true;
      })
      .map((name) => byName.get(name)!)
      .toSorted(compareCandidates);
    if (ready.length === 0) break; // cycle: everything left is appended below
    for (const candidate of ready) {
      ordered.push(candidate);
      remaining.delete(candidate.name);
    }
  }
  for (const name of remaining) ordered.push(byName.get(name)!);
  return ordered;
}

/**
 * Build a plan from search seeds.
 *
 * Score semantics, kept deliberately simple and inspectable:
 *  - seed          → its own blended search score
 *  - hop N         → parent score × edge weight (× SECOND_HOP_DECAY past hop 1)
 *  - domain-fill   → seed score × 0.5 (siblings only; no sequence evidence)
 *  - replan        → the failed tool's alternatives and predecessors, priced
 *                    against the same seed score so they can outrank leftovers
 *
 * The scale is the blended [0,1] search scale; legacy raw seed magnitudes are
 * rescaled before any discounting so the public contract stays comparable.
 *
 * Stages are separate functions: each one is a single decision, and the
 * complexity audit treats them separately from the orchestrator.
 */
export function buildToolPlan(input: {
  readonly seeds: readonly PlanSeed[];
  readonly source: PlannerToolSource;
  readonly failure?: PlanFailure;
  readonly maxTools?: number;
  readonly maxTokens?: number;
  readonly maxSteps?: number;
}): PlanResult {
  const maxTools = input.maxTools ?? PLAN_MAX_TOOLS;
  const maxTokens = input.maxTokens ?? PLAN_MAX_TOKENS;
  const maxSteps = input.maxSteps ?? PLAN_MAX_STEPS;

  const pool = createCandidatePool(input.source, input.failure?.tool ?? null);
  const seeds = seedCandidates(input.seeds, input.source, pool.consider);
  expandClosure(seeds, input.source, pool.consider);
  fillDomains(seeds, input.source, pool.candidates, pool.consider);
  const replan =
    input.failure === undefined
      ? null
      : replanAround(input.failure, seeds, input.source, pool.candidates, pool.consider);

  const { selected, tokens } = selectWithinBudget(
    pool.candidates,
    input.source,
    maxTools,
    maxTokens,
  );

  return {
    steps: assembleSteps(selected, maxSteps),
    candidates: selected.map(toPlanCandidate),
    budget: { tools: selected.length, tokens, maxTools, maxTokens },
    replan,
  };
}

interface CandidatePool {
  readonly candidates: Map<string, WorkingCandidate>;
  readonly consider: (candidate: WorkingCandidate) => void;
}

/**
 * One entry point for "does this candidate earn a place in the pool".
 * Unknown tools are dropped here, not at every call site: the curated graph
 * still names tools that a filtered catalog (search tier) does not expose.
 */
function createCandidatePool(source: PlannerToolSource, failedTool: string | null): CandidatePool {
  const candidates = new Map<string, WorkingCandidate>();
  const consider = (candidate: WorkingCandidate): void => {
    if (candidate.name === failedTool) return;
    if (source.toolOf(candidate.name) === undefined) return;
    const existing = candidates.get(candidate.name);
    if (existing !== undefined && existing.score >= candidate.score) return;
    candidates.set(candidate.name, {
      ...candidate,
      domain: candidate.domain ?? source.domainOf(candidate.name),
      score: round(candidate.score),
    });
  };
  return { candidates, consider };
}

function seedCandidates(
  seeds: readonly PlanSeed[],
  source: PlannerToolSource,
  consider: (candidate: WorkingCandidate) => void,
): WorkingCandidate[] {
  let maxSeedScore = 0;
  for (const seed of seeds) {
    if (Number.isFinite(seed.score) && seed.score > maxSeedScore) maxSeedScore = seed.score;
  }
  // Production seeds are already blended [0,1]. Rescale defensively so a legacy
  // or stubbed engine returning raw retrieval magnitudes still yields the same
  // public score contract, preserving relative seed distance.
  const scale = maxSeedScore > 1 ? 1 / maxSeedScore : 1;

  const working: WorkingCandidate[] = [];
  for (const seed of seeds) {
    if (!Number.isFinite(seed.score) || seed.score <= 0) continue;
    const candidate: WorkingCandidate = {
      name: seed.name,
      domain: seed.domain ?? source.domainOf(seed.name),
      score: seed.score * scale,
      hop: 0,
      reason: 'seed',
    };
    working.push(candidate);
    consider(candidate);
  }
  return working.toSorted(compareCandidates);
}

/** Two hops over the curated graph; the second is discounted. */
function expandClosure(
  seeds: readonly WorkingCandidate[],
  source: PlannerToolSource,
  consider: (candidate: WorkingCandidate) => void,
): void {
  let frontier: readonly WorkingCandidate[] = seeds;
  for (let hop = 1; hop <= 2 && frontier.length > 0; hop += 1) {
    const decay = hop === 1 ? 1 : SECOND_HOP_DECAY;
    const next: WorkingCandidate[] = [];
    for (const parent of frontier) {
      for (const edge of WorkflowTransitionGraph.getSuccessorEdges(parent.name)) {
        if (edge.targetTool === parent.name) continue;
        const candidate: WorkingCandidate = {
          name: edge.targetTool,
          domain: source.domainOf(edge.targetTool),
          score: parent.score * edge.weight * decay,
          hop,
          reason: 'transition',
        };
        consider(candidate);
        next.push(candidate);
      }
    }
    frontier = next;
  }
}

/**
 * Co-occurrence fill for domains the graph does not describe. Without it a
 * domain with no declared edges contributes one tool and the agent has to
 * rediscover its siblings hop by hop.
 */
function fillDomains(
  seeds: readonly WorkingCandidate[],
  source: PlannerToolSource,
  known: ReadonlyMap<string, WorkingCandidate>,
  consider: (candidate: WorkingCandidate) => void,
): void {
  const edgeless = seeds
    .filter((seed) => WorkflowTransitionGraph.getSuccessorEdges(seed.name).length === 0)
    .slice(0, 2);
  for (const seed of edgeless) {
    if (seed.domain === null) continue;
    let added = 0;
    for (const sibling of source.toolsInDomain(seed.domain)) {
      if (added >= DOMAIN_FILL_LIMIT) break;
      if (sibling === seed.name || known.has(sibling)) continue;
      if (!sharesNameWord(seed.name, sibling)) continue;
      consider({
        name: sibling,
        domain: seed.domain,
        score: seed.score * DOMAIN_FILL_FACTOR,
        hop: 1,
        reason: 'domain-fill',
      });
      added += 1;
    }
  }
}

/**
 * Alternatives and re-anchors around the failed step. The predecessor was
 * producing the failed step's input, so it is a legitimate place to restart;
 * its other successors are the branches that were never taken.
 */
function replanAround(
  failure: PlanFailure,
  seeds: readonly WorkingCandidate[],
  source: PlannerToolSource,
  known: ReadonlyMap<string, WorkingCandidate>,
  consider: (candidate: WorkingCandidate) => void,
): NonNullable<PlanResult['replan']> {
  const bestSeedScore = seeds[0]?.score ?? 0;
  const alternatives = new Set<string>();
  const predecessors = new Set<string>();

  for (const predecessor of WorkflowTransitionGraph.getPredecessorTools(failure.tool)) {
    const anchor = known.get(predecessor);
    if (anchor !== undefined) {
      predecessors.add(predecessor);
      consider({
        name: predecessor,
        domain: anchor.domain,
        score: Math.max(anchor.score, bestSeedScore * REPLAN_PREDECESSOR_FACTOR),
        hop: anchor.hop,
        reason: 'replan-predecessor',
      });
    }
    const base = known.get(predecessor)?.score ?? bestSeedScore;
    for (const edge of WorkflowTransitionGraph.getSuccessorEdges(predecessor)) {
      if (edge.targetTool === failure.tool) continue;
      if (source.toolOf(edge.targetTool) === undefined) continue;
      alternatives.add(edge.targetTool);
      consider({
        name: edge.targetTool,
        domain: source.domainOf(edge.targetTool),
        score: base * edge.weight,
        hop: 1,
        reason: 'replan-alternative',
      });
    }
  }

  return {
    failedTool: failure.tool,
    error: failure.error ?? null,
    excluded: true,
    addedAlternatives: [...alternatives].toSorted(),
    addedPredecessors: [...predecessors].toSorted(),
  };
}

/**
 * Greedy selection, not eviction: take the best-scoring candidates while both
 * caps hold. A candidate that does not fit the token budget is skipped, not
 * used to displace one that already fits.
 */
function selectWithinBudget(
  candidates: ReadonlyMap<string, WorkingCandidate>,
  source: PlannerToolSource,
  maxTools: number,
  maxTokens: number,
): { selected: WorkingCandidate[]; tokens: number } {
  const selected: WorkingCandidate[] = [];
  let tokens = 0;
  for (const candidate of [...candidates.values()].toSorted(compareCandidates)) {
    if (selected.length >= maxTools) break;
    const tool = source.toolOf(candidate.name);
    if (tool === undefined) continue;
    const cost = estimateToolTokens(tool);
    if (tokens + cost > maxTokens) continue;
    selected.push(candidate);
    tokens += cost;
  }
  return { selected, tokens };
}

function assembleSteps(selected: readonly WorkingCandidate[], maxSteps: number): PlanStep[] {
  return topologicalOrder(selected)
    .slice(0, maxSteps)
    .map((candidate, index) => ({
      step: index + 1,
      tool: candidate.name,
      domain: candidate.domain,
      score: round(candidate.score),
      reason: describeCandidate(candidate),
      fallbacks: selected
        .filter((other) => other.name !== candidate.name && other.domain === candidate.domain)
        .slice(0, FALLBACK_LIMIT)
        .map((other) => other.name),
    }));
}

function describeCandidate(candidate: WorkingCandidate): string {
  const score = round(candidate.score);
  return candidate.reason === 'seed'
    ? `seed (blended score ${score})`
    : `${candidate.reason} (hop ${candidate.hop}, score ${score})`;
}

function toPlanCandidate(candidate: WorkingCandidate): PlanCandidate {
  return {
    name: candidate.name,
    domain: candidate.domain,
    score: candidate.score,
    hop: candidate.hop,
    reason: candidate.reason,
  };
}
