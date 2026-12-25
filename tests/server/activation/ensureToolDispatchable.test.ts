import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Config } from '@internal-types/index';
import type { ExtensionToolRecord } from '@server/extensions/types';
import { MCPServer } from '@server/MCPServer';
import { ensureToolDispatchable } from '@server/activation/ensureToolDispatchable';
import { initRegistry } from '@server/registry/index';
import { defineWorkflow, sequenceStep } from '@server/workflows/WorkflowContract';
import { executeExtensionWorkflow } from '@server/workflows/WorkflowEngine';
import { MacroRunner } from '@server/macros/MacroRunner';
import { WorkflowHandlers } from '@server/domains/workflow/handlers.impl.core';
import { LiveStateFetcher } from '@server/domains/cross-domain/handlers/live-state-fetcher';

function createTestConfig(): Config {
  return {
    mcp: { name: 'jshook-orchestrator-test', version: '1.0.0', profile: 'search' },
    cache: { enabled: false, maxSize: 10, ttl: 1000 },
    puppeteer: {},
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

describe('ensureToolDispatchable and orchestrator warming in search profile', () => {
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

  it('warms an unactivated built-in tool for WorkflowEngine without mutating tools/list', async () => {
    const server = createServer();
    expect(server.router.has('binary_encode')).toBe(false);
    expect(server.activatedRegisteredTools.has('binary_encode')).toBe(false);

    const workflow = defineWorkflow('wf-warm-encoding', 'Warm Encoding Workflow', (w) =>
      w.buildGraph(() =>
        sequenceStep('root', (s) => {
          s.tool('encode-step', 'binary_encode', {
            input: { data: 'hello', inputFormat: 'utf8', outputEncoding: 'hex' },
          });
        }),
      ),
    );

    const result = await executeExtensionWorkflow(server, workflow, { preflightMode: 'skip' });

    expect(result.stepResults['encode-step']).toBeDefined();
    expect(server.router.has('binary_encode')).toBe(true);
    expect(server.warmedToolNames.has('binary_encode')).toBe(true);
    expect(server.activatedRegisteredTools.has('binary_encode')).toBe(false);
  });

  it('warms unactivated tools for MacroRunner and workflow invokeTool', async () => {
    const server = createServer();
    expect(server.router.has('binary_decode')).toBe(false);

    const runner = new MacroRunner(server);
    const macroResult = await runner.execute({
      id: 'macro-warm-test',
      displayName: 'Macro Warm Test',
      description: 'Validates warming unactivated tools in search profile',
      tags: ['test'],
      steps: [
        {
          id: 'decode-hex',
          toolName: 'binary_decode',
          input: { data: '68656c6c6f', encoding: 'hex', outputFormat: 'utf8' },
        },
      ],
    });

    expect(macroResult.ok).toBe(true);
    expect(server.router.has('binary_decode')).toBe(true);
    expect(server.warmedToolNames.has('binary_decode')).toBe(true);
  });

  it('warms an unactivated extension tool before WorkflowHandlers conditional dispatch', async () => {
    const server = createServer();
    const extHandler = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: JSON.stringify({ success: true, ran: 'ext' }) }],
    }));
    const record: ExtensionToolRecord = {
      name: 'ext_warm_branch_tool',
      domain: 'ext-warm',
      source: 'test-plugin',
      tool: {
        name: 'ext_warm_branch_tool',
        description: 'Extension tool for conditional branch test',
        inputSchema: { type: 'object', properties: {} },
      },
      handler: extHandler as ExtensionToolRecord['handler'],
    };
    server.extensionToolsByName.set('ext_warm_branch_tool', record);
    expect(server.router.has('ext_warm_branch_tool')).toBe(false);

    const handlers = new WorkflowHandlers({
      browserHandlers: {} as never,
      advancedHandlers: {} as never,
      serverContext: server,
    });

    const response = await handlers.handleWorkflowConditionalStep({
      predicateId: 'always_true',
      whenTrue: { tool: 'ext_warm_branch_tool', args: {} },
    });
    const parsed = JSON.parse(firstText(response));

    expect(parsed.success).toBe(true);
    expect(parsed.branch).toBe('whenTrue');
    expect(extHandler).toHaveBeenCalledTimes(1);
    expect(server.router.has('ext_warm_branch_tool')).toBe(true);
    expect(server.warmedToolNames.has('ext_warm_branch_tool')).toBe(true);
  });

  it('warms missing tools before LiveStateFetcher dispatches them', async () => {
    const server = createServer();
    const mojoHandler = vi.fn(async () => ({
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            success: true,
            messages: [{ interface: 'blink.mojom.Test', method: 'Ping', timestamp: 1234 }],
          }),
        },
      ],
    }));
    server.extensionToolsByName.set('mojo_messages_get', {
      name: 'mojo_messages_get',
      domain: 'mojo-ipc',
      source: 'test-override',
      tool: {
        name: 'mojo_messages_get',
        description: 'Stub mojo message getter',
        inputSchema: { type: 'object', properties: {} },
      },
      handler: mojoHandler as ExtensionToolRecord['handler'],
    });
    expect(server.router.has('mojo_messages_get')).toBe(false);

    const fetcher = new LiveStateFetcher(server);
    const hydrated = await fetcher.hydrate({
      sceneTree: { layers: [], drawCommands: [] },
      networkRequests: [],
      syscallEvents: [],
      jsStacks: [],
    });

    expect(hydrated.errors).toEqual([]);
    expect(hydrated.sources['mojoMessages']).toMatchObject({
      tool: 'mojo_messages_get',
      fetched: true,
      count: 1,
    });
    expect(mojoHandler).toHaveBeenCalledTimes(1);
    expect(server.router.has('mojo_messages_get')).toBe(true);
    expect(server.warmedToolNames.has('mojo_messages_get')).toBe(true);
  });

  it('returns false for unknown tools without crashing', async () => {
    const server = createServer();
    await expect(ensureToolDispatchable(server, 'nonexistent_tool_xyz')).resolves.toBe(false);
  });
});
