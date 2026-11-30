import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { createDevtoolsState } from '@server/domains/devtools/cdp';
import type {
  DevtoolsCdpSession,
  DevtoolsContext,
  DevtoolsPage,
} from '@server/domains/devtools/cdp';
import {
  handleDevtoolsExecute3pTool,
  handleDevtoolsExtensionsInstall,
  handleDevtoolsExtensionsList,
  handleDevtoolsExtensionsReload,
  handleDevtoolsExtensionsTriggerAction,
  handleDevtoolsExtensionsUninstall,
  handleDevtoolsList3pTools,
  handleDevtoolsPwaInstall,
  handleDevtoolsPwaLaunch,
  handleDevtoolsPwaOsAppState,
  handleDevtoolsPwaUninstall,
  handleDevtoolsWebauthnConfigure,
  handleDevtoolsWebmcpExecuteTool,
  handleDevtoolsWebmcpListTools,
} from '@server/domains/devtools/handlers/apps';
import type { ToolArgs, ToolResponse } from '@server/types';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';

interface Payload {
  success: boolean;
  code?: string;
  error?: string;
  [key: string]: unknown;
}

type Handler = (ctx: DevtoolsContext, args: ToolArgs) => Promise<ToolResponse>;
type SendImpl = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

interface FakeSession {
  session: DevtoolsCdpSession;
  send: Mock<SendImpl>;
  listeners: Map<string, (payload: unknown) => void>;
}

function createSession(
  impl: SendImpl,
  existing?: Map<string, (payload: unknown) => void>,
): FakeSession {
  const send = vi.fn<SendImpl>(async (method, params) => impl(method, params));
  const listeners = existing ?? new Map<string, (payload: unknown) => void>();
  return {
    send,
    listeners,
    session: {
      send,
      on: (event, listener) => {
        listeners.set(event, listener);
      },
      off: vi.fn(),
      detach: vi.fn(async () => undefined),
    },
  };
}

const page: DevtoolsPage = {
  url: () => TEST_URLS.root,
  createCDPSession: async () => {
    throw new Error('createCDPSession must be overridden per test');
  },
  evaluate: async () => undefined,
};

function contextWith(session: DevtoolsCdpSession, target: DevtoolsPage = page): DevtoolsContext {
  return {
    deps: {
      getPage: async () => ({
        ...target,
        createCDPSession: async () => session,
      }),
    },
    state: createDevtoolsState(),
  };
}

async function run(
  handler: Handler,
  session: DevtoolsCdpSession,
  args: ToolArgs = {},
  ctx?: DevtoolsContext,
): Promise<Payload> {
  const context = ctx ?? contextWith(session);
  return parseJson<Payload>(getResponseText(await handler(context, args)));
}

function methods(send: FakeSession['send']): string[] {
  return send.mock.calls.map(([method]) => method);
}

describe('devtools_extensions_*', () => {
  it('lists unpacked extensions with enabled state', async () => {
    const path = resolve('demo-extension');
    const { session, send } = createSession(async () => ({
      extensions: [
        { id: 'ext-1', name: 'Demo', version: '1.2.3', path, enabled: false },
        { id: 'ext-2', name: 'Other', version: '0.1.0', path: '/tmp/other' },
      ],
    }));

    const payload = await run(handleDevtoolsExtensionsList, session);

    expect(payload.success).toBe(true);
    expect(payload['extensions']).toEqual([
      { id: 'ext-1', name: 'Demo', version: '1.2.3', path, enabled: false },
      { id: 'ext-2', name: 'Other', version: '0.1.0', path: '/tmp/other' },
    ]);
    expect(send).toHaveBeenCalledWith('Extensions.getExtensions');
    expect(session.detach).toHaveBeenCalled();
  });

  it('installs an unpacked extension from an absolute path', async () => {
    const path = resolve('demo-extension');
    const { session, send } = createSession(async () => ({ id: 'ext-1' }));

    const payload = await run(handleDevtoolsExtensionsInstall, session, { path });

    expect(payload).toEqual({ success: true, id: 'ext-1' });
    expect(send).toHaveBeenCalledWith('Extensions.loadUnpacked', { path });
  });

  it('rejects a relative install path before touching the page', async () => {
    const getPage = vi.fn(async () => page);
    const ctx: DevtoolsContext = { deps: { getPage }, state: createDevtoolsState() };
    const { session } = createSession(async () => ({ id: 'never' }));

    const payload = await run(handleDevtoolsExtensionsInstall, session, { path: 'demo' }, ctx);

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(getPage).not.toHaveBeenCalled();
  });

  it('uninstalls an extension by id', async () => {
    const { session, send } = createSession(async () => ({}));

    const payload = await run(handleDevtoolsExtensionsUninstall, session, { id: 'ext-1' });

    expect(payload).toEqual({ success: true, id: 'ext-1', uninstalled: true });
    expect(send).toHaveBeenCalledWith('Extensions.uninstall', { id: 'ext-1' });
  });

  it('reloads an extension by looking up its path, then uninstalling and loading it', async () => {
    const path = resolve('demo-extension');
    const { session, send } = createSession(async (method) => {
      if (method === 'Extensions.getExtensions') {
        return { extensions: [{ id: 'ext-1', name: 'Demo', version: '1', path }] };
      }
      if (method === 'Extensions.loadUnpacked') return { id: 'ext-1' };
      return {};
    });

    const payload = await run(handleDevtoolsExtensionsReload, session, { id: 'ext-1' });

    expect(payload).toEqual({ success: true, id: 'ext-1' });
    expect(methods(send)).toEqual([
      'Extensions.getExtensions',
      'Extensions.uninstall',
      'Extensions.loadUnpacked',
    ]);
    expect(send).toHaveBeenCalledWith('Extensions.uninstall', { id: 'ext-1' });
    expect(send).toHaveBeenCalledWith('Extensions.loadUnpacked', { path });
  });

  it('reports NOT_FOUND when reloading an extension that is not loaded', async () => {
    const { session, send } = createSession(async () => ({ extensions: [] }));

    const payload = await run(handleDevtoolsExtensionsReload, session, { id: 'missing' });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
    expect(methods(send)).toEqual(['Extensions.getExtensions']);
  });

  it('triggers an extension action by id', async () => {
    const { session, send } = createSession(async () => ({}));

    const payload = await run(handleDevtoolsExtensionsTriggerAction, session, { id: 'ext-1' });

    expect(payload).toEqual({ success: true, id: 'ext-1', triggered: true });
    expect(send).toHaveBeenCalledWith('Extensions.triggerAction', { id: 'ext-1' });
  });
});

