export type NetworkInitiator = unknown;
export type NetworkTiming = unknown;

export interface NetworkRedirectHop {
  url: string;
  status: number;
  statusText?: string;
  headers?: Record<string, string>;
}

export interface NetworkRequest {
  requestId: string;
  rawRequestId?: string;
  sessionId?: string;
  targetId?: string;
  targetType?: string;
  frameId?: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  postData?: string;
  timestamp: number;
  type?: string;
  httpVersion?: string;
  initiator?: NetworkInitiator;
  /** Earlier responses in this redirect chain, oldest first. */
  redirectChain?: NetworkRedirectHop[];
  /** Number of redirects followed before the final request (redirectChain.length). */
  hopCount?: number;
}

export interface NetworkSecurityDetails {
  protocol?: string;
  keyExchange?: string;
  keyExchangeGroup?: string;
  cipher?: string;
  mac?: string;
  certificateId?: number;
  subjectName?: string;
  sanList?: string[];
  issuer?: string;
  validFrom?: number;
  validTo?: number;
  signedCertificateTimestampList?: unknown[];
  certificateTransparencyCompliance?: string;
  /** Whether the connection negotiated Encrypted Client Hello (CDP boolean). */
  encryptedClientHello?: boolean;
}

export interface NetworkRemoteAddress {
  ip: string;
  port: number;
}

export interface NetworkResponse {
  requestId: string;
  rawRequestId?: string;
  sessionId?: string;
  targetId?: string;
  targetType?: string;
  frameId?: string;
  url: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  mimeType: string;
  timestamp: number;
  fromCache?: boolean;
  timing?: NetworkTiming;
  protocol?: string;
  securityDetails?: NetworkSecurityDetails;
  remoteAddress?: NetworkRemoteAddress;
}

export interface NetworkStatus {
  enabled: boolean;
  requestCount: number;
  responseCount: number;
  listenerCount: number;
  cdpSessionActive: boolean;
  /** Main-frame navigations whose records are still preserved (0-3). */
  preservedNavigationCount?: number;
}

export interface NetworkActivity {
  request?: NetworkRequest;
  response?: NetworkResponse;
}

export interface NetworkResponseBody {
  body: string;
  base64Encoded: boolean;
}

export interface NetworkStats extends Record<string, unknown> {
  totalRequests: number;
  totalResponses: number;
  byMethod: Record<string, number>;
  byStatus: Record<string, number>;
  byType: Record<string, number>;
}

// ── ExtraInfo (wire-level) records ──
//
// CDP delivers Network.requestWillBeSentExtraInfo / responseReceivedExtraInfo
// alongside the main events. They are the ONLY protocol surface that exposes:
// - per-cookie send/block decisions (CookieBlockedReason, 17-value enum)
// - Set-Cookie refusal reasons (SetCookieBlockedReason, 19-value enum)
// - wire-ordered raw headers (h1: headersText; h2/h3: headers map only)
// - CHIPS partition keys and 3PCD exemption reasons
// - the真实 response status when CORS/cache paths hide it from responseReceived

/**
 * CHIPS partition key. CDP models it as an object
 * (`{ topLevelSite, hasCrossSiteAncestor }`), while a few older protocol
 * surfaces hand back the bare top-level site string — both shapes are kept so
 * neither form is silently dropped.
 */
export type NetworkCookiePartitionKey =
  | string
  | { topLevelSite?: string; hasCrossSiteAncestor?: boolean };

export interface NetworkAssociatedCookie {
  cookie?: {
    name: string;
    value: string;
    domain?: string;
    path?: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: string;
    partitionKey?: NetworkCookiePartitionKey;
  };
  blockedReasons: string[];
  exemptionReason?: string;
}

export interface NetworkBlockedSetCookie {
  cookieLine: string;
  blockedReasons: string[];
  cookie?: { name?: string; domain?: string };
}

