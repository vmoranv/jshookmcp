import type { CDPSessionLike } from '@modules/browser/CDPSessionLike';
import { logger } from '@utils/logger';
import { compileSafeRegex } from '@utils/safeRegExp';
import { ToolError } from '@errors/ToolError';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';

// ── Types ──

export type FetchInterceptAction = 'continue' | 'abort' | 'fulfill';

/** Resource types a mocked rule can be scoped to (CDP `Fetch.requestPaused.resourceType`). */
export type FetchResourceType =
  | 'fetch'
  | 'xhr'
  | 'script'
  | 'stylesheet'
  | 'image'
  | 'font'
  | 'media'
  | 'websocket'
  | 'other';

export const FETCH_RESOURCE_TYPES: readonly FetchResourceType[] = [
  'fetch',
  'xhr',
  'script',
  'stylesheet',
  'image',
  'font',
  'media',
  'websocket',
  'other',
];

/** CDP expects the capitalised Network.ResourceType enum in Fetch.enable patterns. */
const CDP_RESOURCE_TYPE: Record<FetchResourceType, string> = {
  fetch: 'Fetch',
  xhr: 'XHR',
  script: 'Script',
  stylesheet: 'Stylesheet',
  image: 'Image',
  font: 'Font',
  media: 'Media',
  websocket: 'WebSocket',
  other: 'Other',
};

/** Maximum size of a local body file served by a mock (5 MiB). */
export const MAX_FETCH_BODY_BYTES = 5 * 1024 * 1024;

const UPSTREAM_TIMEOUT_MS = 15_000;

/**
 * Normalise a CDP resource type (`XHR`, `Document`, …) to the mock enum.
 * Unknown CDP types (including `Document`) collapse to `other`.
 */
function normalizeResourceType(value: unknown): FetchResourceType | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const key = value.trim().toLowerCase();
  if (key.length === 0) {
    return undefined;
  }
  return (FETCH_RESOURCE_TYPES as readonly string[]).includes(key)
    ? (key as FetchResourceType)
    : 'other';
}

export interface FetchInterceptRule {
  /** Auto-generated rule ID */
  id: string;
  /** URL pattern to match against request URL */
  urlPattern: string;
  /** How to interpret urlPattern */
  urlPatternType: 'glob' | 'regex';
  /** Intercept stage: Request (before sending) or Response (after receiving) */
  stage: 'Request' | 'Response';
  /** Action to take when the rule matches */
  interceptAction: FetchInterceptAction;
  /** HTTP status code to return (default: 200) */
  responseCode: number;
  /** Custom response headers */
  responseHeaders: Array<{ name: string; value: string }>;
  /** Custom response body string */
  responseBody: string;
  /** Only match paused requests with this resource type */
  resourceType?: FetchResourceType;
  /** Local file path re-read on every matched request; bytes become the body */
  bodyPath?: string;
  /** http(s) URL proxied on every match; its status/headers/body become the response */
  upstream?: string;
  /** `Access-Control-Allow-Origin` for fulfilled responses */
  allowOrigin?: string;
  /** True when `responseCode`/`responseHeaders` were supplied by the caller */
  hasExplicitResponse: boolean;
  /** Number of times this rule has been matched */
  hitCount: number;
  /** Timestamp when rule was created */
  createdAt: number;
}

export interface FetchInterceptRuleInput {
  urlPattern: string;
  urlPatternType?: 'glob' | 'regex';
  stage?: 'Request' | 'Response';
  interceptAction?: FetchInterceptAction;
  responseCode?: number;
  responseHeaders?: Record<string, string>;
  responseBody?: string;
  resourceType?: FetchResourceType;
  /** Local file path; bytes are read fresh on every matched request. */
  bodyPath?: string;
  /** http(s) URL fetched server-side on every match. */
  upstream?: string;
  /** `Access-Control-Allow-Origin` for fulfilled responses. */
  allowOrigin?: string;
}