describe('devtools_pwa_*', () => {
  it('installs a PWA and applies the requested display mode', async () => {
    const { session, send } = createSession(async () => ({}));

    const payload = await run(handleDevtoolsPwaInstall, session, {
      manifestId: TEST_URLS.root,
      installUrlOrBundleUrl: TEST_URLS.root,
      displayMode: 'standalone',
    });

    expect(payload).toEqual({
      success: true,
      manifestId: TEST_URLS.root,
      displayMode: 'standalone',
    });
    expect(methods(send)).toEqual(['PWA.install', 'PWA.changeAppUserSettings']);
    expect(send).toHaveBeenCalledWith('PWA.install', {
      manifestId: TEST_URLS.root,
      installUrlOrBundleUrl: TEST_URLS.root,
    });
    expect(send).toHaveBeenCalledWith('PWA.changeAppUserSettings', {
      manifestId: TEST_URLS.root,
      displayMode: 'standalone',
    });
  });

  it('installs a PWA from the manifest id when no URL or display mode is given', async () => {
    const { session, send } = createSession(async () => ({}));

    const payload = await run(handleDevtoolsPwaInstall, session, {
      manifestId: TEST_URLS.root,
    });

    expect(payload).toEqual({
      success: true,
      manifestId: TEST_URLS.root,
      displayMode: null,
    });
    expect(send).toHaveBeenCalledWith('PWA.install', { manifestId: TEST_URLS.root });
  });

  it('launches a PWA and returns the target id', async () => {
    const { session, send } = createSession(async () => ({ targetId: 'target-1' }));

    const payload = await run(handleDevtoolsPwaLaunch, session, {
      manifestId: TEST_URLS.root,
      url: `${TEST_URLS.root}/app`,
    });

    expect(payload).toEqual({ success: true, targetId: 'target-1' });
    expect(send).toHaveBeenCalledWith('PWA.launch', {
      manifestId: TEST_URLS.root,
      url: `${TEST_URLS.root}/app`,
    });
  });

  it('uninstalls a PWA by manifest id', async () => {
    const { session, send } = createSession(async () => ({}));

    const payload = await run(handleDevtoolsPwaUninstall, session, {
      manifestId: TEST_URLS.root,
    });

    expect(payload).toEqual({
      success: true,
      manifestId: TEST_URLS.root,
      uninstalled: true,
    });
    expect(send).toHaveBeenCalledWith('PWA.uninstall', { manifestId: TEST_URLS.root });
  });

  it('reads the OS app state for an installed PWA', async () => {
    const fileHandlers = [{ action: '/open', displayName: 'Open', accepts: [] }];
    const { session, send } = createSession(async () => ({ badgeCount: 3, fileHandlers }));

    const payload = await run(handleDevtoolsPwaOsAppState, session, {
      manifestId: TEST_URLS.root,
    });

    expect(payload).toEqual({
      success: true,
      manifestId: TEST_URLS.root,
      badgeCount: 3,
      fileHandlers,
    });
    expect(send).toHaveBeenCalledWith('PWA.getOsAppState', {
      manifestId: TEST_URLS.root,
    });
  });
});

