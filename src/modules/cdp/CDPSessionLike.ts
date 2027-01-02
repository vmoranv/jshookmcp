// Event payloads vary by method. Keep method variance compatible with typed CDP emitters.
type SessionListener = { handle(payload: unknown): void }['handle'];

/**
 * Minimal structural CDP session contract shared across browser, collector,
 * monitor, and domain layers without pulling in browser orchestration code.
 */
export interface CDPSessionLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: SessionListener): this;
  off(event: string, listener: SessionListener): this;
  detach(): Promise<void>;
  id?(): string;
}