interface FetchRequestPausedEvent {
  requestId: string;
  request: {
    url: string;
    method: string;
    headers: Record<string, string>;
  };
  resourceType?: string;
  responseStatusCode?: number;
  responseHeaders?: Array<{ name: string; value: string }>;
  responseErrorReason?: string;
  networkId?: string;
}

interface ResolvedFulfill {
  statusCode: number;
  headers: Array<{ name: string; value: string }>;
  body: Buffer;
}

interface UpstreamResponse {
  statusCode: number;
  headers: Array<{ name: string; value: string }>;
  body: Buffer;
}

/** Response headers a mock must not replay verbatim (framing/encoding are recomputed by CDP). */
const UNSAFE_UPSTREAM_RESPONSE_HEADERS: Record<string, true> = {
  connection: true,
  'content-encoding': true,
  'content-length': true,
  'keep-alive': true,
  'proxy-authenticate': true,
  'proxy-authorization': true,
  'set-cookie': true,
  'set-cookie2': true,
  trailer: true,
  'transfer-encoding': true,
  upgrade: true,
};

/** Request headers never forwarded to an upstream mock (page credentials stay local). */
const BLOCKED_UPSTREAM_REQUEST_HEADERS: Record<string, true> = {
  authorization: true,
  connection: true,
  'content-length': true,
  'content-type': true,
  cookie: true,
  cookie2: true,
  host: true,
  'proxy-authorization': true,
  te: true,
  'transfer-encoding': true,
  upgrade: true,
};

const MIME_BY_EXTENSION: Record<string, string> = {
  '.css': 'text/css',
  '.gif': 'image/gif',
  '.htm': 'text/html',
  '.html': 'text/html',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.mjs': 'text/javascript',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.xml': 'application/xml',
};

// ── FetchInterceptor ──

export class FetchInterceptor {
  private cdpSession: CDPSessionLike;
  private rules: Map<string, FetchInterceptRule> = new Map();
  private enabled = false;
  private eventHandler: ((params: FetchRequestPausedEvent) => void) | null = null;
  private compiledPatterns: Map<string, RegExp> = new Map();

  constructor(cdpSession: CDPSessionLike) {
    this.cdpSession = cdpSession;
  }

  /**
   * Enable Fetch domain interception with the given rules.
   * If already enabled, merges new rules with existing ones. A rule with the
   * same `urlPattern` + `resourceType` + `stage` replaces the existing rule in
   * place (its id and hit count are preserved).
   */
  async enable(ruleInputs: FetchInterceptRuleInput[]): Promise<FetchInterceptRule[]> {
    const newRules: FetchInterceptRule[] = [];

    for (const input of ruleInputs) {
      const rule = this.createRule(input);
      // Compile BEFORE storing: a rejected pattern must not leave a rule in the
      // map with no compiled pattern (which would silently never match).
      const compiled = this.compilePattern(rule);
      this.rules.set(rule.id, rule);
      this.compiledPatterns.set(rule.id, compiled);
      newRules.push(rule);
    }

    // Register the listener before enabling the domain: requests paused
    // between `Fetch.enable` and listener attachment would otherwise hang.
    const addedHandler = this.eventHandler === null;
    if (!this.eventHandler) {
      this.eventHandler = (params: FetchRequestPausedEvent) => {
        void this.handleRequestPaused(params);
      };
      this.cdpSession.on('Fetch.requestPaused', this.eventHandler);
    }

    try {
      await this.applyRules();
    } catch (error) {
      if (addedHandler && this.eventHandler) {
        try {
          this.cdpSession.off('Fetch.requestPaused', this.eventHandler);
        } catch {
          /* best-effort rollback */
        }
        this.eventHandler = null;
      }
      throw error;
    }

    this.enabled = true;
    logger.info(`FetchInterceptor enabled with ${this.rules.size} rule(s)`);
    return newRules;
  }

