/**
 * Wire-level network inspection handlers — Network ExtraInfo outlets.
 *
 * These handlers surface data ALREADY collected by NetworkMonitor from the CDP
 * Network.requestWillBeSentExtraInfo / responseReceivedExtraInfo event pair:
 * per-cookie send/block decisions (the only protocol source for "why wasn't
 * this cookie attached"), wire-ordered raw headers, and TLS security details.
 *
 * Zero-feature-library rule: every handler here is a read-only outlet over
 * captured protocol data. No known-bad lists, no scoring, no heuristics.
 */

import { handleSafe, R } from '@server/domains/shared/ResponseBuilder';
import type { ToolResponse } from '@server/types';
import { parseNumberArg } from './shared';
import type {
  NetworkExtraInfoRecord,
  NetworkSecurityDetails,
} from '@modules/monitor/NetworkMonitor.types';

/** Narrow view of ConsoleMonitor's network-monitor access surface. */
interface ExtraInfoDeps {
  getNetworkMonitor(): {
    getExtraInfo?(requestId: string): NetworkExtraInfoRecord | undefined;
    listExtraInfo?(filter?: { url?: string; limit?: number }): Array<{
      requestId: string;
      url?: string;
      extra: NetworkExtraInfoRecord;
    }>;
    setCaptureExtraInfo?(enabled: boolean): void;
    isCaptureExtraInfoEnabled?(): boolean;
  } | null;
}

/** Narrow view of a page-scoped CDP session (replayXHR target). */
interface ReplayCdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach(): Promise<void>;
}

/** Injectable CDP session factory for replayXHR (wired by the facade). */
let replayCdpFactory: (() => Promise<ReplayCdpSession>) | null = null;

export function setReplayCdpFactory(factory: (() => Promise<ReplayCdpSession>) | null): void {
  replayCdpFactory = factory;
}

/** Resolve the ExtraInfo-capable monitor, or a fail response when absent. */
function resolveMonitor(deps: ExtraInfoDeps) {
  const monitor = deps.getNetworkMonitor();
  if (!monitor) {
    return R.fail(
      'Network monitoring is not active. Call network_monitor(action="enable") first — ' +
        'ExtraInfo capture rides Network.enable, so there is nothing recorded yet.',
    ).json();
  }
  return null;
}

/**
 * Apply the `capture` opt-in arg. When true, flips the live monitor into
 * ExtraInfo capture mode mid-session (listeners attach immediately if the
 * Network domain is already enabled). Returns true when opted in.
 */
function applyCaptureArg(deps: ExtraInfoDeps, args: Record<string, unknown>): boolean {
  if (args['capture'] === true) {
    deps.getNetworkMonitor()?.setCaptureExtraInfo?.(true);
    return true;
  }
  return false;
}

/**
 * network_get_cookie_decisions — per-request cookie decision records.
 * List form (requestId omitted): recent ExtraInfo records.
 * Detail form (requestId given): the single record with cookie decisions.
 */
export async function handleNetworkGetCookieDecisions(
  deps: ExtraInfoDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const notEnabled = resolveMonitor(deps);
    if (notEnabled) return notEnabled;

    const monitor = deps.getNetworkMonitor();
    if (!monitor) {
      return R.fail('Network monitor became unavailable').json();
    }
    applyCaptureArg(deps, args);

    const requestId = typeof args['requestId'] === 'string' ? args['requestId'] : undefined;
    if (requestId) {
      const extra = monitor.getExtraInfo?.(requestId);
      if (!extra) {
        return R.fail(
          `No ExtraInfo record captured for requestId: ${requestId}. If capture was just ` +
            'opted into, requests sent before this point have no decision record — ' +
            're-fire the request (network_replay_xhr) or navigate again.',
        ).json();
      }
      return R.ok()
        .set('requestId', requestId)
        .set('associatedCookies', extra.request?.associatedCookies ?? [])
        .set('cookiePartitionKey', extra.request?.cookiePartitionKey)
        .set('cookiePartitionKeyOpaque', extra.request?.cookiePartitionKeyOpaque)
        .set('blockedCookies', extra.response?.blockedCookies ?? [])
        .set('exemptedCookies', extra.response?.exemptedCookies ?? [])
        .json();
    }

    const url = typeof args['url'] === 'string' ? args['url'] : undefined;
    const limit = parseNumberArg(args['limit'], {
      defaultValue: 50,
      min: 1,
      max: 200,
      integer: true,
    });
    const records = monitor.listExtraInfo?.({ url, limit }) ?? [];
    return R.ok()
      .set('recordCount', records.length)
      .set(
        'records',
        records.map((r) => ({
          requestId: r.requestId,
          associatedCookies: r.extra.request?.associatedCookies ?? [],
        })),
      )
      .json();
  });
}

/**
 * network_get_raw_headers — wire-level raw headers for captured requests.
 * Detail form: full request+response ExtraInfo headers.
 * List form: requestId + URL only (headers are per-request detail).
 */
