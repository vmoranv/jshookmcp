import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { logger } from '@utils/logger';
import type { Config } from '@internal-types/index';
import type { ExtensionToolRecord } from '@server/extensions/types';
import { MCPServer } from '@server/MCPServer';
import { initRegistry } from '@server/registry/index';
import { runWithToolRequestContext } from '@server/runtime/ToolRequestContext';

function createTestConfig(): Config {
  return {
    mcp: { name: 'jshook-cb-test', version: '1.0.0', profile: 'search' },
    cache: { enabled: false, maxSize: 10, ttl: 1000 },
    browser: {},
    llm: { provider: 'openai', apiKey: '', model: 'gpt-4o-mini' },
    security: {},
    server: { logging: { enabled: false } },
  } as unknown as Config;
}

function firstText(response: { content: Array<{ type: string; text?: string }> }): string {
  const block = response.content[0];
  return block && block.type === 'text' && typeof block.text === 'string' ? block.text : '';
}

describe('MCPServer circuit breaker reactivation and session isolation', () => {
  const servers: MCPServer[] = [];

  beforeAll(async () => {
    await initRegistry('search');
  });

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()!;
      await server.close();
    }
  });

  function createServer(): MCPServer {
    const server = new MCPServer(createTestConfig());
    servers.push(server);
    return server;
  }

  function registerExtensionTool(
    server: MCPServer,
    name: string,
    handler: (args: Record<string, unknown>) => Promise<unknown>,
  ): ExtensionToolRecord {
    const tool = {
      name,
      description: `Test extension tool ${name}`,
      inputSchema: { type: 'object' as const, properties: {} },
    };
    const registeredTool = server.registerSingleTool(tool);
    const record: ExtensionToolRecord = {
      name,
      domain: 'test-ext',
      source: 'test-plugin',
      tool,
      handler: handler as ExtensionToolRecord['handler'],
      registeredTool,
    };
    server.extensionToolsByName.set(name, record);
    server.activatedToolNames.add(name);
    server.activatedRegisteredTools.set(name, registeredTool);
    server.router.addHandlers({ [name]: record.handler as never });
    return record;
  }

  it('restores router handler and extension registration after default-session trip and half-open recovery', async () => {
    const server = createServer();
    let shouldFail = true;
    const handler = vi.fn(async () => {
      if (shouldFail) {
        return { content: [{ type: 'text', text: '{"success":false}' }], isError: true };
      }
      return { content: [{ type: 'text', text: '{"success":true,"ok":1}' }] };
    });

    const extRecord = registerExtensionTool(server, 'ext_flaky_tool', handler);

    // Three consecutive failures trip the default-session circuit breaker.
    await server.executeToolWithTracking('ext_flaky_tool', {});
    await server.executeToolWithTracking('ext_flaky_tool', {});
    await server.executeToolWithTracking('ext_flaky_tool', {});

    expect(server.circuitBreaker.getState('ext_flaky_tool')?.state).toBe('open');
    expect(server.router.has('ext_flaky_tool')).toBe(false);
    expect(server.activatedToolNames.has('ext_flaky_tool')).toBe(false);
    expect(server.activatedRegisteredTools.has('ext_flaky_tool')).toBe(false);
    expect(extRecord.registeredTool).toBeUndefined();

    // Advance past recovery window so the next call enters half-open and probes.
    const entry = server.circuitBreaker.getState('ext_flaky_tool')!;
    entry.lastFailureTime = Date.now() - server.circuitBreaker.getRecoveryMs() - 1;
    shouldFail = false;

    const probeResult = await server.executeToolWithTracking('ext_flaky_tool', {});
    expect(probeResult.isError).toBeUndefined();
    expect(server.circuitBreaker.getState('ext_flaky_tool')?.state).toBe('closed');
    expect(server.router.has('ext_flaky_tool')).toBe(true);
    expect(server.activatedToolNames.has('ext_flaky_tool')).toBe(true);
    expect(server.activatedRegisteredTools.get('ext_flaky_tool')).toBeDefined();
    expect(extRecord.registeredTool).toBe(server.activatedRegisteredTools.get('ext_flaky_tool'));

    // Subsequent execution succeeds without ToolError('NOT_FOUND').
    const followUp = await server.executeToolWithTracking('ext_flaky_tool', { probe: 'after' });
    expect(followUp.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(5);
  });

  it('guards against double registration when a tool was re-registered before reactivation', async () => {
    const server = createServer();
    const handler = vi.fn(async () => ({
      content: [{ type: 'text', text: '{"success":false}' }],
      isError: true,
    }));
    const extRecord = registerExtensionTool(server, 'ext_rereg_tool', handler);

    server.circuitBreaker.recordFailure('ext_rereg_tool');
    server.circuitBreaker.recordFailure('ext_rereg_tool');
    server.circuitBreaker.recordFailure('ext_rereg_tool');
    expect(server.activatedRegisteredTools.has('ext_rereg_tool')).toBe(false);

    // Simulate external reactivation placing a handle back into activatedRegisteredTools.
    const existingHandle = server.registerSingleTool(extRecord.tool);
    server.activatedRegisteredTools.set('ext_rereg_tool', existingHandle);
    const registerSpy = vi.spyOn(server, 'registerSingleTool');

    const entry = server.circuitBreaker.getState('ext_rereg_tool')!;
    entry.lastFailureTime = Date.now() - server.circuitBreaker.getRecoveryMs() - 1;
    expect(server.circuitBreaker.shouldBlock('ext_rereg_tool')).toBe(false);
    server.circuitBreaker.recordSuccess('ext_rereg_tool');

    expect(registerSpy).not.toHaveBeenCalled();
    expect(server.activatedRegisteredTools.get('ext_rereg_tool')).toBe(existingHandle);
    expect(extRecord.registeredTool).toBe(existingHandle);
    expect(server.router.has('ext_rereg_tool')).toBe(true);
  });

  it('does not log the session identifier when a named session trips', async () => {
    const server = createServer();
    const info = vi.spyOn(logger, 'info');
    const sessionId = 'private-test-session';
    try {
      await runWithToolRequestContext({ sessionId }, async () => {
        for (let i = 0; i < 3; i++) server.circuitBreaker.recordFailure('example_tool');
        expect(server.circuitBreaker.getState('example_tool')?.state).toBe('open');
      });
      expect(info.mock.calls.flat().join(' ')).not.toContain(sessionId);
    } finally {
      info.mockRestore();
    }
  });

  it('does not remove global router handlers or tools when a named session trips the breaker', async () => {
    const server = createServer();
    const failingSessions = new Set(['session-a']);

    const extRecord = registerExtensionTool(server, 'ext_shared_tool', async () => {
      if (failingSessions.size > 0) {
        return { content: [{ type: 'text', text: '{"success":false}' }], isError: true };
      }
      return { content: [{ type: 'text', text: '{"success":true}' }] };
    });

    // Session A trips the breaker.
    await runWithToolRequestContext({ sessionId: 'session-a' }, async () => {
      await server.executeToolWithTracking('ext_shared_tool', {});
      await server.executeToolWithTracking('ext_shared_tool', {});
      await server.executeToolWithTracking('ext_shared_tool', {});

      const blocked = await server.executeToolWithTracking('ext_shared_tool', {});
      expect(blocked.isError).toBe(true);
      expect(firstText(blocked)).toContain('Circuit breaker open');
    });

    // Global router and registrations must remain untouched.
    expect(server.router.has('ext_shared_tool')).toBe(true);
    expect(server.activatedToolNames.has('ext_shared_tool')).toBe(true);
    expect(server.activatedRegisteredTools.has('ext_shared_tool')).toBe(true);
    expect(extRecord.registeredTool).toBeDefined();

    // Session B can still execute the tool normally.
    failingSessions.clear();
    await runWithToolRequestContext({ sessionId: 'session-b' }, async () => {
      const result = await server.executeToolWithTracking('ext_shared_tool', {});
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(firstText(result))).toMatchObject({ success: true });
    });
  });
});