  /**
   * Disable all interception, remove all rules, detach event handler.
   */
  async disable(): Promise<{ removedRules: number }> {
    const count = this.rules.size;

    if (this.eventHandler) {
      try {
        this.cdpSession.off('Fetch.requestPaused', this.eventHandler);
      } catch {
        /* best-effort detach */
      }
      this.eventHandler = null;
    }

    try {
      await this.cdpSession.send('Fetch.disable');
    } catch (error) {
      logger.warn('Fetch.disable failed:', error);
    }

    this.rules.clear();
    this.compiledPatterns.clear();
    this.enabled = false;
    logger.info(`FetchInterceptor disabled, removed ${count} rule(s)`);
    return { removedRules: count };
  }

  /**
   * Remove a specific rule by ID. If no rules remain, disables Fetch domain.
   */
  async removeRule(ruleId: string): Promise<boolean> {
    const removed = this.rules.delete(ruleId);
    this.compiledPatterns.delete(ruleId);

    if (removed) {
      if (this.rules.size === 0) {
        await this.disable();
      } else {
        await this.applyRules();
      }
    }

    return removed;
  }

  /**
   * List all active rules with hit statistics.
   */
  listRules(): {
    enabled: boolean;
    rules: FetchInterceptRule[];
    totalHits: number;
  } {
    const rules = Array.from(this.rules.values());
    return {
      enabled: this.enabled,
      rules,
      totalHits: rules.reduce((sum, r) => sum + r.hitCount, 0),
    };
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  // ── Private ──

  /** Upsert key: same URL pattern, resource type and stage replace each other. */
  private ruleKey(rule: {
    urlPattern: string;
    resourceType?: FetchResourceType;
    stage?: 'Request' | 'Response';
  }): string {
    return `${rule.urlPattern}\u0000${rule.resourceType ?? ''}\u0000${rule.stage ?? 'Response'}`;
  }

  private createRule(input: FetchInterceptRuleInput): FetchInterceptRule {
    const headers: Array<{ name: string; value: string }> = [];
    if (input.responseHeaders) {
      for (const [name, value] of Object.entries(input.responseHeaders)) {
        headers.push({ name, value });
      }
    }

    const resourceType = normalizeResourceType(input.resourceType);
    const stage = input.stage ?? 'Response';

    let existing: FetchInterceptRule | undefined;
    const key = this.ruleKey({ urlPattern: input.urlPattern, resourceType, stage });
    for (const candidate of this.rules.values()) {
      if (this.ruleKey(candidate) === key) {
        existing = candidate;
        break;
      }
    }

    return {
      id: existing?.id ?? randomUUID().slice(0, 8),
      urlPattern: input.urlPattern,
      urlPatternType: input.urlPatternType ?? 'glob',
      stage,
      interceptAction: input.interceptAction ?? 'fulfill',
      responseCode: input.responseCode ?? 200,
      responseHeaders: headers,
      responseBody: input.responseBody ?? '',
      resourceType,
      bodyPath: input.bodyPath,
      upstream: input.upstream,
      allowOrigin: input.allowOrigin,
      hasExplicitResponse: input.responseCode !== undefined || input.responseHeaders !== undefined,
      hitCount: existing?.hitCount ?? 0,
      createdAt: existing?.createdAt ?? Date.now(),
    };
  }

  private compilePattern(rule: FetchInterceptRule): RegExp {
    if (rule.urlPatternType === 'regex') {
      // Reject ReDoS-shaped and over-long patterns outright. The old code fell
      // back to a literal-escape regex on any compile failure, which silently
      // turned the rule into a no-op control; `pattern.test` runs per paused
      // request, so a catastrophic pattern would hang interception session-wide.
      try {
        return compileSafeRegex(rule.urlPattern, 'i');
      } catch (error) {
        throw new ToolError(
          'VALIDATION',
          `Invalid urlPattern "${rule.urlPattern}" for urlPatternType=regex: ${
            error instanceof Error ? error.message : String(error)
          }`,
          {
            details: { urlPattern: rule.urlPattern },
            cause: error instanceof Error ? error : undefined,
          },
        );
      }
    }

    // Glob → regex: * matches anything except /, ** matches anything
    const escaped = rule.urlPattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '⟨GLOBSTAR⟩')
      .replace(/\*/g, '[^/]*')
      .replace(/⟨GLOBSTAR⟩/g, '.*');
    return new RegExp(escaped, 'i');
  }

