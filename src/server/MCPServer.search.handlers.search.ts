/**
 * Handler for the search_tools meta-tool.
 *
 * Includes BM25 search, auto-activation of top results with TTL,
 * and nextActions guidance.
 */
import { asTextResponse } from '@server/domains/shared/response';
import type { MCPServerContext } from '@server/MCPServer.context';
import type { ToolResponse } from '@server/types';
import {
  getActiveToolNames,
  getReachableToolNames,
  getSearchEngine,
  getVisibleDomainsForTier,
  getBaseTier,
} from '@server/MCPServer.search.helpers';
import { registerSearchSnapshotSourcesFromCtx } from '@server/search/snapshotRegistration';
import { describeTool, generateExampleArgs } from '@server/ToolRouter';
import { activateToolNames } from '@server/MCPServer.search.handlers.activate';
import {
  MCP_TOOL_INLINE_ADDITIONS,
  SEARCH_AUTO_ACTIVATE_DOMAINS,
  SEARCH_WARM_MAX_TOOLS_PER_QUERY,
  SEARCH_WARM_SCORE_RATIO,
} from '@src/constants';
import { isWarmedTool } from '@server/activation/toolListMutation';
import { selectRankedWarmTargets } from '@server/activation/warmSelection';
import { logger } from '@utils/logger';