export async function handleNetworkGetRawHeaders(
  deps: ExtraInfoDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const notEnabled = resolveMonitor(deps);
    if (notEnabled) return notEnabled;

    const monitor = deps.getNetworkMonitor();
    if (!monitor) {
      return R.fail('Network monitor became unavailable').json();
    }
    applyCaptureArg(deps, args);

    const requestId = typeof args['requestId'] === 'string' ? args['requestId'] : undefined;
    if (requestId) {
      const extra = monitor.getExtraInfo?.(requestId);
      if (!extra) {
        return R.fail(
          `No ExtraInfo record captured for requestId: ${requestId}. If capture was just ` +
            'opted into, requests sent before this point have no wire-level header record.',
        ).json();
      }
      return R.ok()
        .set('requestId', requestId)
        .set('rawRequestHeaders', extra.request?.rawRequestHeaders ?? null)
        .set('rawResponseHeaders', extra.response?.rawResponseHeaders ?? null)
        .set('headersText', extra.response?.headersText)
        .set('statusCode', extra.response?.statusCode)
        .set('resourceIPAddressSpace', extra.response?.resourceIPAddressSpace)
        .json();
    }

    const url = typeof args['url'] === 'string' ? args['url'] : undefined;
    const limit = parseNumberArg(args['limit'], {
      defaultValue: 50,
      min: 1,
      max: 200,
      integer: true,
    });
    const records = monitor.listExtraInfo?.({ url, limit }) ?? [];
    return R.ok()
      .set('recordCount', records.length)
      .set(
        'records',
        records.map((r) => ({
          requestId: r.requestId,
          url: r.url,
          hasRawRequestHeaders: !!r.extra.request?.rawRequestHeaders,
          hasRawResponseHeaders: !!r.extra.response?.rawResponseHeaders,
        })),
      )
      .json();
  });
}

/**
 * network_get_timing_details — ResourceTiming breakdown per captured response.
 * Timing comes from responseReceived.response.timing (already captured).
 */
export async function handleNetworkGetTimingDetails(
  deps: ExtraInfoDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const monitor = deps.getNetworkMonitor() as {
      getResponses?: (filter?: { url?: string; limit?: number }) => Array<{
        requestId: string;
        url: string;
        status: number;
        timing?: unknown;
      }>;
      getRequest?: (requestId: string) => { url: string; timing?: unknown } | undefined;
    } | null;
    if (!monitor) {
      return R.fail(
        'Network monitoring is not active. Call network_monitor(action="enable") first.',
      ).json();
    }

    const requestId = typeof args['requestId'] === 'string' ? args['requestId'] : undefined;
    if (requestId) {
      const req = monitor.getRequest?.(requestId);
      if (!req) {
        return R.fail(`No captured request found for requestId: ${requestId}`).json();
      }
      return R.ok()
        .set('requestId', requestId)
        .set('timing', req.timing ?? null)
        .json();
    }

    const url = typeof args['url'] === 'string' ? args['url'] : undefined;
    const limit = parseNumberArg(args['limit'], {
      defaultValue: 50,
      min: 1,
      max: 500,
      integer: true,
    });
    const responses = monitor.getResponses?.({ url, limit }) ?? [];
    return R.ok()
      .set('recordCount', responses.length)
      .set(
        'records',
        responses.map((r) => ({
          requestId: r.requestId,
          url: r.url,
          status: r.status,
          timing: r.timing ?? null,
        })),
      )
      .json();
  });
}

/**
 * network_replay_xhr — replay a captured XHR inside the browser via CDP
 * Network.replayXHR (page cookies/origin context). Requires a raw CDP session;
 * uses the collector's active page createCDPSession convention.
 */
export async function handleNetworkReplayXhr(
  deps: ExtraInfoDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const requestId = typeof args['requestId'] === 'string' ? args['requestId'] : '';
    if (!requestId) {
      return R.fail('requestId is required (from network_get_requests)').json();
    }
    const monitor = deps.getNetworkMonitor();
    if (!monitor) {
      return R.fail(
        'Network monitoring is not active. Call network_monitor(action="enable") and capture the request first.',
      ).json();
    }

    // replayXHR is fired on a page-scoped CDP session created by the
    // caller-provided factory (the facade wires it to the active page).
    if (!replayCdpFactory) {
      return R.fail(
        'CDP session unavailable for replayXHR. Launch a browser and enable network monitoring first.',
      ).json();
    }
    const cdp = await replayCdpFactory();
    try {
      await cdp.send('Network.replayXHR', { requestId });
      return R.ok()
        .set('replayed', true)
        .set('sourceRequestId', requestId)
        .set(
          'hint',
          'Replay fired in-page. The replay appears as a new requestId in network_get_requests.',
        )
        .json();
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  });
}

/**
 * network_get_cert_status — TLS security details outlet (already captured in
 * responseReceived.securityDetails). Read-only, no new connection.
 */
export async function handleNetworkGetCertStatus(
  deps: ExtraInfoDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const monitor = deps.getNetworkMonitor() as {
      getResponses?: (filter?: { url?: string; limit?: number }) => Array<{
        requestId: string;
        url: string;
        status: number;
        securityDetails?: NetworkSecurityDetails;
      }>;
    } | null;
    if (!monitor) {
      return R.fail(
        'Network monitoring is not active. Call network_monitor(action="enable") first.',
      ).json();
    }

    const url = typeof args['url'] === 'string' ? args['url'] : undefined;
    const limit = parseNumberArg(args['limit'], {
      defaultValue: 20,
      min: 1,
      max: 100,
      integer: true,
    });
    const responses = monitor.getResponses?.({ url, limit }) ?? [];
    const withSecurity = responses.filter((r) => r.securityDetails);
    return R.ok()
      .set('recordCount', withSecurity.length)
      .set(
        'records',
        withSecurity.map((r) => ({
          requestId: r.requestId,
          url: r.url,
          status: r.status,
          securityDetails: r.securityDetails,
        })),
      )
      .json();
  });
}