  private async applyRules(): Promise<void> {
    // Build CDP RequestPattern array from rules
    const patterns: Array<{
      urlPattern: string;
      requestStage: 'Request' | 'Response';
      resourceType?: string;
    }> = [];

    for (const rule of this.rules.values()) {
      const pattern: (typeof patterns)[number] = {
        urlPattern: rule.urlPatternType === 'glob' ? rule.urlPattern : '*',
        requestStage: rule.stage,
      };
      if (rule.resourceType) {
        pattern.resourceType = CDP_RESOURCE_TYPE[rule.resourceType];
      }
      patterns.push(pattern);
    }

    // If no patterns, use a wildcard to catch everything (we filter in handler)
    if (patterns.length === 0) {
      return;
    }

    try {
      // Disable first to reset state, then re-enable with new patterns
      try {
        await this.cdpSession.send('Fetch.disable');
      } catch {
        /* ignore if not yet enabled */
      }

      await this.cdpSession.send('Fetch.enable', {
        patterns: patterns.length > 0 ? patterns : [{ urlPattern: '*', requestStage: 'Response' }],
        handleAuthRequests: false,
      });
    } catch (error) {
      logger.error('Failed to apply Fetch interception rules:', error);
      throw error;
    }
  }

  /**
   * CDP signals a Response-stage pause with responseStatusCode (success) or
   * responseErrorReason (failed/blocked). Everything else is a Request-stage
   * pause. When the event carries no response info we also consult the rules:
   * a bare event can only be a request-stage pause if a Request-stage rule
   * caused the domain to pause there.
   */
  private resolvePauseStage(params: FetchRequestPausedEvent): 'Request' | 'Response' {
    if (params.responseStatusCode !== undefined || params.responseErrorReason !== undefined) {
      return 'Response';
    }
    for (const rule of this.rules.values()) {
      if (rule.stage === 'Request') {
        return 'Request';
      }
    }
    return 'Response';
  }

  private matchesResourceType(rule: FetchInterceptRule, actual: unknown): boolean {
    if (!rule.resourceType) {
      return true;
    }
    return normalizeResourceType(actual) === rule.resourceType;
  }

  private async handleRequestPaused(params: FetchRequestPausedEvent): Promise<void> {
    const requestUrl = params.request.url;
    const pauseStage = this.resolvePauseStage(params);

    // Find matching rule for the stage that actually paused the request.
    for (const [ruleId, rule] of this.rules) {
      if (rule.stage !== pauseStage) {
        continue;
      }
      if (!this.matchesResourceType(rule, params.resourceType)) {
        continue;
      }
      const pattern = this.compiledPatterns.get(ruleId);
      if (!pattern) continue;

      if (pattern.test(requestUrl)) {
        rule.hitCount++;
        logger.info(`[FetchInterceptor] Rule "${rule.urlPattern}" matched: ${requestUrl}`);

        const handled = await this.applyMatchedRule(rule, params, requestUrl);
        if (handled) {
          return;
        }
      }
    }

    // No rule matched — pass through
    await this.continueOriginalRequest(params, requestUrl);
  }

