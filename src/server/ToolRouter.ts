/**
 * ToolRouter — Thin orchestrator for tool routing.
 *
 * Delegates to 4 focused sub-modules:
 *   ToolRouter.intent    — intent classification and workflow detection
 *   ToolRouter.probe    — runtime state probing and tool accessors
 *   ToolRouter.policy   — routing policy, reranking, and sequence builders
 *   ToolRouter.renderer — command rendering and example-arg generation
 *
 * Only the orchestration logic and public types live here.
 */
import type { Tool } from '@modelcontextprotocol/server';
import { logger } from '@utils/logger';
import { type ToolSearchEngine, type ToolSearchResult } from '@server/ToolSearch';
import { ensureWorkflowsLoaded } from '@server/extensions/ExtensionManager';
import { enforceNonIncreasingScores } from '@server/search/ToolSearchEngine.helpers';
import {
  getBaseTier,
  getReachableToolNames,
  getVisibleDomainsForTier,
} from '@server/MCPServer.search.helpers';

// ── Types (re-exported from sub-modules for backward compatibility) ──

import type { WorkflowRule, RoutedWorkflowMatch } from '@server/ToolRouter.intent';
import type { RoutingState } from '@server/ToolRouter.probe';

// Sub-module re-exports (public API surface)

export type { WorkflowRule, RoutedWorkflowMatch };
export type { RoutingState };

// ── Request / Response types ──

import type { WorkflowRouteMetadata } from '@server/workflows/WorkflowContract';

export interface RouterRequest {
  /** Natural language description of the task */
  task: string;
  /** Optional context hints */
  context?: {
    /** Domain preference (e.g., 'browser', 'network') */
    preferredDomain?: string;
    /** Whether to auto-activate tools */
    autoActivate?: boolean;
    /** Maximum number of recommendations */
    maxRecommendations?: number;
  };
}

export interface RouterResponse {
  /** Recommended tools with activation status */
  recommendations: Array<{
    name: string;
    domain: string | null;
    description: string;
    inputSchema: Tool['inputSchema'];
    /**
     * Final recommendation confidence in [0,1]. Search-derived hits keep their
     * blended search score; structurally promoted tools are pinned at 1.0.
     * Scores are clamped non-increasing to match the recommended order.
     */
    score: number;
    isActive: boolean;
    /** Activation command if not active */
    activationCommand?: string;
    /** Direct call_tool command template */
    callCommand?: string;
    /** Prerequisite checks — what must be satisfied before using this tool */
    prerequisites?: Array<{
      condition: string;
      /** null indicates guidance that cannot be checked against routing state. */
      satisfied: boolean | null;
      advisoryOnly?: true;
      fix: string;
    }>;
  }>;
  /** Structured next actions */
  nextActions: Array<{
    step: number;
    action: 'activate' | 'call';
    toolName?: string;
    command: string;
    exampleArgs?: Record<string, unknown>;
    description: string;
  }>;
  /** Workflow hint */
  workflowHint?: string;
  /** Routed workflow preset matched for the task, if any */
  routeMatch?: {
    kind: WorkflowRouteMetadata['kind'];
    id: string;
    name: string;
    description: string;
    confidence: number;
    matchedPattern: string;
    requiredDomains: string[];
    steps: Array<{
      id: string;
      toolName: string;
      domain: string | null;
      description: string;
      prerequisites: string[];
      parallel?: boolean;
      isActive: boolean;
    }>;
  };
  /** Whether the handler warmed or activated any recommendation */
  autoActivated?: boolean;
  /** Recommendation names callable through call_tool after warming/activation */
  activatedNames?: string[];
  /** Hint telling clients to use call_tool for warmed tools absent from tools/list */
  callToolHint?: string;
}

// ── Sub-module imports ──

