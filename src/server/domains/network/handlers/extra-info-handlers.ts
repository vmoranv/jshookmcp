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
import type { NetworkMonitorLike } from '@modules/monitor/NetworkMonitor.types';

/** Narrow view of a CDP session — only what replayXHR needs. */
export interface ReplayCdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach(): Promise<void>;
}

/**
 * A resolved CDP session for replayXHR plus its ownership.
 *
 * `borrowed` sessions belong to the monitor/browser — a managed target's
 * long-lived session or the attached target session — and must stay open after
 * the replay. Only sessions this handler opened itself are detached.
 */
export interface ReplaySessionHandle {
  session: ReplayCdpSession;
  borrowed: boolean;
}

/**
 * Dependencies for the ExtraInfo outlets.
 *
 * `createReplaySession` is injected per handler instance (never a module-level
 * singleton) so two collectors / sessions cannot steal each other's replay
 * target, and it takes the requestId because `Network.replayXHR` only works on
 * the CDP session that captured that request.
 */
export interface ExtraInfoDeps {
  getNetworkMonitor(): NetworkMonitorLike | null;
  /** Remember the opt-in on the monitor owner so rebuilt monitors inherit it. */
  setCaptureExtraInfo?(enabled: boolean): void;
  createReplaySession?(requestId: string): Promise<ReplaySessionHandle>;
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
 * Network domain is already enabled). The owner is told as well, so monitors
 * rebuilt by a later enable() inherit the opt-in instead of silently dropping
 * back to headers-less capture. Returns true when opted in.
 */
function applyCaptureArg(deps: ExtraInfoDeps, args: Record<string, unknown>): boolean {
  if (args['capture'] === true) {
    if (deps.setCaptureExtraInfo) {
      deps.setCaptureExtraInfo(true);
    } else {
      deps.getNetworkMonitor()?.setCaptureExtraInfo?.(true);
    }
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
          url: r.url,
          associatedCookies: r.extra.request?.associatedCookies ?? [],
        })),
      )
      .json();
  });
}

/**
 * network_get_raw_headers — wire-level raw headers for captured requests.
 * Detail form: request- and response-side headers are reported separately
 * (request headers live on requestWillBeSentExtraInfo, response headers on
 * responseReceivedExtraInfo), together with the redirect hops.
 * List form: requestId + URL + presence flags only (headers are per-request detail).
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
        .set('requestRawHeaders', extra.request?.rawRequestHeaders ?? null)
        .set('requestHeadersText', extra.request?.headersText ?? null)
        .set('responseRawHeaders', extra.response?.rawResponseHeaders ?? null)
        .set('responseHeadersText', extra.response?.headersText ?? null)
        .set('requestHops', extra.requestHops ?? [])
        .set('responseHops', extra.responseHops ?? [])
        .set('statusCode', extra.response?.statusCode ?? null)
        .set('resourceIPAddressSpace', extra.response?.resourceIPAddressSpace ?? null)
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
          hasRequestHeadersText: !!r.extra.request?.headersText,
          hasRawResponseHeaders: !!r.extra.response?.rawResponseHeaders,
          hasResponseHeadersText: !!r.extra.response?.headersText,
        })),
      )
      .json();
  });
}

/**
 * network_get_timing_details — ResourceTiming breakdown per captured response.
 *
 * Timing lives on the response half of the record (`responseReceived`), never on
 * the request, so the detail form reads it from `getActivity().response`.
 */
