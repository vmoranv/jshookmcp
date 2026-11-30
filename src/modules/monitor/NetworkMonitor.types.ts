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
