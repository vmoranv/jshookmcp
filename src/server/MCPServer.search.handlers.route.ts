/**
 * Handlers for route_tool and describe_tool meta-tools.
 */
import { asTextResponse } from '@server/domains/shared/response';
import type { MCPServerContext } from '@server/MCPServer.context';
import type { ToolResponse } from '@server/types';
import { buildCallToolCommand, routeToolRequest, describeTool } from '@server/ToolRouter';
import type { RouterResponse } from '@server/ToolRouter';
import { activateToolNames } from '@server/MCPServer.search.handlers.activate';
import { getSearchEngine } from '@server/MCPServer.search.helpers';
import { registerSearchSnapshotSourcesFromCtx } from '@server/search/snapshotRegistration';
import { selectRankedWarmTargets } from '@server/activation/warmSelection';
import { SEARCH_WARM_MAX_TOOLS_PER_QUERY } from '@src/constants';
import { loadSearchCatalog } from '@server/registry/SearchCatalog';
import { logger } from '@utils/logger';

function populateCallCommands(response: RouterResponse): RouterResponse {
  return {
    ...response,
    recommendations: response.recommendations.map((recommendation) => ({
      ...recommendation,
      callCommand:
        recommendation.callCommand ??
        buildCallToolCommand(recommendation.name, recommendation.inputSchema),
    })),
  };
}

// ── route_tool handler ──

export async function handleRouteTool(
  ctx: MCPServerContext,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  const task = args.task as string;
  // Defensively parse context: accept stringified JSON objects from MCP clients that
  // serialize arguments as JSON strings.
  let rawContext = args.context;
  if (typeof rawContext === 'string' && rawContext.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawContext);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawContext = parsed;
      }
    } catch {
      /* malformed JSON — fall through with original value */
    }
  }
  const context = rawContext as
    | {
        preferredDomain?: string;
        autoActivate?: boolean;
        maxRecommendations?: number;
      }
    | undefined;

  if (!task || typeof task !== 'string') {
    return asTextResponse(
      JSON.stringify({ success: false, error: 'task must be a non-empty string' }),
    );
  }

  const engine = await getSearchEngine(ctx);
  // Trackers live on the engine; register them for persistence the first time
  // the engine is built. Idempotent — the scheduler dedupes by source.
  await registerSearchSnapshotSourcesFromCtx(ctx, engine);
  // SECURITY: Default autoActivate to false to prevent privilege escalation.
  // Previously defaulted to true, allowing prompt injection to activate powerful tools.
  const autoActivate = context?.autoActivate === true;
  let response = populateCallCommands(await routeToolRequest({ task, context }, ctx, engine));

  if (autoActivate) {
    const inactiveRecs = response.recommendations.filter(
      (recommendation) => !recommendation.isActive,
    );
    // Route recommendations are already curated and capped by
    // `maxRecommendations`, so keep every ranked candidate (scoreRatio 0) —
    // measured on 766 tasks, a 0.35 floor saved 0.7 tools but lost 3.2pp of
    // graded expectation coverage, and workflow prerequisites can rank below
    // the search hits they unlock. Domain expansion is what must go: it spent
    // the budget on catalog-order siblings and evicted the recommendation
    // that triggered the call (top-1 kept 63.8%, own-rec dropped on 53% of tasks).
    const names = selectRankedWarmTargets(response.recommendations, {
      scoreRatio: 0,
      limit: SEARCH_WARM_MAX_TOOLS_PER_QUERY,
    });

    if (names.length > 0) {
      let didActivate = false;
      try {
        const activation = await activateToolNames(ctx, names);
        didActivate = activation.activated.length > 0;
      } catch (error) {
        logger.warn('route_tool: warming recommendations failed:', error);
      }

      if (didActivate) {
        response = populateCallCommands(
          await routeToolRequest(
            { task, context: { ...context, autoActivate: false } },
            ctx,
            engine,
          ),
        );
        response.autoActivated = true;
        // Reachability, not exposure: a warm-only recommendation is callable
        // through call_tool even though it is absent from tools/list.
        const reachable = new Set<string>(ctx.activatedToolNames);
        for (const name of ctx.warmedToolNames ?? []) reachable.add(name);
        response.activatedNames = inactiveRecs
          .map((r) => r.name)
          .filter((name) => reachable.has(name));
        // Append call_tool fallback hint for clients that do not support tools/list_changed
        response.callToolHint =
          'Recommended tools were warmed but may not appear in your tool list. ' +
          'Use call_tool({ name: "<tool_name>", args: {...} }) to invoke them directly.';
      }
    }
  }

  return asTextResponse(JSON.stringify(response, null, 2));
}

// ── describe_tool handler ──

export async function handleDescribeTool(
  ctx: MCPServerContext,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  const name = args.name as string;

  if (!name || typeof name !== 'string') {
    return asTextResponse(
      JSON.stringify({ success: false, error: 'name must be a non-empty string' }),
    );
  }

  await loadSearchCatalog();
  const toolInfo = describeTool(name, ctx);

  if (!toolInfo) {
    return asTextResponse(JSON.stringify({ success: false, error: `Tool not found: ${name}` }));
  }

  return asTextResponse(JSON.stringify({ success: true, tool: toolInfo }, null, 2));
}