describe('devtools_webmcp_*', () => {
  it('collects tools from toolsAdded events and caches them', async () => {
    const listeners = new Map<string, (payload: unknown) => void>();
    const { session, send } = createSession(async (method) => {
      if (method === 'WebMCP.enable') {
        listeners.get('WebMCP.toolsAdded')?.({
          tools: [
            {
              toolId: 'tool-1',
              name: 'search',
              description: 'Search the page',
              inputSchema: { type: 'object' },
            },
            { toolId: 'tool-2', name: 'stale', description: 'Gone', inputSchema: {} },
          ],
        });
        listeners.get('WebMCP.toolsRemoved')?.({ tools: [{ toolId: 'tool-2' }] });
      }
      return {};
    }, listeners);
    const ctx = contextWith(session);

    const payload = await run(handleDevtoolsWebmcpListTools, session, {}, ctx);

    expect(payload).toEqual({
      success: true,
      count: 1,
      tools: [
        {
          id: 'tool-1',
          name: 'search',
          description: 'Search the page',
          inputSchema: { type: 'object' },
        },
      ],
    });
    expect(send).toHaveBeenCalledWith('WebMCP.enable');
    expect(ctx.state.webmcpTools.get('tool-1')?.name).toBe('search');
    expect(ctx.state.webmcpTools.has('tool-2')).toBe(false);
    expect(session.detach).toHaveBeenCalled();
  });

  it('surfaces an unavailable WebMCP domain as PREREQUISITE with the CDP error', async () => {
    const { session } = createSession(async () => {
      throw new Error("'WebMCP.enable' wasn't found");
    });

    const payload = await run(handleDevtoolsWebmcpListTools, session);

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('PREREQUISITE');
    expect(payload.error).toContain("'WebMCP.enable' wasn't found");
    expect(session.detach).toHaveBeenCalled();
  });

  it('invokes a cached tool by id and normalizes the response', async () => {
    const listeners = new Map<string, (payload: unknown) => void>();
    const { session, send } = createSession(async (method) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
      if (method === 'WebMCP.enable') return {};
      if (method === 'WebMCP.invokeTool') {
        listeners.get('WebMCP.toolResponded')?.({
          invocationId: 'inv-1',
          status: 'Completed',
          output: { answer: 42 },
        });
        return { invocationId: 'inv-1' };
      }
      return {};
    }, listeners);
    const ctx = contextWith(session);
    ctx.state.webmcpTools.set('tool-1', {
      id: 'tool-1',
      name: 'search',
      description: 'Search',
      inputSchema: {},
    });

    const payload = await run(
      handleDevtoolsWebmcpExecuteTool,
      session,
      { toolName: 'search', input: { q: 'cats' } },
      ctx,
    );

    expect(payload).toEqual({
      success: true,
      toolName: 'search',
      status: 'Completed',
      output: { answer: 42 },
      error: null,
    });
    expect(send).toHaveBeenCalledWith('WebMCP.invokeTool', {
      frameId: 'frame-1',
      toolId: 'tool-1',
      input: { q: 'cats' },
    });
  });

  it('falls back to toolName when the tool is not cached', async () => {
    const listeners = new Map<string, (payload: unknown) => void>();
    const { session, send } = createSession(async (method) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
      if (method === 'WebMCP.enable') return {};
      if (method === 'WebMCP.invokeTool') {
        listeners.get('WebMCP.toolResponded')?.({
          invocationId: 'inv-2',
          status: 'Error',
          errorText: 'bad input',
          exception: { description: 'Error: bad input' },
        });
        return { invocationId: 'inv-2' };
      }
      return {};
    }, listeners);

    const payload = await run(handleDevtoolsWebmcpExecuteTool, session, { toolName: 'search' });

    expect(payload.success).toBe(true);
    expect(payload['status']).toBe('Error');
    expect(payload['error']).toBe('Error: bad input');
    expect(send).toHaveBeenCalledWith('WebMCP.invokeTool', {
      frameId: 'frame-1',
      toolName: 'search',
      input: {},
    });
  });
});

