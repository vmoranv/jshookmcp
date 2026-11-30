import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import type { ToolResponse } from '@server/types';
import type { NetworkHandlerDeps } from './shared';
import { isNetworkRequestPayload, isNetworkResponsePayload, isFiniteNumber } from './network-types';
import type { NetworkRequestPayload } from './network-types';

export async function handleNetworkGetStats(
  deps: NetworkHandlerDeps,
  _args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    if (!deps.consoleMonitor.isNetworkEnabled()) {
      throw new Error('Network monitoring is not enabled. Use network_enable tool first');
    }

    // Include archived main-frame navigations so stats agree with
    // network_get_requests(includePreservedRequests=true); otherwise a redirect
    // chain disappears from the totals as soon as the page navigates.
    const requests = deps.consoleMonitor
      .getNetworkRequests({ includePreservedRequests: true })
      .filter((req: unknown): req is NetworkRequestPayload => isNetworkRequestPayload(req));
    const responses = deps.consoleMonitor.getNetworkResponses().filter(isNetworkResponsePayload);

    const byMethod: Record<string, number> = {};
    requests.forEach((req) => {
      byMethod[req.method] = (byMethod[req.method] || 0) + 1;
    });

    let redirectedRequestCount = 0;
    let totalRedirectHops = 0;
    let maxRedirectHops = 0;
    for (const req of requests) {
      const hopCount = typeof req.hopCount === 'number' ? req.hopCount : 0;
      if (hopCount > 0) {
        redirectedRequestCount += 1;
        totalRedirectHops += hopCount;
        if (hopCount > maxRedirectHops) maxRedirectHops = hopCount;
      }
    }

    const byStatus: Record<number, number> = {};
    responses.forEach((res) => {
      byStatus[res.status] = (byStatus[res.status] || 0) + 1;
    });

    const byType: Record<string, number> = {};
    requests.forEach((req) => {
      const type = req.type || 'unknown';
      byType[type] = (byType[type] || 0) + 1;
    });

    const timestamps = requests
      .map((r) => r.timestamp)
      .filter((t): t is number => isFiniteNumber(t));
    // Loop instead of Math.min(...spread): huge arrays overflow the call stack.
    let earliest = Infinity;
    let latest = -Infinity;
    for (const t of timestamps) {
      if (t < earliest) earliest = t;
      if (t > latest) latest = t;
    }
    const timeStats =
      timestamps.length > 0 ? { earliest, latest, duration: latest - earliest } : null;

    return {
      stats: {
        totalRequests: requests.length,
        totalResponses: responses.length,
        byMethod,
        byStatus,
        byType,
        redirects: {
          requestCount: redirectedRequestCount,
          totalHops: totalRedirectHops,
          maxHops: maxRedirectHops,
        },
        timeStats,
        monitoringEnabled: true,
      },
    };
  });
}
