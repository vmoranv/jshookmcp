/**
 * Core network handlers — enable/disable/status/requests/response/stats.
 *
 * Extracted from NetworkHandlersCore (handlers.base.core.ts).
 */

import type { ToolResponse } from '@server/types';
import type { NetworkHandlerDeps } from './shared';
import { getDetailedDataManager } from './shared';
import { getMergedNetworkRequestsFromMonitor } from '../request-merge';
import type { NetworkRequestPayload } from './network-types';
import {
  handleNetworkMonitor,
  handleNetworkEnable,
  handleNetworkDisable,
  handleNetworkGetStatus,
} from './core-handlers.status';
import { handleNetworkGetStats } from './core-handlers.stats';
import { handleNetworkGetResponseBody } from './core-handlers.response-body';
import { handleNetworkGetRequests } from './core-handlers.requests';
import { handleNetworkGetRequest } from './core-handlers.request-detail';
import { ensureNetworkEnabled, buildNotEnabledResponse } from './core-handlers.helpers';

export class CoreHandlers {
  private deps: NetworkHandlerDeps;
  private detailedDataManager = getDetailedDataManager();

  constructor(deps: NetworkHandlerDeps) {
    this.deps = deps;
  }

  // ── Network enable/disable/status ──

  async handleNetworkMonitor(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleNetworkMonitor(this.deps, args);
  }

  async handleNetworkEnable(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleNetworkEnable(this.deps, args);
  }

  async handleNetworkDisable(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleNetworkDisable(this.deps, args);
  }

  async handleNetworkGetStatus(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleNetworkGetStatus(this.deps, args);
  }

  // ── Network requests ──

  private async getMergedNetworkRequests(options?: {
    includePreservedRequests?: boolean;
  }): Promise<NetworkRequestPayload[]> {
    const merged = (await getMergedNetworkRequestsFromMonitor(
      this.deps.consoleMonitor,
    )) as NetworkRequestPayload[];

    if (!options?.includePreservedRequests) {
      return merged;
    }

    // Preserved (previous-navigation) records are CDP-only, so merge them ahead
    // of the live list without re-running the injected XHR/Fetch dedup pass.
    // Ids already present in the live merge are dropped to avoid duplicates.
    const liveIds = new Set(merged.map((request) => request.requestId));
    const preserved: NetworkRequestPayload[] = this.deps.consoleMonitor
      .getNetworkRequests({ includePreservedRequests: true })
      .filter((request) => !liveIds.has(request.requestId))
      .map((request) => ({ ...request, captureSource: 'cdp' as const }));

    return [...preserved, ...merged];
  }

  private getPreservedNetworkNavigationCount(): number {
    try {
      return this.deps.consoleMonitor.getNetworkStatus()?.preservedNavigationCount ?? 0;
    } catch {
      // Status is advisory here; a bare/mocked monitor must not fail the list.
      return 0;
    }
  }

  async handleNetworkGetRequests(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleNetworkGetRequests(
      (options) => this.getMergedNetworkRequests(options),
      (options) => ensureNetworkEnabled(this.deps, options),
      buildNotEnabledResponse,
      this.detailedDataManager,
      args,
      () => this.getPreservedNetworkNavigationCount(),
    );
  }

  async handleNetworkGetRequest(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleNetworkGetRequest(
      this.deps,
      (options) => this.getMergedNetworkRequests(options),
      this.detailedDataManager,
      args,
    );
  }

  async handleNetworkGetResponseBody(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleNetworkGetResponseBody(this.deps, args, (options) =>
      ensureNetworkEnabled(this.deps, options),
    );
  }

  async handleNetworkGetStats(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleNetworkGetStats(this.deps, args);
  }
}
