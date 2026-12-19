import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const loggerState = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

const uuidState = vi.hoisted(() => ({
  counter: 0,
}));

vi.mock('@utils/logger', () => ({
  logger: loggerState,
}));

// Mock crypto.randomUUID to return predictable but unique IDs
// Source code uses .slice(0, 8) on the UUID, so the first 8 chars must be unique
vi.mock('node:crypto', async () => {
  const actual = await vi.importActual<typeof import('node:crypto')>('node:crypto');
  return {
    ...actual,
    randomUUID: () => {
      const n = ++uuidState.counter;
      // Ensure the first 8 chars are unique per call
      return `r${String(n).padStart(7, '0')}-0000-0000-0000-000000000000`;
    },
  };
});

import { FetchInterceptor } from '@modules/monitor/FetchInterceptor';
import { TEST_URLS, buildTestUrl, withPath } from '@tests/shared/test-urls';

const UPSTREAM_DATA_URL = buildTestUrl('upstream', { path: 'data' });
const UPSTREAM_HEAD_URL = buildTestUrl('upstream', { path: 'head' });
const UPSTREAM_DOWN_URL = buildTestUrl('upstream', { path: 'down' });
const APP_ORIGIN = buildTestUrl('app', { suffix: 'example' });
const OLD_ORIGIN = buildTestUrl('old', { suffix: 'example' });
const NEW_ORIGIN = buildTestUrl('new', { suffix: 'example' });

function createMockSession() {
  const listeners = new Map<string, Set<(payload: any) => void>>();
  const send = vi.fn(async (..._args: any[]) => ({}));
  const on = vi.fn((event: string, handler: (payload: any) => void) => {
    const group = listeners.get(event) ?? new Set<(payload: any) => void>();
    group.add(handler);
    listeners.set(event, group);
  });
  const off = vi.fn((event: string, handler: (payload: any) => void) => {
    listeners.get(event)?.delete(handler);
  });

  const emit = (event: string, payload: any) => {
    listeners.get(event)?.forEach((handler) => handler(payload));
  };

  return {
    session: { send, on, off } as any,
    send,
    emit,
    on,
    off,
  };
}