export async function handleNetworkGetTimingDetails(
  deps: ExtraInfoDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const monitor = deps.getNetworkMonitor();
    if (!monitor) {
      return R.fail(
        'Network monitoring is not active. Call network_monitor(action="enable") first.',
      ).json();
    }

    const requestId = typeof args['requestId'] === 'string' ? args['requestId'] : undefined;
    if (requestId) {
      const activity = monitor.getActivity(requestId);
      if (!activity.request && !activity.response) {
        return R.fail(`No captured request found for requestId: ${requestId}`).json();
      }
      return R.ok()
        .set('requestId', requestId)
        .set('url', activity.response?.url ?? activity.request?.url ?? null)
        .set('status', activity.response?.status ?? null)
        .set('timing', activity.response?.timing ?? null)
        .set('hasTiming', !!activity.response?.timing)
        .json();
    }

    const url = typeof args['url'] === 'string' ? args['url'] : undefined;
    const limit = parseNumberArg(args['limit'], {
      defaultValue: 50,
      min: 1,
      max: 500,
      integer: true,
    });
    const responses = monitor.getResponses({ url, limit });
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
 * Network.replayXHR (page cookies/origin context).
 *
 * Two protocol details drive this implementation:
 *  1. `Network.replayXHR` must be sent on the CDP session that captured the
 *     request — the session is resolved per call from the requestId.
 *  2. The requestId must be the RAW CDP id. Our records key by a scoped id
 *     (`<prefix>:<raw>`) when the monitor runs with a requestIdPrefix, so the
 *     raw id is read back off the captured request.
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
    if (!deps.createReplaySession) {
      return R.fail(
        'CDP session unavailable for replayXHR. Launch a browser and enable network monitoring first.',
      ).json();
    }

    const activity = monitor.getActivity(requestId);
    const rawRequestId =
      activity.request?.rawRequestId ?? monitor.getRequest?.(requestId)?.rawRequestId ?? requestId;

    const { session, borrowed } = await deps.createReplaySession(requestId);
    try {
      await session.send('Network.replayXHR', { requestId: rawRequestId });
      return R.ok()
        .set('replayed', true)
        .set('sourceRequestId', requestId)
        .set('requestId', rawRequestId)
        .set('cdpSessionBorrowed', borrowed)
        .set(
          'hint',
          'Replay fired in-page. The replay appears as a new requestId in network_get_requests.',
        )
        .json();
    } finally {
      // Borrowed sessions (managed target / attached target) are long-lived and
      // owned elsewhere — detaching them would tear down live capture.
      if (!borrowed) {
        await session.detach().catch(() => undefined);
      }
    }
  });
}

/**
 * network_get_cert_status — TLS security details outlet (already captured in
 * responseReceived.securityDetails). Read-only, no new connection.
 * Detail form (requestId given): the single response's security details.
 */
export async function handleNetworkGetCertStatus(
  deps: ExtraInfoDeps,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const monitor = deps.getNetworkMonitor();
    if (!monitor) {
      return R.fail(
        'Network monitoring is not active. Call network_monitor(action="enable") first.',
      ).json();
    }

    const requestId = typeof args['requestId'] === 'string' ? args['requestId'] : undefined;
    if (requestId) {
      const activity = monitor.getActivity(requestId);
      if (!activity.response) {
        return R.fail(
          `No captured response found for requestId: ${requestId}. TLS details ride ` +
            'Network.responseReceived — the request may still be in flight or never completed.',
        ).json();
      }
      return R.ok()
        .set('requestId', requestId)
        .set('url', activity.response.url)
        .set('status', activity.response.status)
        .set('protocol', activity.response.protocol ?? null)
        .set('securityDetails', activity.response.securityDetails ?? null)
        .set('hasSecurityDetails', !!activity.response.securityDetails)
        .json();
    }

    const url = typeof args['url'] === 'string' ? args['url'] : undefined;
    const limit = parseNumberArg(args['limit'], {
      defaultValue: 20,
      min: 1,
      max: 100,
      integer: true,
    });
    const responses = monitor.getResponses({ url, limit });
    const withSecurity = responses.filter((r) => r.securityDetails);
    return R.ok()
      .set('recordCount', withSecurity.length)
      .set(
        'records',
        withSecurity.map((r) => ({
          requestId: r.requestId,
          url: r.url,
          status: r.status,
          protocol: r.protocol ?? null,
          securityDetails: r.securityDetails,
        })),
      )
      .json();
  });
}
