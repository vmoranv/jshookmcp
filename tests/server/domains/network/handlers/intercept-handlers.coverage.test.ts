import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_FETCH_BODY_BYTES } from '@modules/monitor/FetchInterceptor';
import { InterceptHandlers } from '@server/domains/network/handlers/intercept-handlers';
import { buildTestUrl } from '@tests/shared/test-urls';

const UPSTREAM_URL = buildTestUrl('upstream', { path: 'data' });
const APP_ORIGIN = buildTestUrl('app', { suffix: 'example' });

function parseBody(r: unknown) {
  return JSON.parse((r as { content: [{ text: string }] }).content[0]!.text);
}

function createDeps() {
  const createdRules = [
    {
      id: 'rule-1',
      urlPattern: '*api*',
      interceptAction: 'fulfill',
      stage: 'Response',
      responseCode: 200,
    },
  ];
  return {
    consoleMonitor: {
      enableFetchIntercept: vi.fn().mockResolvedValue(createdRules),
      getFetchInterceptStatus: vi.fn().mockReturnValue({ rules: createdRules }),
      disableFetchIntercept: vi.fn().mockResolvedValue({ removedRules: 1 }),
      removeFetchInterceptRule: vi.fn().mockResolvedValue(true),
    },
    eventBus: { emit: vi.fn() } as never,
  };
}