describe('FetchInterceptor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loggerState.debug.mockReset();
    loggerState.info.mockReset();
    loggerState.warn.mockReset();
    loggerState.error.mockReset();
    uuidState.counter = 0; // Reset counter for consistent tests
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // ── enable ────────────────────────────────────────────────────────────
  describe('enable', () => {
    it('creates rules and enables Fetch domain', async () => {
      const { session, send } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      const rules = await interceptor.enable([{ urlPattern: '*api/test*' }]);

      expect(rules).toHaveLength(1);
      expect(rules[0]).toMatchObject({
        urlPattern: '*api/test*',
        urlPatternType: 'glob',
        stage: 'Response',
        interceptAction: 'fulfill',
        responseCode: 200,
        responseHeaders: [],
        responseBody: '',
        hitCount: 0,
      });
      expect(rules[0]?.id).toBe('r0000001');
      expect(send).toHaveBeenCalledWith('Fetch.disable');
      expect(send).toHaveBeenCalledWith(
        'Fetch.enable',
        expect.objectContaining({
          patterns: expect.any(Array),
          handleAuthRequests: false,
        }),
      );
      expect(interceptor.isEnabled()).toBe(true);
    });

    it('applies default values for optional rule fields', async () => {
      const { session } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      const rules = await interceptor.enable([{ urlPattern: '*test*' }]);

      expect(rules[0]).toMatchObject({
        urlPatternType: 'glob',
        stage: 'Response',
        interceptAction: 'fulfill',
        responseCode: 200,
        responseBody: '',
        responseHeaders: [],
      });
    });

    it('converts responseHeaders object to array format', async () => {
      const { session } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      const rules = await interceptor.enable([
        {
          urlPattern: '*test*',
          responseHeaders: {
            'Content-Type': 'application/json',
            'X-Custom': 'value',
          },
        },
      ]);

      expect(rules[0]?.responseHeaders).toEqual([
        { name: 'Content-Type', value: 'application/json' },
        { name: 'X-Custom', value: 'value' },
      ]);
    });

    it('supports regex urlPatternType', async () => {
      const { session } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      const rules = await interceptor.enable([
        {
          urlPattern: '/api/v[12]/users',
          urlPatternType: 'regex',
          stage: 'Request',
        },
      ]);

      expect(rules[0]).toMatchObject({
        urlPattern: '/api/v[12]/users',
        urlPatternType: 'regex',
        stage: 'Request',
        interceptAction: 'fulfill',
      });
    });

    it('merges new rules with existing ones on subsequent enable calls', async () => {
      const { session } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*first*' }]);
      const secondRules = await interceptor.enable([{ urlPattern: '*second*' }]);

      const status = interceptor.listRules();
      expect(status.rules).toHaveLength(2);
      expect(secondRules).toHaveLength(1);
    });

    it('reuses event handler on subsequent enable calls', async () => {
      const { session, on } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*first*' }]);
      await interceptor.enable([{ urlPattern: '*second*' }]);

      // Should only register event handler once
      const fetchHandlerCalls = on.mock.calls.filter(([event]) => event === 'Fetch.requestPaused');
      expect(fetchHandlerCalls).toHaveLength(1);
    });

    it('throws when Fetch.enable fails', async () => {
      const { session, send } = createMockSession();
      send.mockImplementation(async (method: string) => {
        if (method === 'Fetch.enable') {
          throw new Error('CDP error');
        }
        return {};
      });

      const interceptor = new FetchInterceptor(session);

      await expect(interceptor.enable([{ urlPattern: '*test*' }])).rejects.toThrow('CDP error');
      expect(loggerState.error).toHaveBeenCalled();
    });
  });

  // ── disable ───────────────────────────────────────────────────────────
  describe('disable', () => {
    it('removes all rules and disables Fetch domain', async () => {
      const { session, send, off } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*test*' }]);
      const result = await interceptor.disable();

      expect(result).toEqual({ removedRules: 1 });
      expect(send).toHaveBeenCalledWith('Fetch.disable');
      expect(interceptor.isEnabled()).toBe(false);
      expect(interceptor.listRules().rules).toHaveLength(0);
      expect(off).toHaveBeenCalledWith('Fetch.requestPaused', expect.any(Function));
    });

    it('handles Fetch.disable failure gracefully', async () => {
      const { session, send } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*test*' }]);

      send.mockImplementation(async (method: string) => {
        if (method === 'Fetch.disable') {
          throw new Error('Already disabled');
        }
        return {};
      });

      const result = await interceptor.disable();

      expect(result).toEqual({ removedRules: 1 });
      expect(loggerState.warn).toHaveBeenCalled();
      expect(interceptor.isEnabled()).toBe(false);
    });

    it('handles off() failure gracefully', async () => {
      const { session, off } = createMockSession();
      off.mockImplementation(() => {
        throw new Error('Handler not found');
      });

      const interceptor = new FetchInterceptor(session);
      await interceptor.enable([{ urlPattern: '*test*' }]);

      // Should not throw
      const result = await interceptor.disable();
      expect(result).toEqual({ removedRules: 1 });
    });

    it('returns zero when no rules exist', async () => {
      const { session } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      const result = await interceptor.disable();

      expect(result).toEqual({ removedRules: 0 });
    });
  });

  // ── removeRule ────────────────────────────────────────────────────────
  describe('removeRule', () => {
    it('removes a specific rule by ID', async () => {
      const { session } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      const rules = await interceptor.enable([{ urlPattern: '*test*' }]);
      const ruleId = rules[0]!.id;

      const removed = await interceptor.removeRule(ruleId);

      expect(removed).toBe(true);
      expect(interceptor.listRules().rules).toHaveLength(0);
      expect(interceptor.isEnabled()).toBe(false);
    });

    it('returns false for unknown rule ID', async () => {
      const { session } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*test*' }]);

      const removed = await interceptor.removeRule('unknown-id');

      expect(removed).toBe(false);
      expect(interceptor.listRules().rules).toHaveLength(1);
    });

    it('reapplies rules when rules remain after removal', async () => {
      const { session, send } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      // UUID counter generates unique IDs for each rule
      const rules = await interceptor.enable([
        { urlPattern: '*first*' },
        { urlPattern: '*second*' },
      ]);

      expect(rules).toHaveLength(2);
      expect(rules[0]!.id).not.toBe(rules[1]!.id);

      send.mockClear();

      await interceptor.removeRule(rules[0]!.id);

      expect(interceptor.listRules().rules).toHaveLength(1);
      expect(interceptor.isEnabled()).toBe(true);
      // Should have called applyRules
      expect(send).toHaveBeenCalledWith('Fetch.disable');
      expect(send).toHaveBeenCalledWith('Fetch.enable', expect.anything());
    });
  });

  // ── listRules ─────────────────────────────────────────────────────────
  describe('listRules', () => {
    it('returns enabled status and rules with total hits', async () => {
      const { session } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*test*' }, { urlPattern: '*api*' }]);

      const status = interceptor.listRules();

      expect(status.enabled).toBe(true);
      expect(status.rules).toHaveLength(2);
      expect(status.totalHits).toBe(0);
    });

    it('returns disabled status when not enabled', () => {
      const { session } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      const status = interceptor.listRules();

      expect(status.enabled).toBe(false);
      expect(status.rules).toHaveLength(0);
      expect(status.totalHits).toBe(0);
    });
  });

  // ── isEnabled ─────────────────────────────────────────────────────────
  describe('isEnabled', () => {
    it('returns false initially', () => {
      const { session } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      expect(interceptor.isEnabled()).toBe(false);
    });

    it('returns true after enable', async () => {
      const { session } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*test*' }]);

      expect(interceptor.isEnabled()).toBe(true);
    });

    it('returns false after disable', async () => {
      const { session } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*test*' }]);
      await interceptor.disable();

      expect(interceptor.isEnabled()).toBe(false);
    });
  });

  // ── handleRequestPaused ───────────────────────────────────────────────
  describe('handleRequestPaused (via emit)', () => {
    it('matches glob pattern and fulfills request', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        {
          urlPattern: '*api/users*',
          responseCode: 201,
          responseBody: '{"users":[]}',
        },
      ]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: {
          url: withPath(TEST_URLS.root, 'api/users?page=1'),
          method: 'GET',
          headers: {},
        },
      });

      // Wait for async handler
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith('Fetch.fulfillRequest', {
        requestId: 'req-1',
        responseCode: 201,
        responseHeaders: expect.arrayContaining([
          { name: 'Content-Type', value: 'application/json' },
          { name: 'Access-Control-Allow-Origin', value: '*' },
        ]),
        body: expect.any(String),
      });

      const status = interceptor.listRules();
      expect(status.totalHits).toBe(1);
    });

    it('matches regex pattern', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        {
          urlPattern: '/api/v[12]/users',
          urlPatternType: 'regex',
          responseBody: '[]',
        },
      ]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: {
          url: withPath(TEST_URLS.root, 'api/v1/users'),
          method: 'GET',
          headers: {},
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith('Fetch.fulfillRequest', expect.anything());
    });

    it('continues matched request when interceptAction is continue', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        {
          urlPattern: '*api/users*',
          interceptAction: 'continue',
        },
      ]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-continue',
        request: {
          url: withPath(TEST_URLS.root, 'api/users?page=1'),
          method: 'GET',
          headers: {},
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith('Fetch.continueRequest', {
        requestId: 'req-continue',
      });
      expect(send).not.toHaveBeenCalledWith('Fetch.fulfillRequest', expect.anything());
      expect(send).not.toHaveBeenCalledWith('Fetch.failRequest', expect.anything());
      expect(interceptor.listRules().totalHits).toBe(1);
    });

    it('aborts matched request when interceptAction is abort', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        {
          urlPattern: '*api/users*',
          interceptAction: 'abort',
        },
      ]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-abort',
        request: {
          url: withPath(TEST_URLS.root, 'api/users?page=1'),
          method: 'GET',
          headers: {},
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith('Fetch.failRequest', {
        requestId: 'req-abort',
        errorReason: 'Failed',
      });
      expect(send).not.toHaveBeenCalledWith('Fetch.fulfillRequest', expect.anything());
      expect(interceptor.listRules().totalHits).toBe(1);
    });

    it('rejects an invalid regex instead of silently matching literally', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      // Fail closed: a pattern that cannot compile used to silently degrade to a
      // literal match, so a caller who wrote a broken regex still saw their rule
      // "work" — and a ReDoS-shaped-but-valid pattern was accepted outright. Both
      // are now rejected at enable() time, before the rule is stored.
      await expect(
        interceptor.enable([
          {
            urlPattern: '[invalid(regex',
            urlPatternType: 'regex',
            responseBody: 'matched',
          },
        ]),
      ).rejects.toThrow(/urlPattern/);

      send.mockClear();

      // Nothing was stored, so nothing intercepts.
      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: {
          url: withPath(TEST_URLS.root, '[invalid(regex'),
          method: 'GET',
          headers: {},
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).not.toHaveBeenCalledWith('Fetch.fulfillRequest', expect.anything());
    });

    it('continues request when no rule matches', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*api/users*' }]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: {
          url: withPath(TEST_URLS.root, 'api/products'),
          method: 'GET',
          headers: {},
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith('Fetch.continueRequest', {
        requestId: 'req-1',
      });
    });

    it('continues response when no rule matches at response stage', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*api/users*' }]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: {
          url: withPath(TEST_URLS.root, 'api/products'),
          method: 'GET',
          headers: {},
        },
        responseStatusCode: 200,
        responseHeaders: [],
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith('Fetch.continueResponse', {
        requestId: 'req-1',
      });
    });

    it('auto-detects JSON content type from body', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        {
          urlPattern: '*test*',
          responseBody: '{"key":"value"}',
        },
      ]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: { url: withPath(TEST_URLS.root, 'test'), method: 'GET', headers: {} },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith(
        'Fetch.fulfillRequest',
        expect.objectContaining({
          responseHeaders: expect.arrayContaining([
            { name: 'Content-Type', value: 'application/json' },
          ]),
        }),
      );
    });

    it('auto-detects JSON array content type from body', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        {
          urlPattern: '*test*',
          responseBody: '[1,2,3]',
        },
      ]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: { url: withPath(TEST_URLS.root, 'test'), method: 'GET', headers: {} },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith(
        'Fetch.fulfillRequest',
        expect.objectContaining({
          responseHeaders: expect.arrayContaining([
            { name: 'Content-Type', value: 'application/json' },
          ]),
        }),
      );
    });

    it('uses text/plain for non-JSON body', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        {
          urlPattern: '*test*',
          responseBody: 'plain text',
        },
      ]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: { url: withPath(TEST_URLS.root, 'test'), method: 'GET', headers: {} },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith(
        'Fetch.fulfillRequest',
        expect.objectContaining({
          responseHeaders: expect.arrayContaining([{ name: 'Content-Type', value: 'text/plain' }]),
        }),
      );
    });

    it('preserves existing Content-Type header', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        {
          urlPattern: '*test*',
          responseBody: '<html></html>',
          responseHeaders: {
            'content-type': 'text/html',
          },
        },
      ]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: { url: withPath(TEST_URLS.root, 'test'), method: 'GET', headers: {} },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      const fulfillCall = send.mock.calls.find(([method]) => method === 'Fetch.fulfillRequest');
      const headers = fulfillCall?.[1]?.responseHeaders as Array<{ name: string; value: string }>;

      // Should have only one Content-Type header (the custom one)
      const contentTypes = headers?.filter((h) => h.name.toLowerCase() === 'content-type');
      expect(contentTypes).toHaveLength(1);
      expect(contentTypes?.[0]?.value).toBe('text/html');
    });

    it('preserves existing Access-Control-Allow-Origin header', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        {
          urlPattern: '*test*',
          responseHeaders: {
            'Access-Control-Allow-Origin': 'https://specific.com',
          },
        },
      ]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: { url: withPath(TEST_URLS.root, 'test'), method: 'GET', headers: {} },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      const fulfillCall = send.mock.calls.find(([method]) => method === 'Fetch.fulfillRequest');
      const headers = fulfillCall?.[1]?.responseHeaders as Array<{ name: string; value: string }>;

      const corsHeaders = headers?.filter(
        (h) => h.name.toLowerCase() === 'access-control-allow-origin',
      );
      expect(corsHeaders).toHaveLength(1);
      expect(corsHeaders?.[0]?.value).toBe('https://specific.com');
    });

    it('handles fulfillRequest failure gracefully', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*test*', responseBody: 'data' }]);

      send.mockImplementation(async (method: string) => {
        if (method === 'Fetch.fulfillRequest') {
          throw new Error('Network error');
        }
        return {};
      });

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: { url: withPath(TEST_URLS.root, 'test'), method: 'GET', headers: {} },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(loggerState.error).toHaveBeenCalled();
      // Should fall through to continueRequest
      expect(send).toHaveBeenCalledWith('Fetch.continueRequest', { requestId: 'req-1' });
    });

    it('falls through when abort action fails', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*test*', interceptAction: 'abort' }]);

      send.mockImplementation(async (method: string) => {
        if (method === 'Fetch.failRequest') {
          throw new Error('Abort failed');
        }
        return {};
      });

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: { url: withPath(TEST_URLS.root, 'test'), method: 'GET', headers: {} },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(loggerState.error).toHaveBeenCalled();
      expect(send).toHaveBeenCalledWith('Fetch.continueRequest', { requestId: 'req-1' });
    });

    it('handles continueRequest failure gracefully', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*nomatch*' }]);

      send.mockImplementation(async (method: string) => {
        if (method === 'Fetch.continueRequest') {
          throw new Error('Request already handled');
        }
        return {};
      });

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: { url: withPath(TEST_URLS.root, 'other'), method: 'GET', headers: {} },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(loggerState.warn).toHaveBeenCalled();
    });

    it('handles continueResponse failure gracefully', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*nomatch*' }]);

      send.mockImplementation(async (method: string) => {
        if (method === 'Fetch.continueResponse') {
          throw new Error('Response already handled');
        }
        return {};
      });

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: { url: withPath(TEST_URLS.root, 'other'), method: 'GET', headers: {} },
        responseStatusCode: 200,
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(loggerState.warn).toHaveBeenCalled();
    });
  });

  // ── glob pattern compilation ──────────────────────────────────────────
  describe('glob pattern compilation', () => {
    it('handles ** globstar for any path', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '**/api/**', responseBody: 'matched' }]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: { url: withPath(TEST_URLS.root, 'v1/api/users/123'), method: 'GET', headers: {} },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith('Fetch.fulfillRequest', expect.anything());
    });

    it('handles * for single segment', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*/api/*/users', responseBody: 'matched' }]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: { url: withPath(TEST_URLS.root, 'api/v1/users'), method: 'GET', headers: {} },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith('Fetch.fulfillRequest', expect.anything());
    });

    it('escapes regex special characters in glob pattern', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*api/users?id=1', responseBody: 'matched' }]);

      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-1',
        request: { url: withPath(TEST_URLS.root, 'api/users?id=1'), method: 'GET', headers: {} },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith('Fetch.fulfillRequest', expect.anything());
    });
  });

  // ── applyRules edge cases ─────────────────────────────────────────────
  describe('applyRules edge cases', () => {
    it('uses wildcard pattern for regex rules', async () => {
      const { session, send } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '/api/v[12]/', urlPatternType: 'regex' }]);

      const enableCall = send.mock.calls.find(([method]) => method === 'Fetch.enable');
      expect(enableCall?.[1]?.patterns).toEqual([{ urlPattern: '*', requestStage: 'Response' }]);
    });

    it('uses actual pattern for glob rules', async () => {
      const { session, send } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*api*', urlPatternType: 'glob', stage: 'Request' }]);

      const enableCall = send.mock.calls.find(([method]) => method === 'Fetch.enable');
      expect(enableCall?.[1]?.patterns).toContainEqual(
        expect.objectContaining({ urlPattern: '*api*', requestStage: 'Request' }),
      );
    });
  });

  // ── request/response stage association ───────────────────────────────
  describe('stage association', () => {
    it('does not fulfill a request-stage pause with a Response-stage rule', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      const rules = await interceptor.enable([
        { urlPattern: '*api/users*', stage: 'Response', interceptAction: 'fulfill' },
        { urlPattern: '*api/users*', stage: 'Request', interceptAction: 'continue' },
      ]);
      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-mixed',
        request: {
          url: withPath(TEST_URLS.root, 'api/users?page=1'),
          method: 'GET',
          headers: {},
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith('Fetch.continueRequest', { requestId: 'req-mixed' });
      expect(send).not.toHaveBeenCalledWith('Fetch.fulfillRequest', expect.anything());
      expect(rules[0]!.hitCount).toBe(0);
      expect(rules[1]!.hitCount).toBe(1);
    });

    it('does not apply a Request-stage rule to a Response-stage pause', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        { urlPattern: '*api/users*', stage: 'Request', interceptAction: 'fulfill' },
        { urlPattern: '*api/users*', stage: 'Response', interceptAction: 'continue' },
      ]);
      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-response',
        request: {
          url: withPath(TEST_URLS.root, 'api/users?page=1'),
          method: 'GET',
          headers: {},
        },
        responseStatusCode: 200,
        responseHeaders: [],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith('Fetch.continueResponse', { requestId: 'req-response' });
      expect(send).not.toHaveBeenCalledWith('Fetch.fulfillRequest', expect.anything());
    });

    it('treats responseErrorReason as a Response-stage pause', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*never-matches*' }]);
      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-failed-response',
        request: { url: withPath(TEST_URLS.root, 'api/fail'), method: 'GET', headers: {} },
        responseErrorReason: 'Failed',
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(send).toHaveBeenCalledWith('Fetch.continueResponse', {
        requestId: 'req-failed-response',
      });
      expect(send).not.toHaveBeenCalledWith('Fetch.continueRequest', expect.anything());
    });
  });

  // ── resource-type filtering ──────────────────────────────────────────
  describe('resource type filtering', () => {
    it('only fulfills paused requests whose resourceType matches', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        { urlPattern: '*api/*', resourceType: 'xhr', responseBody: '{"ok":true}' },
      ]);
      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-xhr',
        request: { url: withPath(TEST_URLS.root, 'api/data'), method: 'GET', headers: {} },
        resourceType: 'XHR',
      });
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          'Fetch.fulfillRequest',
          expect.objectContaining({ requestId: 'req-xhr' }),
        ),
      );

      send.mockClear();
      await emit('Fetch.requestPaused', {
        requestId: 'req-doc',
        request: { url: withPath(TEST_URLS.root, 'api/data'), method: 'GET', headers: {} },
        resourceType: 'Document',
      });
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith('Fetch.continueRequest', { requestId: 'req-doc' }),
      );

      expect(send).not.toHaveBeenCalledWith('Fetch.fulfillRequest', expect.anything());
      expect(interceptor.listRules().totalHits).toBe(1);
    });

    it('adds the capitalised CDP resourceType to Fetch.enable patterns', async () => {
      const { session, send } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*api*', resourceType: 'xhr', stage: 'Request' }]);

      const enableCall = send.mock.calls.find(([method]) => method === 'Fetch.enable');
      expect(enableCall?.[1]?.patterns).toContainEqual({
        urlPattern: '*api*',
        requestStage: 'Request',
        resourceType: 'XHR',
      });
    });
  });

  // ── upsert ───────────────────────────────────────────────────────────
  describe('rule upsert', () => {
    it('replaces a rule with the same urlPattern/resourceType/stage in place', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      const first = await interceptor.enable([
        { urlPattern: '*api/*', resourceType: 'fetch', responseBody: 'one' },
      ]);
      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-upsert-1',
        request: { url: withPath(TEST_URLS.root, 'api/item'), method: 'GET', headers: {} },
        resourceType: 'Fetch',
      });
      await vi.waitFor(() => expect(interceptor.listRules().rules[0]?.hitCount).toBe(1));

      const second = await interceptor.enable([
        { urlPattern: '*api/*', resourceType: 'fetch', responseBody: 'two' },
      ]);

      expect(second).toHaveLength(1);
      expect(second[0]?.id).toBe(first[0]?.id);
      expect(second[0]?.hitCount).toBe(1);
      expect(second[0]?.responseBody).toBe('two');
      expect(interceptor.listRules().rules).toHaveLength(1);
    });
  });

  // ── local body files ────────────────────────────────────────────────
  describe('local body files', () => {
    it('re-reads the body file on every matched request', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'jshook-fetch-body-'));
      try {
        const file = join(dir, 'mock.json');
        await writeFile(file, '{"version":1}', 'utf-8');

        const { session, send, emit } = createMockSession();
        const interceptor = new FetchInterceptor(session);
        await interceptor.enable([{ urlPattern: '**/api/mock', bodyPath: file }]);
        send.mockClear();

        await emit('Fetch.requestPaused', {
          requestId: 'req-body-1',
          request: { url: withPath(TEST_URLS.root, 'api/mock'), method: 'GET', headers: {} },
        });
        await vi.waitFor(() =>
          expect(send).toHaveBeenCalledWith(
            'Fetch.fulfillRequest',
            expect.objectContaining({ requestId: 'req-body-1' }),
          ),
        );

        const first = send.mock.calls.find(
          ([method, params]) =>
            method === 'Fetch.fulfillRequest' && params?.requestId === 'req-body-1',
        )?.[1] as
          | { body: string; responseHeaders: Array<{ name: string; value: string }> }
          | undefined;
        expect(Buffer.from(first?.body ?? '', 'base64').toString('utf-8')).toBe('{"version":1}');
        expect(first?.responseHeaders).toContainEqual({
          name: 'Content-Type',
          value: 'application/json',
        });

        await writeFile(file, '{"version":2}', 'utf-8');

        await emit('Fetch.requestPaused', {
          requestId: 'req-body-2',
          request: { url: withPath(TEST_URLS.root, 'api/mock'), method: 'GET', headers: {} },
        });
        await vi.waitFor(() =>
          expect(send).toHaveBeenCalledWith(
            'Fetch.fulfillRequest',
            expect.objectContaining({ requestId: 'req-body-2' }),
          ),
        );

        const second = send.mock.calls.find(
          ([method, params]) =>
            method === 'Fetch.fulfillRequest' && params?.requestId === 'req-body-2',
        )?.[1] as { body: string } | undefined;
        expect(Buffer.from(second?.body ?? '', 'base64').toString('utf-8')).toBe('{"version":2}');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('continues the request when the body file cannot be read', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        {
          urlPattern: '*api/missing*',
          bodyPath: join(tmpdir(), 'jshook-fetch-body-does-not-exist.json'),
        },
      ]);
      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-body-missing',
        request: { url: withPath(TEST_URLS.root, 'api/missing'), method: 'GET', headers: {} },
      });
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith('Fetch.continueRequest', {
          requestId: 'req-body-missing',
        }),
      );

      expect(loggerState.warn).toHaveBeenCalled();
    });
  });

  // ── upstream proxying ───────────────────────────────────────────────
  describe('upstream proxying', () => {
    it('copies upstream status/headers/body and strips credentials', async () => {
      const fetchMock = vi.fn(
        async (_url: string, _init?: RequestInit) =>
          new Response('{"remote":true}', {
            status: 201,
            headers: {
              'content-type': 'application/json',
              'x-upstream': 'yes',
              'set-cookie': 'session=abc',
              'content-length': '15',
            },
          }),
      );
      vi.stubGlobal('fetch', fetchMock);

      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);
      await interceptor.enable([
        {
          urlPattern: '*api/proxy*',
          upstream: UPSTREAM_DATA_URL,
          allowOrigin: APP_ORIGIN,
        },
      ]);
      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-upstream',
        request: {
          url: withPath(TEST_URLS.root, 'api/proxy'),
          method: 'GET',
          headers: {
            Authorization: 'Bearer secret',
            Cookie: 'sid=1',
            Accept: 'application/json',
          },
        },
      });
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          'Fetch.fulfillRequest',
          expect.objectContaining({ requestId: 'req-upstream' }),
        ),
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [target, init] = fetchMock.mock.calls[0]!;
      expect(target).toBe(UPSTREAM_DATA_URL);
      expect(init?.method).toBe('GET');
      expect(init?.headers).toEqual({ Accept: 'application/json' });

      const payload = send.mock.calls.find(
        ([method, params]) =>
          method === 'Fetch.fulfillRequest' && params?.requestId === 'req-upstream',
      )?.[1] as
        | {
            responseCode: number;
            responseHeaders: Array<{ name: string; value: string }>;
            body: string;
          }
        | undefined;

      expect(payload?.responseCode).toBe(201);
      expect(payload?.responseHeaders).toContainEqual({
        name: 'content-type',
        value: 'application/json',
      });
      expect(payload?.responseHeaders).toContainEqual({ name: 'x-upstream', value: 'yes' });
      expect(payload?.responseHeaders).toContainEqual({
        name: 'Access-Control-Allow-Origin',
        value: APP_ORIGIN,
      });
      expect(payload?.responseHeaders.some((header) => header.name === 'set-cookie')).toBe(false);
      expect(Buffer.from(payload?.body ?? '', 'base64').toString('utf-8')).toBe('{"remote":true}');
    });

    it('uses HEAD when the paused request is a HEAD request', async () => {
      const fetchMock = vi.fn(
        async (_url: string, _init?: RequestInit) =>
          new Response(null, {
            status: 204,
            headers: { 'content-type': 'text/plain' },
          }),
      );
      vi.stubGlobal('fetch', fetchMock);

      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);
      await interceptor.enable([{ urlPattern: '*api/head*', upstream: UPSTREAM_HEAD_URL }]);
      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-head',
        request: { url: withPath(TEST_URLS.root, 'api/head'), method: 'HEAD', headers: {} },
      });
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          'Fetch.fulfillRequest',
          expect.objectContaining({ requestId: 'req-head' }),
        ),
      );

      expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('HEAD');
      const payload = send.mock.calls.find(
        ([method, params]) => method === 'Fetch.fulfillRequest' && params?.requestId === 'req-head',
      )?.[1] as { responseCode: number; body: string } | undefined;
      expect(payload?.responseCode).toBe(204);
      expect(payload?.body).toBe('');
    });

    it('continues the request when the upstream fetch fails', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new Error('upstream down');
        }),
      );

      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);
      await interceptor.enable([{ urlPattern: '*api/down*', upstream: UPSTREAM_DOWN_URL }]);
      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-upstream-fail',
        request: { url: withPath(TEST_URLS.root, 'api/down'), method: 'GET', headers: {} },
      });
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith('Fetch.continueRequest', {
          requestId: 'req-upstream-fail',
        }),
      );

      expect(loggerState.warn).toHaveBeenCalled();
    });
  });

  // ── fulfill resolution ──────────────────────────────────────────────
  describe('fulfill resolution', () => {
    it('passes through a fulfill rule that has no body source', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([{ urlPattern: '*api/empty*' }]);
      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-empty',
        request: { url: withPath(TEST_URLS.root, 'api/empty'), method: 'GET', headers: {} },
      });
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith('Fetch.continueRequest', { requestId: 'req-empty' }),
      );

      expect(send).not.toHaveBeenCalledWith('Fetch.fulfillRequest', expect.anything());
      expect(interceptor.listRules().totalHits).toBe(1);
    });

    it('applies allowOrigin to fulfilled responses', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        {
          urlPattern: '*api/cors*',
          responseBody: '{"ok":true}',
          allowOrigin: APP_ORIGIN,
        },
      ]);
      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-cors',
        request: { url: withPath(TEST_URLS.root, 'api/cors'), method: 'GET', headers: {} },
      });
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          'Fetch.fulfillRequest',
          expect.objectContaining({ requestId: 'req-cors' }),
        ),
      );

      const payload = send.mock.calls.find(
        ([method, params]) => method === 'Fetch.fulfillRequest' && params?.requestId === 'req-cors',
      )?.[1] as { responseHeaders: Array<{ name: string; value: string }> } | undefined;
      expect(payload?.responseHeaders).toContainEqual({
        name: 'Access-Control-Allow-Origin',
        value: APP_ORIGIN,
      });
    });

    it('lets allowOrigin override a configured CORS header', async () => {
      const { session, send, emit } = createMockSession();
      const interceptor = new FetchInterceptor(session);

      await interceptor.enable([
        {
          urlPattern: '*api/cors-override*',
          responseBody: 'ok',
          responseHeaders: { 'Access-Control-Allow-Origin': OLD_ORIGIN },
          allowOrigin: NEW_ORIGIN,
        },
      ]);
      send.mockClear();

      await emit('Fetch.requestPaused', {
        requestId: 'req-cors-override',
        request: {
          url: withPath(TEST_URLS.root, 'api/cors-override'),
          method: 'GET',
          headers: {},
        },
      });
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          'Fetch.fulfillRequest',
          expect.objectContaining({ requestId: 'req-cors-override' }),
        ),
      );

      const payload = send.mock.calls.find(
        ([method, params]) =>
          method === 'Fetch.fulfillRequest' && params?.requestId === 'req-cors-override',
      )?.[1] as { responseHeaders: Array<{ name: string; value: string }> } | undefined;
      const corsHeaders = payload?.responseHeaders.filter(
        (header) => header.name.toLowerCase() === 'access-control-allow-origin',
      );
      expect(corsHeaders).toEqual([{ name: 'Access-Control-Allow-Origin', value: NEW_ORIGIN }]);
    });
  });
});