describe('devtools_webauthn_configure', () => {
  it('disables virtual authenticators and clears the cached id', async () => {
    const { session, send } = createSession(async () => ({}));
    const ctx = contextWith(session);

    const payload = await run(handleDevtoolsWebauthnConfigure, session, { enabled: false }, ctx);

    expect(payload).toEqual({ success: true, enabled: false });
    expect(send).toHaveBeenCalledWith('WebAuthn.disable');
    expect(session.detach).toHaveBeenCalled();
  });

  it('enables an authenticator with automatic presence simulation', async () => {
    const { session, send } = createSession(async (method) =>
      method === 'WebAuthn.addVirtualAuthenticator' ? { authenticatorId: 'auth-1' } : {},
    );

    const payload = await run(handleDevtoolsWebauthnConfigure, session, { enabled: true });

    expect(payload).toEqual({
      success: true,
      authenticatorId: 'auth-1',
      protocol: 'ctap2',
      transport: 'internal',
    });
    expect(methods(send)).toEqual([
      'WebAuthn.enable',
      'WebAuthn.addVirtualAuthenticator',
      'WebAuthn.setUserVerified',
      'WebAuthn.setAutomaticPresenceSimulation',
    ]);
    expect(send).toHaveBeenCalledWith('WebAuthn.enable', { enableUI: false });
    expect(send).toHaveBeenCalledWith('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    expect(send).toHaveBeenCalledWith('WebAuthn.setUserVerified', {
      authenticatorId: 'auth-1',
      isUserVerified: true,
    });
    expect(send).toHaveBeenCalledWith('WebAuthn.setAutomaticPresenceSimulation', {
      authenticatorId: 'auth-1',
      enabled: true,
    });
  });

  it('rejects u2f combined with resident keys before touching the page', async () => {
    const getPage = vi.fn(async () => page);
    const ctx: DevtoolsContext = { deps: { getPage }, state: createDevtoolsState() };
    const { session } = createSession(async () => ({}));

    const payload = await run(
      handleDevtoolsWebauthnConfigure,
      session,
      { enabled: true, protocol: 'u2f', hasResidentKey: true },
      ctx,
    );

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('VALIDATION');
    expect(getPage).not.toHaveBeenCalled();
  });
});

const TOOL_GROUPS = [
  {
    name: 'Demo group',
    description: 'Demo tools',
    tools: [
      {
        name: 'tool-a',
        description: 'Tool A',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      },
      { name: 'tool-b', description: 'Tool B', inputSchema: { type: 'object' } },
    ],
  },
];

describe('third-party developer tools', () => {
  it('lists discovered tool groups with stripped schemas', async () => {
    const { session, send } = createSession(async (method) => {
      expect(method).toBe('Runtime.evaluate');
      return { result: { value: TOOL_GROUPS } };
    });

    const payload = await run(handleDevtoolsList3pTools, session);

    expect(payload.success).toBe(true);
    expect(payload['count']).toBe(2);
    expect(payload['toolGroups']).toEqual(TOOL_GROUPS);

    const params = send.mock.calls[0]?.[1];
    expect(params?.['awaitPromise']).toBe(true);
    expect(params?.['returnByValue']).toBe(true);
    expect(params?.['timeout']).toBe(10000);
    expect(String(params?.['expression'])).toContain('devtoolstooldiscovery');
  });

  it('executes a discovered tool after re-running discovery', async () => {
    const { session, send } = createSession(async (method, params) => {
      expect(method).toBe('Runtime.evaluate');
      const expression = String(params?.['expression']);
      if (!expression.includes('executeTool(')) {
        return { result: { value: TOOL_GROUPS } };
      }
      return { result: { value: { ok: true, result: { output: 'done' } } } };
    });

    const payload = await run(handleDevtoolsExecute3pTool, session, {
      toolName: 'tool-a',
      params: { q: 'cats' },
    });

    expect(payload).toEqual({
      success: true,
      toolName: 'tool-a',
      result: { output: 'done' },
    });
    expect(send).toHaveBeenCalledTimes(2);
    const second = String(send.mock.calls[1]?.[1]?.['expression']);
    expect(second).toContain('tool-a');
    expect(second).toContain('cats');
  });

  it('reports NOT_FOUND when the page does not expose the tool', async () => {
    const { session, send } = createSession(async () => ({ result: { value: TOOL_GROUPS } }));

    const payload = await run(handleDevtoolsExecute3pTool, session, { toolName: 'missing' });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('NOT_FOUND');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('returns RUNTIME when the in-page tool throws', async () => {
    const { session } = createSession(async (_method, params) => {
      if (String(params?.['expression']).includes('executeTool(')) {
        return { result: { value: { ok: false, error: 'boom' } } };
      }
      return { result: { value: TOOL_GROUPS } };
    });

    const payload = await run(handleDevtoolsExecute3pTool, session, { toolName: 'tool-a' });

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('RUNTIME');
    expect(payload.error).toContain('boom');
  });

  it('maps a terminated page evaluation to TIMEOUT', async () => {
    const { session } = createSession(async () => ({
      exceptionDetails: { text: 'Execution was terminated' },
    }));

    const payload = await run(handleDevtoolsList3pTools, session);

    expect(payload.success).toBe(false);
    expect(payload.code).toBe('TIMEOUT');
  });
});