  private async applyMatchedRule(
    rule: FetchInterceptRule,
    params: FetchRequestPausedEvent,
    requestUrl: string,
  ): Promise<boolean> {
    try {
      switch (rule.interceptAction) {
        case 'continue':
          await this.continuePausedRequest(params);
          return true;
        case 'abort':
          await this.cdpSession.send('Fetch.failRequest', {
            requestId: params.requestId,
            errorReason: 'Failed',
          });
          return true;
        case 'fulfill': {
          const resolved = await this.resolveFulfill(rule, params);
          if (!resolved) {
            // No mock source and no explicit status/headers: let the network win.
            await this.continuePausedRequest(params);
            return true;
          }
          await this.cdpSession.send('Fetch.fulfillRequest', {
            requestId: params.requestId,
            responseCode: resolved.statusCode,
            responseHeaders: resolved.headers,
            body: resolved.body.toString('base64'),
          });
          return true;
        }
      }
    } catch (error) {
      logger.error(`[FetchInterceptor] ${rule.interceptAction} failed for ${requestUrl}:`, error);
      return false;
    }
  }

  /**
   * Resolution order: local body file → upstream proxy → inline responseBody →
   * explicit empty response → nothing (caller continues the request).
   */
  private async resolveFulfill(
    rule: FetchInterceptRule,
    params: FetchRequestPausedEvent,
  ): Promise<ResolvedFulfill | null> {
    if (rule.bodyPath) {
      const body = await this.readBodyFile(rule.bodyPath, params.request.url);
      if (!body) {
        return null;
      }
      const extension = extname(rule.bodyPath).toLowerCase();
      return {
        statusCode: rule.responseCode,
        headers: this.buildFulfillHeaders(
          rule,
          MIME_BY_EXTENSION[extension] ?? 'application/octet-stream',
        ),
        body,
      };
    }

    if (rule.upstream) {
      const upstream = await this.fetchUpstream(rule, params);
      if (!upstream) {
        return null;
      }
      return {
        statusCode: upstream.statusCode,
        headers: this.buildUpstreamHeaders(rule, upstream.headers),
        body: upstream.body,
      };
    }

    if (rule.responseBody.length > 0) {
      const body = Buffer.from(rule.responseBody, 'utf-8');
      const jsonHint =
        rule.responseBody.startsWith('{') || rule.responseBody.startsWith('[')
          ? 'application/json'
          : undefined;
      return {
        statusCode: rule.responseCode,
        headers: this.buildFulfillHeaders(rule, jsonHint),
        body,
      };
    }

    if (rule.hasExplicitResponse) {
      return {
        statusCode: rule.responseCode,
        headers: this.buildFulfillHeaders(rule, undefined),
        body: Buffer.alloc(0),
      };
    }

    return null;
  }

  /** Read the configured body file from disk (never cached across requests). */
  private async readBodyFile(path: string, requestUrl: string): Promise<Buffer | null> {
    try {
      const stats = await stat(path);
      if (!stats.isFile()) {
        logger.warn(`[FetchInterceptor] body path is not a file: ${path} (${requestUrl})`);
        return null;
      }
      if (stats.size > MAX_FETCH_BODY_BYTES) {
        logger.warn(
          `[FetchInterceptor] body file exceeds ${MAX_FETCH_BODY_BYTES} bytes: ${path} (${requestUrl})`,
        );
        return null;
      }
      const buffer = await readFile(path);
      if (buffer.length > MAX_FETCH_BODY_BYTES) {
        logger.warn(
          `[FetchInterceptor] body file exceeds ${MAX_FETCH_BODY_BYTES} bytes after read: ${path}`,
        );
        return null;
      }
      return buffer;
    } catch (error) {
      logger.warn(`[FetchInterceptor] failed to read body file ${path} (${requestUrl}):`, error);
      return null;
    }
  }

