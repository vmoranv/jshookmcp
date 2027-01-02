/**
 * Shared types, constants, and type-guard utilities for the network domain handlers.
 */

// ── Constants ──

/**
 * Every static resource type (lower-cased for case-insensitive matching).
 * Used by the explicit `includeStatic=false` opt-out.
 */
export const STATIC_RESOURCE_TYPES: Readonly<Record<string, true>> = {
  image: true,
  font: true,
  stylesheet: true,
  media: true,
  manifest: true,
  ping: true,
  texttrack: true,
  other: true,
};

/** Priority order for smart sorting (lower = higher priority). */
export const TYPE_SORT_PRIORITY: Record<string, number> = {
  XHR: 0,
  Fetch: 1,
  Document: 2,
  Script: 3,
  WebSocket: 4,
  EventSource: 5,
};
export const DEFAULT_SORT_PRIORITY = 6;

// ── Helper Types ──

export interface NetworkRequestPayload {
  requestId?: string;
  rawRequestId?: string;
  sessionId?: string;
  targetId?: string;
  targetType?: string;
  frameId?: string;
  url: string;
  method: string;
  type?: string;
  timestamp?: number;
  /** Which layer captured this request: CDP protocol, in-page JS interceptor, or external proxy. */
  captureSource?: 'cdp' | 'inpage' | 'proxy';
  [key: string]: unknown;
}

export interface NetworkResponsePayload {
  status: number;
  [key: string]: unknown;
}

// ── CPU Profile Helpers (re-exported for backward compatibility) ──

export {
  buildHotFunctions,
  isCpuProfileNodePayload,
  toCpuProfilePayload,
} from '@server/domains/shared/cpu-profile';

// ── Type Guards ──

export const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export const isNetworkRequestPayload = (value: unknown): value is NetworkRequestPayload => {
  if (!isObjectRecord(value)) {
    return false;
  }
  return typeof value.url === 'string' && typeof value.method === 'string';
};

export const isNetworkResponsePayload = (value: unknown): value is NetworkResponsePayload => {
  if (!isObjectRecord(value)) {
    return false;
  }
  return isFiniteNumber(value.status);
};

export const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

export const asOptionalString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

export const asOptionalBoolean = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined;

export const asOptionalNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export const asOptionalStringArray = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.every((item) => typeof item === 'string') ? value : undefined;
};