export interface NetworkRequestExtraInfo {
  requestId: string;
  timestamp?: number;
  associatedCookies?: NetworkAssociatedCookie[];
  /** Wire-ordered raw request headers (capitalization preserved). */
  rawRequestHeaders?: Record<string, string>;
  /** Raw h1 request header text (wire order, duplicate headers preserved).
   *  Absent on HTTP/2+ — CDP does not synthesize it there. */
  headersText?: string;
  connectTimingRequestTime?: number;
  clientSecurityState?: Record<string, unknown>;
  cookiePartitionKey?: NetworkCookiePartitionKey;
  cookiePartitionKeyOpaque?: boolean;
}

export interface NetworkResponseExtraInfo {
  requestId: string;
  timestamp?: number;
  /** Raw response headers in wire order (duplicate headers joined with \n). */
  rawResponseHeaders?: Record<string, string>;
  /** Raw h1 header text. Absent on HTTP/2+ (CDP does not synthesize it). */
  headersText?: string;
  /** Status as seen by the network stack — authoritative on CORS failures
   *  and cache hits where responseReceived.status can differ. */
  statusCode?: number;
  resourceIPAddressSpace?: string;
  blockedCookies?: NetworkBlockedSetCookie[];
  exemptedCookies?: NetworkAssociatedCookie[];
}

export interface NetworkExtraInfoRecord {
  /**
   * ExtraInfo for the request currently in flight. Chrome reuses one
   * requestId for an entire redirect chain, so requestWillBeSentExtraInfo
   * fires once per hop — the earlier hops live in `requestHops`.
   */
  request?: NetworkRequestExtraInfo;
  /** Earlier request-side hops of the same redirect chain, oldest first. */
  requestHops?: NetworkRequestExtraInfo[];
  /** ExtraInfo for the final response of the record. */
  response?: NetworkResponseExtraInfo;
  /** Response-side hops (one per redirect), oldest first. */
  responseHops?: NetworkResponseExtraInfo[];
}

export interface NetworkMonitorLike {
  enable(): Promise<void>;
  disable(): Promise<void>;
  isEnabled(): boolean;
  getStatus(): NetworkStatus;
  getRequests(filter?: {
    url?: string;
    method?: string;
    limit?: number;
    includePreservedRequests?: boolean;
  }): NetworkRequest[];
  getRequest?(
    requestId: string,
    options?: { includePreservedRequests?: boolean },
  ): NetworkRequest | undefined;
  getPreservedNavigationInfo?(): {
    preservedNavigationCount: number;
    navigationArchived: boolean;
  };
  getResponses(filter?: { url?: string; status?: number; limit?: number }): NetworkResponse[];
  getActivity(requestId: string): NetworkActivity;
  getResponseBody(requestId: string): Promise<NetworkResponseBody | null>;
  getExtraInfo?(requestId: string): NetworkExtraInfoRecord | undefined;
  /** Opt in to wire-level ExtraInfo capture (CDP path only; mid-session attach supported). */
  setCaptureExtraInfo?(enabled: boolean): void;
  /** True when ExtraInfo opt-in is set AND the Network domain is enabled. */
  isCaptureExtraInfoEnabled?(): boolean;
  listExtraInfo?(filter?: {
    url?: string;
    limit?: number;
  }): Array<{ requestId: string; url?: string; extra: NetworkExtraInfoRecord }>;
  getAllJavaScriptResponses(): Promise<
    Array<{
      url: string;
      content: string;
      size: number;
      requestId: string;
    }>
  >;
  clearRecords(): void;
  clearInjectedBuffers(): Promise<{ xhrCleared: number; fetchCleared: number }>;
  resetInjectedInterceptors(): Promise<{ xhrReset: boolean; fetchReset: boolean }>;
  getStats(): NetworkStats;
  injectXHRInterceptor(options?: { persistent?: boolean }): Promise<void>;
  injectFetchInterceptor(options?: { persistent?: boolean }): Promise<void>;
  getXHRRequests(): Promise<Record<string, unknown>[]>;
  getFetchRequests(): Promise<Record<string, unknown>[]>;
  persistsAcrossContextSwitches?(): boolean;
}