  /** Fetch the configured upstream URL, forwarding only non-credential request headers. */
  private async fetchUpstream(
    rule: FetchInterceptRule,
    params: FetchRequestPausedEvent,
  ): Promise<UpstreamResponse | null> {
    const target = rule.upstream;
    if (!target) {
      return null;
    }
    const method = params.request.method?.toUpperCase() === 'HEAD' ? 'HEAD' : 'GET';

    try {
      const response = await fetch(target, {
        method,
        headers: this.buildUpstreamRequestHeaders(params.request.headers),
        redirect: 'follow',
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      const headers: Array<{ name: string; value: string }> = [];
      response.headers.forEach((value, name) => {
        headers.push({ name, value });
      });
      const body = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await response.arrayBuffer());
      return { statusCode: response.status, headers, body };
    } catch (error) {
      logger.warn(`[FetchInterceptor] upstream fetch failed for ${target}:`, error);
      return null;
    }
  }

  private buildUpstreamRequestHeaders(
    pageHeaders: Record<string, string> | undefined,
  ): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(pageHeaders ?? {})) {
      if (BLOCKED_UPSTREAM_REQUEST_HEADERS[name.toLowerCase()]) {
        continue;
      }
      headers[name] = value;
    }
    return headers;
  }

  private buildFulfillHeaders(
    rule: FetchInterceptRule,
    fallbackContentType: string | undefined,
  ): Array<{ name: string; value: string }> {
    const headers = [...rule.responseHeaders];

    if (!headers.some((h) => h.name.toLowerCase() === 'content-type')) {
      headers.push({ name: 'Content-Type', value: fallbackContentType ?? 'text/plain' });
    }

    return this.applyAllowOrigin(headers, rule);
  }

  private buildUpstreamHeaders(
    rule: FetchInterceptRule,
    upstreamHeaders: Array<{ name: string; value: string }>,
  ): Array<{ name: string; value: string }> {
    const headers = upstreamHeaders.filter(
      (h) => !UNSAFE_UPSTREAM_RESPONSE_HEADERS[h.name.toLowerCase()],
    );

    for (const override of rule.responseHeaders) {
      const index = headers.findIndex((h) => h.name.toLowerCase() === override.name.toLowerCase());
      if (index >= 0) {
        headers[index] = override;
      } else {
        headers.push(override);
      }
    }

    if (!headers.some((h) => h.name.toLowerCase() === 'content-type')) {
      headers.push({ name: 'Content-Type', value: 'application/octet-stream' });
    }

    return this.applyAllowOrigin(headers, rule);
  }

  /**
   * `allowOrigin` is an explicit override (even over an upstream CORS header);
   * without it fulfilled responses keep CDP-mock behaviour and default to `*`.
   */
  private applyAllowOrigin(
    headers: Array<{ name: string; value: string }>,
    rule: FetchInterceptRule,
  ): Array<{ name: string; value: string }> {
    if (rule.allowOrigin) {
      const filtered = headers.filter(
        (header) => header.name.toLowerCase() !== 'access-control-allow-origin',
      );
      filtered.push({ name: 'Access-Control-Allow-Origin', value: rule.allowOrigin });
      return filtered;
    }

    if (!headers.some((header) => header.name.toLowerCase() === 'access-control-allow-origin')) {
      headers.push({ name: 'Access-Control-Allow-Origin', value: '*' });
    }

    return headers;
  }

  private async continuePausedRequest(params: FetchRequestPausedEvent): Promise<void> {
    if (params.responseStatusCode !== undefined || params.responseErrorReason !== undefined) {
      await this.cdpSession.send('Fetch.continueResponse', {
        requestId: params.requestId,
      });
      return;
    }

    await this.cdpSession.send('Fetch.continueRequest', {
      requestId: params.requestId,
    });
  }

  private async continueOriginalRequest(
    params: FetchRequestPausedEvent,
    requestUrl: string,
  ): Promise<void> {
    try {
      await this.continuePausedRequest(params);
    } catch (error) {
      logger.warn(`[FetchInterceptor] continue failed for ${requestUrl}:`, error);
    }
  }
}