export async function handleSearchTools(
  ctx: MCPServerContext,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) {
    return asTextResponse(
      JSON.stringify({ success: false, error: 'query is required and must be a non-empty string' }),
    );
  }
  // Clamp top_k: a negative value reaches `candidates.slice(0, topK)` in the
  // projector, where `slice(0, -N)` returns all-but-the-last-N — i.e. nearly
  // the whole registry. Non-finite/non-number values fall back to the default.
  const rawTopK = typeof args.top_k === 'number' ? args.top_k : 10;
  const topK = Number.isFinite(rawTopK) ? Math.min(Math.max(Math.trunc(rawTopK), 0), 30) : 10;
  // Allow opt-out via top_k=0 or explicit flag
  // Explicit request beats the default; the default itself is off (D1).
  const requestedAutoActivate = args.auto_activate as boolean | undefined;
  const autoActivate = requestedAutoActivate ?? SEARCH_AUTO_ACTIVATE_DOMAINS;

  const searchStart = performance.now();
  const engine = await getSearchEngine(ctx);
  // Trackers live on the engine; register them for persistence the first time
  // the engine is built. Idempotent — the scheduler dedupes by source.
  await registerSearchSnapshotSourcesFromCtx(ctx, engine);
  const activeNames = getActiveToolNames(ctx);
  // Reachability, not exposure: warmed handlers must count for `isActive` and
  // for the workflow-transition prior.
  const reachableNames = getReachableToolNames(ctx);
  const visibleDomains = getVisibleDomainsForTier(ctx);
  const results = await engine.search(
    query,
    topK,
    reachableNames,
    visibleDomains,
    getBaseTier(ctx),
  );
  const latencyMs = Math.round(performance.now() - searchStart);

  ctx.mcpLog.info('jshookmcp', {
    event: 'search_executed',
    query,
    resultCount: results.length,
    latencyMs,
  });

  // Auto-activate the hits that matter, one tool at a time. Domain expansion
  // used to pull catalog-order siblings into the budget and then evict the hit
  // that triggered it; see SEARCH_WARM_SCORE_RATIO.
  if (autoActivate && topK > 0 && results.length > 0) {
    await warmTopRankedResults(ctx, results);
  }

  // Refresh active names after activation. Compare membership because LRU can
  // replace an exposed tool without changing the set's size; warmed handlers
  // affect reachability but do not change `tools/list`.
  const postActivationActiveNames = getActiveToolNames(ctx);
  const postActivationReachableNames = new Set(postActivationActiveNames);
  for (const name of ctx.warmedToolNames ?? []) postActivationReachableNames.add(name);
  const mutatedToolList =
    postActivationActiveNames.size !== activeNames.size ||
    [...activeNames].some((name) => !postActivationActiveNames.has(name));

  // Build nextActions for top result(s) — tools are now activated if autoActivate=true
  const topResult = results[0];
  const topTool = topResult ? describeTool(topResult.name, ctx) : null;
  const topExampleArgs = topTool ? generateExampleArgs(topTool.inputSchema) : undefined;
  const searchNextActions: Array<{
    step: number;
    action: string;
    command: string;
    description: string;
    exampleArgs?: Record<string, unknown>;
  }> = [];

  if (topResult) {
    if (postActivationActiveNames.has(topResult.name) || isWarmedTool(ctx, topResult.name)) {
      // Tool is callable now — registered, or warmed for the proxy path.
      searchNextActions.push({
        step: 1,
        action: 'call',
        command: topResult.name,
        exampleArgs: topExampleArgs,
        description:
          `Call ${topResult.name} directly. Use describe_tool("${topResult.name}") only if you ` +
          `need the full schema.`,
      });
    } else {
      // Not activated (autoActivate=false or tool not found)
      searchNextActions.push({
        step: 1,
        action: 'activate_tools',
        command: `activate_tools({ names: ["${topResult.name}"] })`,
        description: `Activate ${topResult.name} before calling.`,
      });
      searchNextActions.push({
        step: 2,
        action: 'call',
        command: topResult.name,
        exampleArgs: topExampleArgs,
        description: `Call ${topResult.name}. Use describe_tool("${topResult.name}") only if you need the full schema.`,
      });
    }
  }

  const baseHint = mutatedToolList
    ? 'For guided tool discovery with workflow detection, use route_tool instead. ' +
      'Newly found tools were registered in tools/list. If a tool does not appear in your tool list, use call_tool({ name: "<tool>", args: {...} }) to invoke it directly.'
    : 'For guided tool discovery with workflow detection, use route_tool instead. ' +
      'Tool definitions were NOT added to tools/list (the prompt cache stays intact). ' +
      'Invoke any result with call_tool({ name: "<tool>", args: {...} }); ' +
      'call activate_tools only when you need the schema inside tools/list.';
  const refinementHint =
    results.length < 3
      ? ' Few results — try distilling your query to key concepts (e.g. "hook fetch" instead of "how to intercept ' +
        'fetch requests").'
      : '';

  // Update isActive flags in results to reflect post-activation state
  const resultsWithActiveState = results.map((r) => ({
    ...r,
    isActive: postActivationReachableNames.has(r.name) ? true : r.isActive,
    // Dispatchable through call_tool without a tools/list entry.
    ...(isWarmedTool(ctx, r.name) ? { warmed: true } : {}),
  }));

  const response: Record<string, unknown> = {
    query,
    resultCount: results.length,
    results: resultsWithActiveState,
    nextActions: searchNextActions,
    hint: baseHint + refinementHint,
    mutatedToolList,
    autoActivated:
      autoActivate && results.some((r) => !r.isActive && postActivationReachableNames.has(r.name)),
    // Host-side `inline-tools-2026-09-15` support: the payload lets the host add
    // the definition through a mid-conversation system message instead of
    // editing `tools`, which would invalidate the whole cached prefix.
    ...(MCP_TOOL_INLINE_ADDITIONS && topTool
      ? {
          inlineToolDefinition: {
            name: topTool.name,
            description: topTool.description,
            inputSchema: topTool.inputSchema,
          },
          inlineAdditionsHint:
            'Host-only: with the inline-tools-2026-09-15 beta, append this definition as a ' +
            'tool_addition block in a mid-conversation system message and leave `tools` unchanged.',
        }
      : {}),
  };

  let responseText = JSON.stringify(response, null, 2);

  const suggestions = engine
    .getSearchQualityTracker()
    .getEnhancementSuggestions(query, results.length, results[0]?.score ?? 0);
  if (suggestions && suggestions.length > 0) {
    responseText += `\n\n---\n**Search Enhancement Suggestions:**\n${suggestions.map((s) => `- ${s}`).join('\n')}`;
  }

  return asTextResponse(responseText);
}

/**
 * Warm (or, when the mutation policy allows, register) the hits close to the
 * best score. Per-tool and rank-ordered on purpose: `activateToolNames` keeps
 * the policy decision, and its budget consumes entries in rank order, so a
 * tail domain can no longer evict the hit that produced the search.
 */
async function warmTopRankedResults(
  ctx: MCPServerContext,
  results: ReadonlyArray<{ name: string; score: number; isActive: boolean }>,
): Promise<void> {
  const names = selectRankedWarmTargets(results, {
    scoreRatio: SEARCH_WARM_SCORE_RATIO,
    limit: SEARCH_WARM_MAX_TOOLS_PER_QUERY,
  });
  if (names.length === 0) return;
  try {
    await activateToolNames(ctx, names);
  } catch (error) {
    // A failed warm-up must not fail the search itself: the response still
    // carries the hits and their call/activate guidance.
    logger.warn('search_tools: warming ranked hits failed:', error);
  }
}