import {
  detectWorkflowIntent,
  matchWorkflowRoute,
  isBrowserOrNetworkTask,
  isMaintenanceTask,
  isStatelessComputeTask,
  detectCrossDomainFromDependencies,
} from '@server/ToolRouter.intent';

import {
  getAvailableToolNames,
  getRoutingState,
  isToolActive,
  getToolDomainFromContext,
  getToolInputSchema,
} from '@server/ToolRouter.probe';

import {
  getEffectivePrerequisites,
  buildWorkflowToolSequence,
  buildPresetRecommendations,
  buildStatelessComputeRecommendations,
  buildWorkflowRouteRecommendation,
  buildRouteMatchMetadata,
  rerankResultsForContext,
} from '@server/ToolRouter.policy';
import { promoteActionCoverage } from '@server/search/ActionCoverage';

import { buildCallToolCommand, generateExampleArgs } from '@server/ToolRouter.renderer';

// ── Main Router Orchestrator ──

/** Merge a promoted tool list ahead of the raw search results, dropping duplicates. */
function promoteAheadOfSearch(
  promoted: ToolSearchResult[],
  searchResults: ToolSearchResult[],
): ToolSearchResult[] {
  const promotedNames = new Set(promoted.map((tool) => tool.name));
  const otherResults = searchResults.filter((result) => !promotedNames.has(result.name));
  return [...promoted, ...otherResults];
}

/**
 * Turn a detected workflow, route, or cross-domain cluster into an ordered
 * recommendation list. Falls back to the raw search results when nothing
 * structural matched.
 */
function assembleRoutedResults(
  task: string,
  ctx: import('@server/MCPServer.context').MCPServerContext,
  searchResults: ToolSearchResult[],
  availableToolNames: Set<string>,
  routingState: RoutingState,
  workflow: WorkflowRule | null,
  routeMatch: ReturnType<typeof matchWorkflowRoute>,
  crossDomainPattern: ReturnType<typeof detectCrossDomainFromDependencies>,
): {
  results: ToolSearchResult[];
  presetPlannedToolNames: Set<string> | null;
  promotedNames: ReadonlySet<string>;
} {
  let presetPlannedToolNames: Set<string> | null = null;
  let promotedNames: ReadonlySet<string> = new Set();
  let results: ToolSearchResult[];

  if (crossDomainPattern) {
    const workflowTools = crossDomainPattern.tools
      .filter((name) => availableToolNames.has(name))
      .map((name, index) => ({
        name,
        domain: getToolDomainFromContext(name, ctx),
        shortDescription:
          searchResults.find((r) => r.name === name)?.shortDescription ??
          ctx.extensionToolsByName.get(name)?.tool.description ??
          '',
        score: crossDomainPattern.priority - index * 0.01,
        isActive: isToolActive(name, ctx),
      }));
    promotedNames = new Set(workflowTools.map((tool) => tool.name));
    results = promoteAheadOfSearch(workflowTools, searchResults);
    logger.info('[ToolRouter] Cross-domain workflow detected', {
      pattern: crossDomainPattern.id,
      domains: crossDomainPattern.domains,
    });
  } else if (routeMatch?.workflow.route.kind === 'preset') {
    const presetTools = buildPresetRecommendations(
      routeMatch,
      routingState,
      ctx,
      availableToolNames,
    );
    presetPlannedToolNames = new Set(presetTools.map((tool) => tool.name));
    promotedNames = presetPlannedToolNames;
    results = promoteAheadOfSearch(presetTools, searchResults);
  } else if (routeMatch?.workflow.route.kind === 'workflow') {
    const workflowResult = buildWorkflowRouteRecommendation(routeMatch, ctx);
    promotedNames = new Set([workflowResult.name]);
    results = promoteAheadOfSearch([workflowResult], searchResults);
  } else if (workflow) {
    const statelessWorkflow = isStatelessComputeTask(task);
    const workflowSequence = buildWorkflowToolSequence(workflow, routingState, availableToolNames);
    const workflowTools = workflowSequence.map((name, index) => ({
      name,
      domain: getToolDomainFromContext(name, ctx),
      shortDescription:
        searchResults.find((r) => r.name === name)?.shortDescription ??
        ctx.extensionToolsByName.get(name)?.tool.description ??
        '',
      score: (statelessWorkflow ? 90 : workflow.priority) - index * 0.01,
      isActive: isToolActive(name, ctx),
    }));
    promotedNames = new Set(workflowTools.map((tool) => tool.name));
    results = promoteAheadOfSearch(workflowTools, searchResults);
  } else if (task && !isBrowserOrNetworkTask(task, workflow) && !isMaintenanceTask(task)) {
    const statelessRecommendations = buildStatelessComputeRecommendations(
      task,
      ctx,
      availableToolNames,
    );
    if (statelessRecommendations.length > 0) {
      promotedNames = new Set(statelessRecommendations.map((tool) => tool.name));
      results = promoteAheadOfSearch(statelessRecommendations, searchResults);
    } else {
      results = [...searchResults];
    }
  } else {
    results = [...searchResults];
  }

  return { results, presetPlannedToolNames, promotedNames };
}

