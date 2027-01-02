/**
 * Handler for the activate_domain meta-tool.
 *
 * Thin MCP adapter around `DomainActivationService`, responsible only for
 * request validation, precheck dry-runs, and `ToolResponse` formatting.
 */
import { asTextResponse } from '@server/domains/shared/response';
import type { MCPServerContext } from '@server/MCPServer.context';
import type { ToolResponse } from '@server/types';
import { ensureDomainLoaded } from '@server/registry/index';
import { precheckActivation } from '@server/MCPServer.search.handlers.activate';
import {
  activateDomain,
  collectDomainTools,
  validateActivationDomain,
} from '@server/activation/DomainActivationService';
import type { ToolListMutationReason } from '@src/constants';

/**
 * Execute the `activate_domain` MCP meta-tool request.
 *
 * @param ctx Server context owning active tools, router, TTL entries, and event bus.
 * @param args Raw MCP tool arguments (`domain`, optional `ttlMinutes`, optional `precheck`).
 * @param options Optional attribution overrides (e.g. `{ cause: 'boost' }`).
 * @returns Serialized JSON `ToolResponse` describing activation or precheck outcome.
 */
export async function handleActivateDomain(
  ctx: MCPServerContext,
  args: Record<string, unknown>,
  options?: { cause?: ToolListMutationReason },
): Promise<ToolResponse> {
  const domain = typeof args.domain === 'string' ? args.domain : '';

  // Budget precheck: dry-run the whole domain batch without touching state,
  // so agents can see what would be evicted first.
  if (args.precheck === true) {
    const validationError = validateActivationDomain(ctx, domain);
    if (validationError) {
      return asTextResponse(JSON.stringify({ success: false, error: validationError }));
    }
    await ensureDomainLoaded(domain, ctx.eventBus);
    const domainTools = collectDomainTools(ctx, domain);
    const pre = await precheckActivation(
      ctx,
      domainTools.map((toolDef) => toolDef.name),
    );
    return asTextResponse(JSON.stringify({ success: true, domain, ...pre }));
  }

  const ttlMinutes = typeof args.ttlMinutes === 'number' ? args.ttlMinutes : undefined;
  const result = await activateDomain(ctx, { domain, ttlMinutes }, options);

  if (!('status' in result)) {
    return asTextResponse(JSON.stringify({ success: false, error: result.error }));
  }

  return asTextResponse(
    JSON.stringify({
      success: result.ok,
      status: result.status,
      domain: result.domain,
      activationRatio: result.activationRatio,
      activated: result.activated.length,
      activatedTools: result.activated,
      registered: result.registered,
      warmed: result.warmed,
      mutatedToolList: result.mutatedToolList,
      cacheCold: result.cacheCold,
      mutationPolicy: result.mutationPolicy,
      skipped: result.skipped,
      ...(result.status === 'full'
        ? {}
        : {
            recommendedSubset: result.recommendedSubset,
            nextAction: result.nextAction,
          }),
      evicted: result.evicted,
      budget: result.budget,
      totalDomainTools: result.totalDomainTools,
      ttlMinutes: result.ttlMinutes,
    }),
  );
}
