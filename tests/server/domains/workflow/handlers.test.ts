import { parseJson } from '@tests/server/domains/shared/mock-factories';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_URLS, TEST_HTTP_URLS, withPath } from '@tests/shared/test-urls';

const {
  mockIsSsrfTarget,
  mockIsPrivateHost,
  mockIsLoopbackHost,
  mockIsLoopbackHttpUrl,
  mockIsLocalSsrfBypassEnabled,
  mockLookup,
  mockPinnedRequest,
} = vi.hoisted(() => ({
  mockIsSsrfTarget: vi.fn(async () => false),
  mockIsPrivateHost: vi.fn((_host: string) => false),
  mockIsLoopbackHost: vi.fn(() => false),
  mockIsLoopbackHttpUrl: vi.fn(() => false),
  mockIsLocalSsrfBypassEnabled: vi.fn(() => false),
  mockLookup: vi.fn(),
  mockPinnedRequest: vi.fn(),
}));

vi.mock('@utils/network/ssrf-policy', () => ({
  isSsrfTarget: mockIsSsrfTarget,
  isPrivateHost: mockIsPrivateHost,
  isLoopbackHost: mockIsLoopbackHost,
  isLoopbackHttpUrl: mockIsLoopbackHttpUrl,
  isLocalSsrfBypassEnabled: mockIsLocalSsrfBypassEnabled,
}));

vi.mock('@utils/network/pinned-request', () => ({ requestPinnedText: mockPinnedRequest }));

vi.mock('node:dns/promises', () => ({
  lookup: mockLookup,
}));

vi.mock('@src/server/extensions/ExtensionManager', () => ({
  ensureWorkflowsLoaded: vi.fn(async () => {}),
}));

import { WorkflowHandlers } from '@server/domains/workflow/handlers';
import { AccountHandlers } from '@server/domains/workflow/handlers/account-handlers';
import { createWorkflowSharedState } from '@server/domains/workflow/handlers/shared';
import {
  defineWorkflow,
  toolStep,
  type WorkflowContract,
} from '@server/workflows/WorkflowContract';

interface PageScriptResponse {
  success: boolean;
  error?: string;
  name?: string;
  action?: string;
  description?: string;
  available?: string[];
  script?: string;
  value?: any;
}

interface ApiProbeResponse {
  success: boolean;
  error?: string;
  probed?: number;
  results?: Record<string, unknown>;
}

interface ListWorkflowsResponse {
  success: boolean;
  count: number;
  workflows: Array<{ id: string }>;
}

interface RunWorkflowResponse {
  success: boolean;
  workflowId: string;
  stepResults: Record<string, unknown>;
}

interface BundleSearchResponse {
  success: boolean;
  error?: string;
}

function buildReservedDocIpv4(): string {
  return [203, 0, 113, 10].map(String).join('.');
}