function resolveWorkflowRunner(
  recommendations: RouterResponse['recommendations'],
  routeMatchMetadata: { readonly id: string },
  ctx: import('@server/MCPServer.context').MCPServerContext,
): { isActive: boolean; inputSchema: Tool['inputSchema'] } {
  const recommendation = recommendations.find((entry) => entry.name === 'run_extension_workflow');
  if (!recommendation) {
    logger.warn('[ToolRouter] Workflow runner missing from recommendations', {
      workflowId: routeMatchMetadata.id,
    });
  }
  // rerankResultsForContext + slice(0, recommendationLimit) can drop the runner
  // from the recommendation list. Fall back to registry probes so a routed
  // workflow still yields actionable steps instead of throwing.
  return {
    isActive: recommendation?.isActive ?? isToolActive('run_extension_workflow', ctx),
    inputSchema:
      recommendation?.inputSchema ??
      getToolInputSchema('run_extension_workflow', ctx) ??
      ({ type: 'object' } as Tool['inputSchema']),
  };
}

export async function routeToolRequest(
  request: RouterRequest,
  ctx: import('@server/MCPServer.context').MCPServerContext,
  searchEngine: ToolSearchEngine,
): Promise<RouterResponse> {
  const { task, context = {} } = request;
  const maxRecommendations = context.maxRecommendations || 5;

  logger.info('[ToolRouter] Routing request', { task, context });

  await ensureWorkflowsLoaded(ctx);
  const workflow = detectWorkflowIntent(task);
  const activeNames = getReachableToolNames(ctx);
  const visibleDomains = getVisibleDomainsForTier(ctx);
  const routingState = await getRoutingState(ctx);
  const availableToolNames = getAvailableToolNames(ctx);
  const routeMatch = matchWorkflowRoute(task, ctx);
  const searchResults = await searchEngine.search(
    task,
    maxRecommendations * 2,
    activeNames,
    visibleDomains,
    getBaseTier(ctx),
  );
  // Public route scores reuse the search blended score for search-derived hits;
  // structural promotions are policy picks and sit at 1.0. Internal reranking
  // still uses the retrieval scale (see ToolRouter.policy).
  const blendedScoreByName = new Map(searchResults.map((result) => [result.name, result.score]));

  // When nothing structural matched, the raw search results stand.
  const crossDomainPattern =
    !routeMatch && !workflow
      ? detectCrossDomainFromDependencies(searchResults.slice(0, 10), availableToolNames)
      : null;

  const assembled = assembleRoutedResults(
    task,
    ctx,
    searchResults,
    availableToolNames,
    routingState,
    workflow,
    routeMatch,
    crossDomainPattern,
  );
  let finalResults = assembled.results;
  const presetPlannedToolNames = assembled.presetPlannedToolNames;

  const dedupedResults: ToolSearchResult[] = [];
  const seenNames = new Set<string>();
  for (const result of finalResults) {
    if (seenNames.has(result.name)) continue;
    seenNames.add(result.name);
    dedupedResults.push(result);
  }
  finalResults = rerankResultsForContext(dedupedResults, task, workflow, routingState);

  if (context.preferredDomain && finalResults.length > 0) {
    const domainBoostFactor = 1.15;
    finalResults = finalResults.map((result) => ({
      ...result,
      score:
        result.domain === context.preferredDomain ? result.score * domainBoostFactor : result.score,
    }));
    finalResults.sort((a, b) => b.score - a.score);
    // The domain boost re-sorts by score and would undo the action coverage
    // applied by rerankResultsForContext; the coverage step is idempotent.
    finalResults = promoteActionCoverage(finalResults, task);
  }

  const recommendationLimit = Math.max(maxRecommendations, presetPlannedToolNames?.size ?? 0);
  const slicedResults = finalResults.slice(0, recommendationLimit);
  const scoredResults = enforceNonIncreasingScores(
    slicedResults.map((result) => ({
      ...result,
      score: assembled.promotedNames.has(result.name)
        ? 1
        : (blendedScoreByName.get(result.name) ?? 0),
    })),
  );
  const routeMatchMetadata = routeMatch ? buildRouteMatchMetadata(routeMatch, ctx) : undefined;

  const recommendations = scoredResults.map((result) => {
    const schema = getToolInputSchema(result.name, ctx);
    const toolIsActive = isToolActive(result.name, ctx);

    const recommendation: RouterResponse['recommendations'][0] = {
      name: result.name,
      domain: result.domain,
      description: result.shortDescription,
      inputSchema: schema || { type: 'object' },
      score: result.score,
      isActive: toolIsActive,
      callCommand: buildCallToolCommand(result.name, schema || { type: 'object' }),
    };

    if (!toolIsActive) {
      recommendation.activationCommand = `activate_tools with names: ["${result.name}"]`;
    }

    const prereqs = getEffectivePrerequisites()[result.name];
    if (prereqs && prereqs.length > 0) {
      recommendation.prerequisites = prereqs.map((p) => ({
        condition: p.condition,
        ...(p.advisoryOnly
          ? { advisoryOnly: true as const, satisfied: null }
          : { satisfied: p.check(routingState) }),
        fix: p.fix,
      }));
    }

    return recommendation;
  });

  const nextActions: RouterResponse['nextActions'] = [];
  const presetRecommendations = presetPlannedToolNames
    ? recommendations.filter((recommendation) => presetPlannedToolNames.has(recommendation.name))
    : [];
  const inactiveTools = (
    presetRecommendations.length > 0 ? presetRecommendations : recommendations
  ).filter((recommendation) => !recommendation.isActive);

  const activationCandidates = (() => {
    if (
      presetRecommendations.length > 0 ||
      !isBrowserOrNetworkTask(task, workflow) ||
      isMaintenanceTask(task)
    ) {
      return inactiveTools;
    }
    const nonMaintenanceTools = inactiveTools.filter((tool) => tool.domain !== 'maintenance');
    return nonMaintenanceTools.length > 0 ? nonMaintenanceTools : inactiveTools;
  })();

  if (routeMatchMetadata?.kind === 'preset' && presetRecommendations.length > 0) {
    let stepNumber = 1;
    if (activationCandidates.length > 0) {
      nextActions.push({
        step: stepNumber++,
        action: 'activate',
        toolName: activationCandidates.length === 1 ? activationCandidates[0]!.name : undefined,
        command: `activate_tools with names: [${activationCandidates.map((tool) => `"${tool.name}"`).join(', ')}]`,
        description:
          `Activate ${activationCandidates.length} preset tool` +
          `${activationCandidates.length === 1 ? '' : 's'} for ` +
          `${routeMatchMetadata!.name}`,
      });
    }

    const bootstrapRecommendations = recommendations.filter(
      (recommendation) =>
        recommendation.name === 'browser_launch' || recommendation.name === 'browser_attach',
    );
    for (const bootstrap of bootstrapRecommendations) {
      nextActions.push({
        step: stepNumber++,
        action: 'call',
        toolName: bootstrap.name,
        command: bootstrap.name,
        exampleArgs: generateExampleArgs(bootstrap.inputSchema),
        description: bootstrap.description,
      });
    }

    for (const step of routeMatchMetadata!.steps) {
      const recommendation = presetRecommendations.find((item) => item.name === step.toolName);
      nextActions.push({
        step: stepNumber++,
        action: 'call',
        toolName: step.toolName,
        command: step.toolName,
        exampleArgs: generateExampleArgs(
          recommendation?.inputSchema ??
            getToolInputSchema(step.toolName, ctx) ?? { type: 'object' },
        ),
        description: `${step.id}: ${step.description}`,
      });
    }
  } else if (routeMatchMetadata?.kind === 'workflow') {
    const workflowRunner = resolveWorkflowRunner(recommendations, routeMatchMetadata, ctx);

    let stepNumber = 1;
    if (!workflowRunner.isActive) {
      nextActions.push({
        step: stepNumber++,
        action: 'activate',
        toolName: 'run_extension_workflow',
        command: `activate_tools with names: ["run_extension_workflow"]`,
        description: `Activate workflow runner for ${routeMatchMetadata.name}`,
      });
    }

    nextActions.push({
      step: stepNumber,
      action: 'call',
      toolName: 'run_extension_workflow',
      command: 'run_extension_workflow',
      exampleArgs: {
        ...generateExampleArgs(workflowRunner.inputSchema),
        workflowId: routeMatchMetadata.id,
      },
      description: `Execute routed workflow ${routeMatchMetadata.name}`,
    });
  } else if (recommendations.length > 0 && recommendations[0]?.isActive) {
    nextActions.push({
      step: 1,
      action: 'call',
      toolName: recommendations[0].name,
      command: recommendations[0].name,
      exampleArgs: generateExampleArgs(recommendations[0].inputSchema),
      description:
        `Call ${recommendations[0].name}. Use describe_tool("${recommendations[0].name}") only if ` +
        `you need the full ` +
        `schema.`,
    });
  } else if (activationCandidates.length > 0) {
    const topInactive = activationCandidates[0]!;
    nextActions.push({
      step: 1,
      action: 'activate',
      toolName: activationCandidates.length === 1 ? topInactive.name : undefined,
      command: `activate_tools with names: [${activationCandidates.map((tool) => `"${tool.name}"`).join(', ')}]`,
      description:
        `Activate ${activationCandidates.length} recommended tool` +
        `${activationCandidates.length === 1 ? '' : 's'}`,
    });
    nextActions.push({
      step: 2,
      action: 'call',
      toolName: topInactive.name,
      command: topInactive.name,
      exampleArgs: generateExampleArgs(topInactive.inputSchema),
      description:
        `Call ${topInactive.name}. Use describe_tool("${topInactive.name}") only if you need the ` +
        `full schema.`,
    });
  }

  return {
    recommendations,
    nextActions,
    workflowHint: routeMatchMetadata
      ? `${routeMatchMetadata.kind === 'preset' ? 'Preset' : 'Workflow'} ${routeMatchMetadata.name}: ` +
        `${routeMatchMetadata.description}`
      : workflow?.hint,
    routeMatch: routeMatchMetadata,
    autoActivated: false,
  };
}

// ── Re-exported sub-module utilities (backward compatibility) ──

export {
  buildCallToolCommand,
  describeTool,
  generateExampleArgs,
} from '@server/ToolRouter.renderer';