describe('InterceptHandlers', () => {
  let handlers: InterceptHandlers;
  let deps: ReturnType<typeof createDeps>;

  beforeEach(() => {
    vi.clearAllMocks();
    deps = createDeps();
    handlers = new InterceptHandlers(deps as never);
  });

  describe('handleNetworkInterceptResponse', () => {
    it('adds single rule via urlPattern', async () => {
      const r = await handlers.handleNetworkInterceptResponse({
        urlPattern: '*api/status*',
        responseCode: 200,
        responseBody: '{"ok":true}',
      });
      const body = parseBody(r);
      expect(body.createdRules).toHaveLength(1);
      expect(body.message).toContain('1');
    });

    it('adds batch rules via rules array', async () => {
      deps.consoleMonitor.enableFetchIntercept.mockResolvedValue([
        { id: 'r1', urlPattern: '*a*', stage: 'Response', responseCode: 200 },
        { id: 'r2', urlPattern: '*b*', stage: 'Response', responseCode: 200 },
      ]);
      const r = await handlers.handleNetworkInterceptResponse({
        rules: [
          { urlPattern: '*a*', responseBody: 'a' },
          { urlPattern: '*b*', responseBody: 'b' },
        ],
      });
      expect(parseBody(r).createdRules).toHaveLength(2);
    });

    it('fails with no rules', async () => {
      const r = await handlers.handleNetworkInterceptResponse({});
      expect(parseBody(r).success).toBe(false);
      expect(parseBody(r).usage).toBeDefined();
    });

    it('skips invalid rules in array', async () => {
      deps.consoleMonitor.enableFetchIntercept.mockResolvedValue([]);
      const r = await handlers.handleNetworkInterceptResponse({
        rules: [{ notUrlPattern: true }],
      });
      expect(parseBody(r).success).toBe(false);
    });

    it('handles enableFetchIntercept error', async () => {
      deps.consoleMonitor.enableFetchIntercept.mockRejectedValue(new Error('no page'));
      const r = await handlers.handleNetworkInterceptResponse({ urlPattern: '*' });
      expect(parseBody(r).success).toBe(false);
    });

    it('normalizes rule fields', async () => {
      deps.consoleMonitor.enableFetchIntercept.mockImplementation(async (rules) => rules);
      deps.consoleMonitor.getFetchInterceptStatus.mockReturnValue({ rules: [] });
      await handlers.handleNetworkInterceptResponse({
        urlPattern: '/test',
        urlPatternType: 'regex',
        stage: 'Request',
        responseCode: 404,
        responseHeaders: { 'X-Custom': 'val' },
        responseBody: { json: true },
      });
      const call = deps.consoleMonitor.enableFetchIntercept.mock.calls[0]![0] as unknown[];
      const rule = call[0] as Record<string, unknown>;
      expect(rule.urlPatternType).toBe('regex');
      expect(rule.stage).toBe('Request');
      expect(rule.interceptAction).toBe('fulfill');
      expect(rule.responseCode).toBe(404);
      expect(rule.responseHeaders).toEqual({ 'X-Custom': 'val' });
      expect(rule.responseBody).toBe('{"json":true}');
    });

    it('defaults urlPatternType to glob', async () => {
      deps.consoleMonitor.enableFetchIntercept.mockImplementation(async (r) => r);
      deps.consoleMonitor.getFetchInterceptStatus.mockReturnValue({ rules: [] });
      await handlers.handleNetworkInterceptResponse({ urlPattern: '*' });
      const call = deps.consoleMonitor.enableFetchIntercept.mock.calls[0]![0] as unknown[];
      expect((call[0] as Record<string, unknown>).urlPatternType).toBe('glob');
    });

    it('passes continue and abort actions through normalization', async () => {
      deps.consoleMonitor.enableFetchIntercept.mockImplementation(async (rules) => rules);
      deps.consoleMonitor.getFetchInterceptStatus.mockReturnValue({ rules: [] });

      await handlers.handleNetworkInterceptResponse({
        rules: [
          { urlPattern: '*a*', interceptAction: 'continue' },
          { urlPattern: '*b*', interceptAction: 'abort' },
        ],
      });

      const call = deps.consoleMonitor.enableFetchIntercept.mock.calls[0]![0] as Array<
        Record<string, unknown>
      >;
      expect(call[0]?.interceptAction).toBe('continue');
      expect(call[1]?.interceptAction).toBe('abort');
    });
  });

  describe('handleNetworkInterceptList', () => {
    it('returns active rules', async () => {
      const r = await handlers.handleNetworkInterceptList({});
      expect(parseBody(r).rules).toHaveLength(1);
    });

    it('shows hint when no rules', async () => {
      deps.consoleMonitor.getFetchInterceptStatus.mockReturnValue({ rules: [] });
      const r = await handlers.handleNetworkInterceptList({});
      expect(parseBody(r).hint).toContain('No active');
    });
  });

  describe('handleNetworkInterceptDisable', () => {
    it('fails with no ruleId and all=false', async () => {
      const r = await handlers.handleNetworkInterceptDisable({});
      expect(parseBody(r).success).toBe(false);
    });

    it('disables all rules', async () => {
      const r = await handlers.handleNetworkInterceptDisable({ all: true });
      expect(deps.consoleMonitor.disableFetchIntercept).toHaveBeenCalled();
      expect(parseBody(r).removedRules).toBe(1);
    });

    it('removes specific rule', async () => {
      const r = await handlers.handleNetworkInterceptDisable({ ruleId: 'rule-1' });
      expect(deps.consoleMonitor.removeFetchInterceptRule).toHaveBeenCalledWith('rule-1');
      expect(parseBody(r).success).toBe(true);
    });

    it('reports when rule not found', async () => {
      deps.consoleMonitor.removeFetchInterceptRule.mockResolvedValue(false);
      const r = await handlers.handleNetworkInterceptDisable({ ruleId: 'missing' });
      expect(parseBody(r).success).toBe(false);
    });

    it('handles error', async () => {
      deps.consoleMonitor.disableFetchIntercept.mockRejectedValue(new Error('fail'));
      const r = await handlers.handleNetworkInterceptDisable({ all: true });
      expect(parseBody(r).success).toBe(false);
    });

    it('removes rules matching a urlPattern + resourceType filter', async () => {
      let current = [
        { id: 'r-xhr', urlPattern: '*api*', resourceType: 'xhr' },
        { id: 'r-fetch', urlPattern: '*api*', resourceType: 'fetch' },
        { id: 'r-other', urlPattern: '*other*', resourceType: 'xhr' },
      ];
      deps.consoleMonitor.getFetchInterceptStatus.mockImplementation(() => ({ rules: current }));
      deps.consoleMonitor.removeFetchInterceptRule.mockImplementation(async (id: string) => {
        const before = current.length;
        current = current.filter((rule) => rule.id !== id);
        return current.length < before;
      });

      const body = parseBody(
        await handlers.handleNetworkInterceptDisable({
          urlPattern: '*api*',
          resourceType: 'xhr',
        }),
      );

      expect(deps.consoleMonitor.removeFetchInterceptRule).toHaveBeenCalledTimes(1);
      expect(deps.consoleMonitor.removeFetchInterceptRule).toHaveBeenCalledWith('r-xhr');
      expect(body.removedRules).toBe(1);
      expect(body.remainingRules).toBe(2);
      expect(body.removed).toEqual([{ id: 'r-xhr', urlPattern: '*api*', resourceType: 'xhr' }]);
    });

    it('reports no matches for a filter that matches nothing', async () => {
      deps.consoleMonitor.getFetchInterceptStatus.mockReturnValue({
        rules: [{ id: 'r-xhr', urlPattern: '*api*', resourceType: 'xhr' }],
      });

      const body = parseBody(
        await handlers.handleNetworkInterceptDisable({ resourceType: 'image' }),
      );

      expect(deps.consoleMonitor.removeFetchInterceptRule).not.toHaveBeenCalled();
      expect(body.success).toBe(false);
      expect(body.removedRules).toBe(0);
    });

    it('rejects an invalid resourceType filter', async () => {
      const body = parseBody(
        await handlers.handleNetworkInterceptDisable({ resourceType: 'document' }),
      );
      expect(body.success).toBe(false);
      expect(body.code).toBe('VALIDATION');
    });
  });

  describe('network_intercept mock parity', () => {
    it('rejects body combined with upstream', async () => {
      const body = parseBody(
        await handlers.handleNetworkInterceptResponse({
          urlPattern: '*api*',
          body: 'mock.json',
          upstream: UPSTREAM_URL,
        }),
      );
      expect(body.success).toBe(false);
      expect(body.code).toBe('VALIDATION');
      expect(body.error).toContain('mutually exclusive');
      expect(deps.consoleMonitor.enableFetchIntercept).not.toHaveBeenCalled();
    });

    it('rejects body combined with responseBody', async () => {
      const body = parseBody(
        await handlers.handleNetworkInterceptResponse({
          urlPattern: '*api*',
          body: 'mock.json',
          responseBody: 'inline',
        }),
      );
      expect(body.success).toBe(false);
      expect(body.code).toBe('VALIDATION');
      expect(body.error).toContain('cannot be combined');
      expect(deps.consoleMonitor.enableFetchIntercept).not.toHaveBeenCalled();
    });

    it('rejects allowOrigin without a body source', async () => {
      const body = parseBody(
        await handlers.handleNetworkInterceptResponse({
          urlPattern: '*api*',
          allowOrigin: APP_ORIGIN,
        }),
      );
      expect(body.success).toBe(false);
      expect(body.code).toBe('VALIDATION');
      expect(body.error).toContain('allowOrigin requires');
    });

    it('rejects non-http(s) upstream URLs', async () => {
      const body = parseBody(
        await handlers.handleNetworkInterceptResponse({
          urlPattern: '*api*',
          upstream: 'ftp://upstream.internal/data',
        }),
      );
      expect(body.success).toBe(false);
      expect(body.code).toBe('VALIDATION');
      expect(body.error).toContain('http or https');
    });

    it('rejects malformed upstream URLs', async () => {
      const body = parseBody(
        await handlers.handleNetworkInterceptResponse({
          urlPattern: '*api*',
          upstream: 'not a url',
        }),
      );
      expect(body.success).toBe(false);
      expect(body.code).toBe('VALIDATION');
      expect(body.error).toContain('absolute http(s) URL');
    });

    it('rejects unknown resourceType values', async () => {
      const body = parseBody(
        await handlers.handleNetworkInterceptResponse({
          urlPattern: '*api*',
          resourceType: 'document',
        }),
      );
      expect(body.success).toBe(false);
      expect(body.code).toBe('VALIDATION');
      expect(body.error).toContain('Invalid resourceType');
    });

    it('rejects body files larger than 5 MiB', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'jshook-intercept-'));
      try {
        const file = join(dir, 'oversized.bin');
        await writeFile(file, '');
        await truncate(file, MAX_FETCH_BODY_BYTES + 1);

        const body = parseBody(
          await handlers.handleNetworkInterceptResponse({ urlPattern: '*api*', body: file }),
        );
        expect(body.success).toBe(false);
        expect(body.code).toBe('VALIDATION');
        expect(body.error).toContain('maximum');
        expect(deps.consoleMonitor.enableFetchIntercept).not.toHaveBeenCalled();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('rejects body files that do not exist', async () => {
      const body = parseBody(
        await handlers.handleNetworkInterceptResponse({
          urlPattern: '*api*',
          body: join(tmpdir(), 'jshook-intercept-missing.json'),
        }),
      );
      expect(body.success).toBe(false);
      expect(body.code).toBe('VALIDATION');
      expect(body.error).toContain('not found');
    });

    it('maps body/resourceType/allowOrigin onto the interceptor input', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'jshook-intercept-'));
      try {
        const file = join(dir, 'mock.json');
        await writeFile(file, '{"ok":true}', 'utf-8');
        deps.consoleMonitor.enableFetchIntercept.mockResolvedValue([
          {
            id: 'r-body',
            urlPattern: '*api*',
            resourceType: 'fetch',
            bodyPath: file,
            interceptAction: 'fulfill',
            stage: 'Response',
            responseCode: 200,
          },
        ]);
        deps.consoleMonitor.getFetchInterceptStatus.mockReturnValue({ rules: [] });

        const body = parseBody(
          await handlers.handleNetworkInterceptResponse({
            urlPattern: '*api*',
            resourceType: 'FETCH',
            body: file,
            allowOrigin: APP_ORIGIN,
          }),
        );

        const call = deps.consoleMonitor.enableFetchIntercept.mock.calls[0]![0] as Array<
          Record<string, unknown>
        >;
        expect(call[0]).toMatchObject({
          bodyPath: file,
          resourceType: 'fetch',
          allowOrigin: APP_ORIGIN,
        });
        expect(call[0]?.responseBody).toBeUndefined();
        expect(body.createdRules[0]).toMatchObject({ id: 'r-body', hasBody: true });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('flags replaced rules as updated with the preserved rule id', async () => {
      deps.consoleMonitor.getFetchInterceptStatus.mockReturnValue({
        rules: [{ id: 'rule-1', urlPattern: '*api*', resourceType: 'xhr', stage: 'Response' }],
      });
      deps.consoleMonitor.enableFetchIntercept.mockResolvedValue([
        {
          id: 'rule-1',
          urlPattern: '*api*',
          resourceType: 'xhr',
          interceptAction: 'fulfill',
          stage: 'Response',
          responseCode: 200,
          hitCount: 2,
        },
      ]);

      const body = parseBody(
        await handlers.handleNetworkInterceptResponse({
          urlPattern: '*api*',
          resourceType: 'xhr',
          responseBody: '{"ok":true}',
        }),
      );

      expect(body.createdRules[0]).toMatchObject({
        id: 'rule-1',
        updated: true,
        replacedRuleId: 'rule-1',
      });
      expect(body.message).toContain('updated');
    });

    it('exposes mock source metadata in list output without the body path', async () => {
      deps.consoleMonitor.getFetchInterceptStatus.mockReturnValue({
        enabled: true,
        totalHits: 4,
        rules: [
          {
            id: 'rule-body',
            urlPattern: '*api*',
            resourceType: 'xhr',
            bodyPath: '/tmp/secret-body.json',
            allowOrigin: APP_ORIGIN,
            hitCount: 3,
          },
          {
            id: 'rule-upstream',
            urlPattern: '*proxy*',
            upstream: UPSTREAM_URL,
            hitCount: 1,
          },
        ],
      });

      const body = parseBody(await handlers.handleNetworkInterceptList({}));

      expect(body.rules[0]).toMatchObject({
        resourceType: 'xhr',
        hasBody: true,
        allowOrigin: APP_ORIGIN,
      });
      expect(body.rules[0]).not.toHaveProperty('bodyPath');
      expect(body.rules[1]).toMatchObject({
        upstream: UPSTREAM_URL,
        hasBody: false,
      });
      expect(JSON.stringify(body)).not.toContain('secret-body.json');
      expect(body.totalHits).toBe(4);
    });
  });
});