describe('WorkflowHandlers', () => {
  const deps = {
    browserHandlers: {
      getActiveSessionAuth: vi.fn(),
      handlePageEvaluate: vi.fn(),
      handlePageNavigate: vi.fn(),
      handlePageClick: vi.fn(),
      handlePageType: vi.fn(),
      handleNetworkGetRequests: vi.fn(),
    },
    advancedHandlers: {
      handleNetworkEnable: vi.fn(),
      handleConsoleInjectFetchInterceptor: vi.fn(),
      handleConsoleInjectXhrInterceptor: vi.fn(),
      handleNetworkGetStats: vi.fn(),
      handleNetworkGetRequests: vi.fn(),
      handleNetworkExtractAuth: vi.fn(),
      handleNetworkExportHar: vi.fn(),
    },
    serverContext: {
      extensionWorkflowsById: new Map(),
      extensionWorkflowRuntimeById: new Map(),
      executeToolWithTracking: vi.fn(),
      baseTier: 'workflow',
      config: {},
    },
  };

  let handlers: WorkflowHandlers;

  beforeEach(() => {
    vi.clearAllMocks();
    deps.browserHandlers.getActiveSessionAuth.mockResolvedValue({
      origin: new URL(TEST_URLS.root).origin,
      token: null,
      cookies: vi.fn(async () => []),
    });
    mockPinnedRequest.mockReset().mockResolvedValue({
      status: 200,
      statusText: 'OK',
      headers: {},
      text: 'const token = 1;',
      truncated: false,
    });
    mockIsSsrfTarget.mockResolvedValue(false);
    mockIsPrivateHost.mockReturnValue(false);
    mockIsLoopbackHost.mockReturnValue(false);
    mockIsLoopbackHttpUrl.mockReturnValue(false);
    mockIsLocalSsrfBypassEnabled.mockReturnValue(false);
    mockLookup.mockResolvedValue([{ address: buildReservedDocIpv4(), family: 4 }]);
    (deps.advancedHandlers.handleNetworkGetStats as any).mockResolvedValue({
      content: [
        { type: 'text', text: JSON.stringify({ success: true, stats: { totalRequests: 3 } }) },
      ],
    });
    (deps.advancedHandlers.handleNetworkGetRequests as any).mockResolvedValue({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            requests: [{ url: withPath(TEST_URLS.root, 'api') }],
          }),
        },
      ],
    });
    (deps.advancedHandlers.handleNetworkExtractAuth as any).mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({ success: true, findings: [] }) }],
    });
    handlers = new WorkflowHandlers(
      deps as unknown as ConstructorParameters<typeof WorkflowHandlers>[0],
    );
  });

  it('validates page_script_register required fields', async () => {
    const body = parseJson<PageScriptResponse>(
      await handlers.handlePageScriptRegister({ name: '', code: '' }),
    );
    expect(body.success).toBe(false);
    expect(body.error).toContain('name and code are required');
  });

  it('registers a custom page script', async () => {
    const body = parseJson<PageScriptResponse>(
      await handlers.handlePageScriptRegister({
        name: 'my_script',
        code: '(() => 123)()',
        description: 'demo',
      }),
    );
    expect(body.success).toBe(true);
    expect(body.name).toBe('my_script');
    expect(body.action).toBe('registered');
  });

  it('returns available scripts when script is missing', async () => {
    const body = parseJson<PageScriptResponse>(
      await handlers.handlePageScriptRun({ name: 'nope' }),
    );
    expect(body.success).toBe(false);
    expect(body.error).toContain('not found');
    expect(Array.isArray(body.available)).toBe(true);
  });

  it('runs registered script through browser handlePageEvaluate', async () => {
    (deps.browserHandlers.handlePageEvaluate as any).mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({ success: true, value: 123 }) }],
    });

    await handlers.handlePageScriptRegister({
      name: 'script_ok',
      code: '(function(){ return { ok: true }; })()',
    });

    const response = await handlers.handlePageScriptRun({
      name: 'script_ok',
      params: { a: 1 },
    });
    expect(deps.browserHandlers.handlePageEvaluate).toHaveBeenCalledOnce();
    const payload = (deps.browserHandlers.handlePageEvaluate as any).mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(String(payload.code)).toContain('__params__');
    expect(response.content[0]!.type).toBe('text');
  });

  it('returns execution error when page script run throws', async () => {
    (deps.browserHandlers.handlePageEvaluate as any).mockRejectedValue(new Error('eval failed'));
    await handlers.handlePageScriptRegister({
      name: 'script_fail',
      code: '(() => 1)()',
    });

    const body = parseJson<PageScriptResponse>(
      await handlers.handlePageScriptRun({ name: 'script_fail' }),
    );
    expect(body.success).toBe(false);
    expect(body.error).toContain('eval failed');
    expect(body.script).toBe('script_fail');
  });

  it('validates api_probe_batch baseUrl', async () => {
    const body = parseJson<ApiProbeResponse>(await handlers.handleApiProbeBatch({}));
    expect(body.success).toBe(false);
    expect(body.error).toContain('baseUrl is required');
  });

  it('probes APIs through the pinned transport and injects the same-origin browser token', async () => {
    deps.browserHandlers.getActiveSessionAuth.mockResolvedValue({
      origin: new URL(TEST_URLS.root).origin,
      token: 'browser-token',
      cookies: vi.fn(async () => [{ name: 'session', value: 'browser-cookie' }]),
    });
    mockPinnedRequest.mockResolvedValue({
      status: 200,
      headers: { 'content-type': 'application/json' },
      text: '{"ok":true}',
      truncated: false,
    });
    const body = parseJson<ApiProbeResponse>(
      await handlers.handleApiProbeBatch({
        baseUrl: TEST_URLS.root,
        paths: ['/a', '/b'],
        method: 'GET',
        concurrency: 2,
      }),
    );
    expect(body.success).toBe(true);
    expect(body.probed).toBe(2);
    expect(deps.browserHandlers.getActiveSessionAuth).toHaveBeenCalledWith(true);
    expect(deps.browserHandlers.handlePageEvaluate).not.toHaveBeenCalled();
    expect(mockPinnedRequest).toHaveBeenCalledTimes(2);
    expect(mockPinnedRequest.mock.calls[0]![0].hostname).toBe(new URL(TEST_URLS.root).hostname);
    expect(mockPinnedRequest.mock.calls[0]![1]).toMatchObject({
      address: buildReservedDocIpv4(),
      method: 'GET',
      headers: { Authorization: 'Bearer browser-token', Cookie: 'session=browser-cookie' },
      truncate: true,
    });
  });

  it.each([new URL(TEST_URLS.cdn).origin, 'null', '', undefined])(
    'does not send automatic browser credentials for page origin %s',
    async (origin) => {
      const cookies = vi.fn(async () => [{ name: 'session', value: 'browser-cookie' }]);
      deps.browserHandlers.getActiveSessionAuth.mockResolvedValue({
        origin,
        token: 'browser-token',
        cookies,
      });
      const body = parseJson<ApiProbeResponse>(
        await handlers.handleApiProbeBatch({
          baseUrl: TEST_URLS.root,
          paths: ['/a'],
        }),
      );
      expect(body.success).toBe(true);
      const headers = mockPinnedRequest.mock.calls[0]![1].headers;
      expect(headers).not.toHaveProperty('Authorization');
      expect(headers).not.toHaveProperty('Cookie');
      expect(cookies).not.toHaveBeenCalled();
    },
  );

  it.each([new URL(TEST_URLS.root).origin, new URL(TEST_URLS.cdn).origin])(
    'preserves explicit authorization for page origin %s',
    async (origin) => {
      deps.browserHandlers.getActiveSessionAuth.mockResolvedValue({
        origin,
        token: 'browser-token',
        cookies: vi.fn(async () => []),
      });
      const body = parseJson<ApiProbeResponse>(
        await handlers.handleApiProbeBatch({
          baseUrl: TEST_URLS.root,
          paths: ['/a'],
          headers: { authorization: 'Bearer explicit-token' },
        }),
      );
      expect(body.success).toBe(true);
      expect(deps.browserHandlers.getActiveSessionAuth).toHaveBeenCalledWith(false);
      expect(mockPinnedRequest.mock.calls[0]![1].headers).toMatchObject({
        authorization: 'Bearer explicit-token',
      });
      expect(mockPinnedRequest.mock.calls[0]![1].headers).not.toHaveProperty('Authorization');
    },
  );

  it('leaves automatic token reading disabled while retaining same-origin cookies', async () => {
    const cookies = vi.fn(async () => [{ name: 'session', value: 'browser-cookie' }]);
    deps.browserHandlers.getActiveSessionAuth.mockResolvedValue({
      origin: new URL(TEST_URLS.root).origin,
      token: 'browser-token',
      cookies,
    });
    await handlers.handleApiProbeBatch({
      baseUrl: TEST_URLS.root,
      paths: ['/a'],
      autoInjectAuth: false,
    });
    expect(deps.browserHandlers.getActiveSessionAuth).toHaveBeenCalledWith(false);
    expect(mockPinnedRequest.mock.calls[0]![1].headers).not.toHaveProperty('Authorization');
    expect(mockPinnedRequest.mock.calls[0]![1].headers.Cookie).toBe('session=browser-cookie');
    expect(cookies).toHaveBeenCalledWith(new URL('/a', TEST_URLS.root).toString());
  });

  it('times out API base DNS authorization before opening the transport', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    mockLookup.mockReturnValue(new Promise(() => {}));
    const pending = handlers.handleApiProbeBatch({ baseUrl: TEST_URLS.root, paths: ['/a'] });
    controller.abort(new Error('DNS authorization timed out'));
    const body = parseJson<ApiProbeResponse>(await pending);
    expect(body.success).toBe(false);
    expect(body.error).toContain('DNS authorization timed out');
    expect(mockPinnedRequest).not.toHaveBeenCalled();
  });

  it('times out browser authentication setup before opening the transport', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    deps.browserHandlers.getActiveSessionAuth.mockImplementation(() => {
      controller.abort(new Error('Browser authentication timed out'));
      return new Promise(() => {});
    });
    const body = parseJson<ApiProbeResponse>(
      await handlers.handleApiProbeBatch({
        baseUrl: TEST_URLS.root,
        paths: ['/a'],
      }),
    );
    expect(body.success).toBe(false);
    expect(body.error).toContain('Browser authentication timed out');
    expect(mockPinnedRequest).not.toHaveBeenCalled();
  });

  it('times out endpoint DNS authorization before opening the transport', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    mockLookup
      .mockResolvedValueOnce([{ address: buildReservedDocIpv4(), family: 4 }])
      .mockImplementationOnce(() => {
        controller.abort(new Error('Endpoint DNS timed out'));
        return new Promise(() => {});
      });
    const body = parseJson<{ success: boolean; results: Record<string, { error: string }> }>(
      await handlers.handleApiProbeBatch({ baseUrl: TEST_URLS.root, paths: ['/a'] }),
    );
    expect(body.success).toBe(true);
    expect(body.results['/a']!.error).toContain('Endpoint DNS timed out');
    expect(mockPinnedRequest).not.toHaveBeenCalled();
  });

  it('times out endpoint cookie reads before opening the transport', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    deps.browserHandlers.getActiveSessionAuth.mockResolvedValue({
      origin: new URL(TEST_URLS.root).origin,
      token: null,
      cookies: vi.fn(() => {
        controller.abort(new Error('Cookie read timed out'));
        return new Promise(() => {});
      }),
    });
    const body = parseJson<{ success: boolean; results: Record<string, { error: string }> }>(
      await handlers.handleApiProbeBatch({ baseUrl: TEST_URLS.root, paths: ['/a'] }),
    );
    expect(body.success).toBe(true);
    expect(body.results['/a']!.error).toContain('Cookie read timed out');
    expect(mockPinnedRequest).not.toHaveBeenCalled();
  });

  it('caps API body reading and skips HTML or unrequested bodies', async () => {
    mockPinnedRequest.mockImplementation(async (_url, options) => {
      expect(options.maxBytes).toBe(12);
      expect(options.readBody(200, { 'content-type': 'text/html' })).toBe(false);
      expect(options.readBody(404, { 'content-type': 'application/json' })).toBe(false);
      expect(options.readBody(200, { 'content-type': 'application/json' })).toBe(true);
      return { status: 200, headers: {}, text: 'abcdef', truncated: true };
    });
    const body = parseJson<{ success: boolean; results: Record<string, { snippet: string }> }>(
      await handlers.handleApiProbeBatch({
        baseUrl: TEST_URLS.root,
        paths: ['/a'],
        maxBodySnippetLength: 2,
        autoInjectAuth: false,
      }),
    );
    expect(body.success).toBe(true);
    expect(body.results['/a']!.snippet).toBe('ab...[truncated]');
  });

  it('rejects API redirects and hostname overrides', async () => {
    mockPinnedRequest.mockResolvedValue({
      status: 302,
      headers: { location: 'http://127.0.0.1' },
      text: '',
    });
    const body = parseJson<{ results: Record<string, { status: number; error: string }> }>(
      await handlers.handleApiProbeBatch({
        baseUrl: TEST_URLS.root,
        paths: ['/a'],
        autoInjectAuth: false,
      }),
    );
    expect(body.results['/a']!.status).toBe(-1);
    expect(body.results['/a']!.error).toContain('Redirects are disabled');
    const blocked = parseJson<ApiProbeResponse>(
      await handlers.handleApiProbeBatch({
        baseUrl: TEST_URLS.root,
        paths: ['/a'],
        headers: { Host: 'other.example' },
        autoInjectAuth: false,
      }),
    );
    expect(blocked.success).toBe(false);
    expect(mockPinnedRequest).toHaveBeenCalledOnce();
  });

  it('lists loaded extension workflows', async () => {
    deps.serverContext.extensionWorkflowsById.set('workflow.demo.v1', {
      id: 'workflow.demo.v1',
      displayName: 'Demo Workflow',
      source: 'fixtures/demo.workflow.ts',
      description: 'demo description',
      tags: ['demo'],
      timeoutMs: 5000,
      defaultMaxConcurrency: 2,
    });

    const body = parseJson<ListWorkflowsResponse>(await handlers.handleListExtensionWorkflows());
    expect(body.success).toBe(true);
    expect(body.count).toBe(1);
    // @ts-expect-error — auto-suppressed [TS2532]
    expect(body.workflows[0].id).toBe('workflow.demo.v1');
  });

  it('keeps workflow wrapper responses un-nested', async () => {
    deps.serverContext.extensionWorkflowsById.set('workflow.demo.v1', {
      id: 'workflow.demo.v1',
      displayName: 'Demo Workflow',
      source: 'fixtures/demo.workflow.ts',
      description: 'demo description',
      tags: ['demo'],
      timeoutMs: 5000,
      defaultMaxConcurrency: 2,
    });

    const body = parseJson<ListWorkflowsResponse & { content?: unknown }>(
      await handlers.handleListExtensionWorkflowsTool(),
    );
    expect(body.success).toBe(true);
    expect(body.count).toBe(1);
    expect(body.content).toBeUndefined();
  });

  it('executes a loaded extension workflow with node input overrides', async () => {
    const workflow: WorkflowContract = defineWorkflow('workflow.demo.v1', 'Demo Workflow', (w) =>
      w.buildGraph(() => toolStep('demo-node', 'demo_tool', { input: { value: 'base' } })),
    );

    deps.serverContext.extensionWorkflowsById.set('workflow.demo.v1', {
      id: 'workflow.demo.v1',
      displayName: 'Demo Workflow',
      source: 'fixtures/demo.workflow.ts',
    });
    deps.serverContext.extensionWorkflowRuntimeById.set('workflow.demo.v1', {
      workflow,
      source: 'fixtures/demo.workflow.ts',
    });
    (deps.serverContext.executeToolWithTracking as any).mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({ success: true, echoed: true }) }],
    });

    const body = parseJson<RunWorkflowResponse>(
      await handlers.handleRunExtensionWorkflow({
        workflowId: 'workflow.demo.v1',
        nodeInputOverrides: {
          'demo-node': { value: 'override' },
        },
      }),
    );

    expect(body.success).toBe(true);
    expect(body.workflowId).toBe('workflow.demo.v1');
    expect(deps.serverContext.executeToolWithTracking).toHaveBeenCalledWith('demo_tool', {
      value: 'override',
    });
    expect(body.stepResults['demo-node']).toBeDefined();
  });

  it('applies the stored retry policy to extension workflow execution', async () => {
    const workflow: WorkflowContract = defineWorkflow('workflow.retry.v1', 'Retry Workflow', (w) =>
      w.buildGraph(() => toolStep('retry-node', 'flaky_tool')),
    );
    deps.serverContext.extensionWorkflowsById.set('workflow.retry.v1', {
      id: 'workflow.retry.v1',
      displayName: 'Retry Workflow',
      source: 'fixtures/retry.workflow.ts',
    });
    deps.serverContext.extensionWorkflowRuntimeById.set('workflow.retry.v1', {
      workflow,
      source: 'fixtures/retry.workflow.ts',
    });
    (deps.serverContext.executeToolWithTracking as any)
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'retry me' }) }],
      })
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: JSON.stringify({ success: true, value: 'recovered' }) }],
      });

    await handlers.handleWorkflowRetryPolicy({ maxAttempts: 2, backoffMs: 0, multiplier: 2 });
    const body = parseJson<RunWorkflowResponse>(
      await handlers.handleRunExtensionWorkflow({ workflowId: 'workflow.retry.v1' }),
    );

    expect(body.success).toBe(true);
    expect(deps.serverContext.executeToolWithTracking).toHaveBeenCalledTimes(2);
    expect(body.stepResults['retry-node']).toBeDefined();
  });

  it('runs reverse_session through the workflow server context executor', async () => {
    (deps.serverContext.executeToolWithTracking as any).mockResolvedValue({
      content: [
        {
          type: 'text',
          text: JSON.stringify({ success: true, artifact: { kind: 'apk-intake' } }),
        },
      ],
    });

    const created = parseJson<any>(
      await handlers.handleReverseSession({
        action: 'create',
        apkPath: 'C:/samples/app.apk',
      }),
    );
    const run = parseJson<any>(
      await handlers.handleReverseSession({
        action: 'run',
        sessionId: created.session.sessionId,
        maxSteps: 1,
      }),
    );

    expect(run.success).toBe(true);
    expect(deps.serverContext.executeToolWithTracking).toHaveBeenCalledWith('apk_dex_intake', {
      apkPath: 'C:/samples/app.apk',
    });
  });

  it('passes the HTTPS hostname and authorized address to the transport', async () => {
    const body = parseJson<BundleSearchResponse>(
      await handlers.handleJsBundleSearch({
        url: withPath(TEST_URLS.root, 'assets/main.js'),
        patterns: [{ name: 'auth', regex: 'token' }],
      }),
    );
    expect(body.success).toBe(true);
    expect(mockPinnedRequest).toHaveBeenCalledOnce();
    expect(mockPinnedRequest.mock.calls[0]![0].hostname).toBe(new URL(TEST_URLS.root).hostname);
    expect(mockPinnedRequest.mock.calls[0]![1]).toMatchObject({ address: buildReservedDocIpv4() });
  });

  it('blocks remote HTTP bundle fetches by default', async () => {
    const body = parseJson<BundleSearchResponse>(
      await handlers.handleJsBundleSearch({
        url: withPath(TEST_HTTP_URLS.root, 'assets/main.js'),
        patterns: [{ name: 'auth', regex: 'token' }],
      }),
    );
    expect(body.success).toBe(false);
    expect(body.error).toContain('networkPolicy.allowInsecureHttp');
    expect(mockPinnedRequest).not.toHaveBeenCalled();
  });

  it('advances zero-width matches whether noise filtering accepts or discards them', async () => {
    mockPinnedRequest.mockResolvedValueOnce({
      status: 200,
      headers: {},
      text: 'data:image/png;base64,AAAA',
    });
    const filtered = parseJson<{ success: boolean; results: { empty: unknown[] } }>(
      await handlers.handleJsBundleSearch({
        url: TEST_URLS.root,
        patterns: [{ name: 'empty', regex: '^' }],
        stripNoise: true,
      }),
    );
    expect(filtered.success).toBe(true);
    expect(filtered.results.empty).toEqual([]);
    mockPinnedRequest.mockResolvedValueOnce({ status: 200, headers: {}, text: 'ab' });
    const kept = parseJson<{ results: { empty: Array<{ index: number }> } }>(
      await handlers.handleJsBundleSearch({
        url: TEST_URLS.root,
        patterns: [{ name: 'empty', regex: '(?:)' }],
        stripNoise: false,
        cacheBundle: false,
      }),
    );
    expect(kept.results.empty.map((entry) => entry.index)).toEqual([0, 1, 2]);
  });

  it('reauthorizes every bundle redirect before opening a connection', async () => {
    mockPinnedRequest.mockResolvedValueOnce({
      status: 302,
      headers: { location: 'https://127.0.0.1/main.js' },
      text: '',
    });
    mockIsPrivateHost.mockImplementation((host) => host === '127.0.0.1');
    const body = parseJson<BundleSearchResponse>(
      await handlers.handleJsBundleSearch({
        url: TEST_URLS.root,
        patterns: [{ name: 'auth', regex: 'token' }],
      }),
    );
    expect(body.success).toBe(false);
    expect(body.error).toContain('private/reserved');
    expect(mockPinnedRequest).toHaveBeenCalledOnce();
  });

  it('reauthorizes cached redirect destinations under a stricter policy', async () => {
    mockIsPrivateHost.mockImplementation((host) => host === '127.0.0.1');
    mockPinnedRequest
      .mockResolvedValueOnce({
        status: 302,
        headers: { location: 'https://127.0.0.1/main.js' },
        text: '',
      })
      .mockResolvedValueOnce({ status: 200, headers: {}, text: 'token' });
    const args = { url: TEST_URLS.root, patterns: [{ name: 'auth', regex: 'token' }] };
    const first = parseJson<BundleSearchResponse>(
      await handlers.handleJsBundleSearch({
        ...args,
        networkPolicy: {
          allowPrivateNetwork: true,
          allowedHosts: [new URL(TEST_URLS.root).hostname, '127.0.0.1'],
        },
      }),
    );
    expect(first.success).toBe(true);
    const restricted = parseJson<BundleSearchResponse>(await handlers.handleJsBundleSearch(args));
    expect(restricted.success).toBe(false);
    expect(restricted.error).toContain('private/reserved');
    expect(mockPinnedRequest).toHaveBeenCalledTimes(2);
  });

  it('uses byte counts and replaces a cached bundle when forced to refresh', async () => {
    mockPinnedRequest.mockResolvedValue({ status: 200, headers: {}, text: '中文' });
    const args = { url: TEST_URLS.root, patterns: [{ name: 'text', regex: '中' }] };
    const first = parseJson<{ bundleSize: number }>(await handlers.handleJsBundleSearch(args));
    expect(first.bundleSize).toBe(6);
    await handlers.handleJsBundleSearch({ ...args, forceRefresh: true });
    await handlers.handleJsBundleSearch(args);
    expect(mockPinnedRequest).toHaveBeenCalledTimes(2);
  });

  it('accounts for the current cached entry when overlapping refreshes complete', async () => {
    const state = createWorkflowSharedState(
      deps as unknown as Parameters<typeof createWorkflowSharedState>[0],
    );
    const account = new AccountHandlers(state);
    state.bundleCache.set(TEST_URLS.root, { text: 'old', cachedAt: Date.now() });
    state.bundleCacheBytes = 3;
    let finishFirst!: (response: { status: number; headers: object; text: string }) => void;
    let finishSecond!: typeof finishFirst;
    mockPinnedRequest
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSecond = resolve;
          }),
      );
    const args = {
      url: TEST_URLS.root,
      patterns: [{ name: 'text', regex: '.' }],
      forceRefresh: true,
    };
    const first = account.handleJsBundleSearch(args);
    const second = account.handleJsBundleSearch(args);
    await vi.waitFor(() => expect(mockPinnedRequest).toHaveBeenCalledTimes(2));
    finishSecond({ status: 200, headers: {}, text: '中文' });
    await second;
    expect(state.bundleCacheBytes).toBe(6);
    finishFirst({ status: 200, headers: {}, text: 'new' });
    await first;
    expect(state.bundleCacheBytes).toBe(3);
    expect(state.bundleCache.get(TEST_URLS.root)?.text).toBe('new');
  });

  it('times out bundle DNS authorization before opening a connection', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    mockLookup.mockImplementation(() => {
      controller.abort(new Error('Bundle DNS timed out'));
      return new Promise(() => {});
    });
    const body = parseJson<BundleSearchResponse>(
      await handlers.handleJsBundleSearch({
        url: TEST_URLS.root,
        patterns: [{ name: 'auth', regex: 'token' }],
      }),
    );
    expect(body.success).toBe(false);
    expect(body.error).toContain('Bundle DNS timed out');
    expect(mockPinnedRequest).not.toHaveBeenCalled();
  });

  it('times out cached redirect authorization without returning the cached bundle', async () => {
    const state = createWorkflowSharedState(
      deps as unknown as Parameters<typeof createWorkflowSharedState>[0],
    );
    const account = new AccountHandlers(state);
    const redirectedUrl = withPath(TEST_URLS.root, 'assets/redirected.js');
    state.bundleCache.set(TEST_URLS.root, {
      text: 'token',
      cachedAt: Date.now(),
      authorizationUrls: [TEST_URLS.root, redirectedUrl],
    });
    state.bundleCacheBytes = 5;
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    mockLookup
      .mockResolvedValueOnce([{ address: buildReservedDocIpv4(), family: 4 }])
      .mockImplementationOnce(() => {
        controller.abort(new Error('Cached redirect DNS timed out'));
        return new Promise(() => {});
      });
    const body = parseJson<BundleSearchResponse>(
      await account.handleJsBundleSearch({
        url: TEST_URLS.root,
        patterns: [{ name: 'auth', regex: 'token' }],
      }),
    );
    expect(mockLookup).toHaveBeenCalledTimes(2);
    expect(body.success).toBe(false);
    expect(body.error).toContain('Cached redirect DNS timed out');
    expect(body).not.toHaveProperty('results');
    expect(mockPinnedRequest).not.toHaveBeenCalled();
    expect(state.bundleCacheBytes).toBe(5);
  });

  it('passes the configured timeout to non-cached bundle requests', async () => {
    vi.resetModules();
    vi.stubEnv('WORKFLOW_JS_BUNDLE_FETCH_TIMEOUT_MS', '50');
    try {
      const { WorkflowHandlers: FreshWorkflowHandlers } =
        await import('@server/domains/workflow/handlers');
      const fresh = new FreshWorkflowHandlers(
        deps as unknown as ConstructorParameters<typeof FreshWorkflowHandlers>[0],
      );
      await fresh.handleJsBundleSearch({
        url: TEST_URLS.root,
        patterns: [{ name: 'auth', regex: 'token' }],
        cacheBundle: false,
      });
      expect(mockPinnedRequest.mock.calls[0]![1].timeoutMs).toBe(50);
      expect(mockPinnedRequest.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
