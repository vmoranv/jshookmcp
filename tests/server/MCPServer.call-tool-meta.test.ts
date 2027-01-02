import { describe, expect, it, vi } from 'vitest';

const { getToolInputSchemaMock } = vi.hoisted(() => ({
  getToolInputSchemaMock: vi.fn(() => ({
    type: 'object' as const,
    properties: { target: { type: 'string' } },
    required: ['target'],
  })),
}));

vi.mock('@server/ToolRouter.probe', () => ({
  getToolInputSchema: getToolInputSchemaMock,
}));

import { handleCallTool } from '@server/MCPServer.search.handlers.call';
import { validateToolArgsAgainstSchema } from '@server/MCPServer.search.validation.runtime';
import type { MCPServerContext } from '@server/MCPServer.context';

describe('call_tool and schema validation _meta preservation', () => {
  it('preserves sanitized _meta across Zod strip-mode argument validation', () => {
    const schema = {
      type: 'object' as const,
      properties: {
        url: { type: 'string' },
      },
      required: ['url'],
    };

    const validated = validateToolArgsAgainstSchema('demo_navigate', schema, {
      url: 'https://example.com',
      extraIgnoredField: 123,
      _meta: { progressToken: 'tok-1', sessionId: 'sess-a' },
    });

    expect(validated).toEqual({
      url: 'https://example.com',
      _meta: { progressToken: 'tok-1', sessionId: 'sess-a' },
    });
  });

  it('merges outer call_tool _meta and inner args._meta with outer precedence', async () => {
    const executeToolWithTracking = vi.fn(
      async (_name: string, dispatched: Record<string, unknown>) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(dispatched) }],
      }),
    );

    const fakeCtx = {
      router: { has: (name: string) => name === 'demo_ping' },
      executeToolWithTracking,
    } as unknown as MCPServerContext;

    await handleCallTool(
      fakeCtx,
      {
        name: 'demo_ping',
        args: {
          target: 'alpha',
          _meta: { sessionId: 'inner-session', clientTag: 'v2' },
        },
        _meta: { progressToken: 'prog-9', sessionId: 'outer-session' },
      },
      { getMetaToolHandler: () => undefined },
    );

    expect(executeToolWithTracking).toHaveBeenCalledWith('demo_ping', {
      target: 'alpha',
      _meta: {
        sessionId: 'outer-session',
        clientTag: 'v2',
        progressToken: 'prog-9',
      },
    });
  });

  it('ignores sessionId supplied inside nested tool args', async () => {
    const executeToolWithTracking = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: JSON.stringify({ ok: true }) }],
    }));
    const fakeCtx = {
      router: { has: (name: string) => name === 'demo_ping' },
      executeToolWithTracking,
    } as unknown as MCPServerContext;

    await handleCallTool(
      fakeCtx,
      {
        name: 'demo_ping',
        args: { target: 'alpha', _meta: { sessionId: 'spoofed-session', clientTag: 'v2' } },
        _meta: { progressToken: 'prog-9' },
      },
      { getMetaToolHandler: () => undefined },
    );

    expect(executeToolWithTracking).toHaveBeenCalledWith('demo_ping', {
      target: 'alpha',
      _meta: { clientTag: 'v2', progressToken: 'prog-9' },
    });
  });

  it('merges preserved request metadata when the schema declares a partial _meta object', () => {
    const schema = {
      type: 'object' as const,
      properties: {
        url: { type: 'string' },
        _meta: {
          type: 'object',
          properties: { clientTag: { type: 'string' } },
        },
      },
      required: ['url'],
    };

    const validated = validateToolArgsAgainstSchema('demo_partial_meta', schema, {
      url: 'https://example.com',
      _meta: { progressToken: 'tok-1', sessionId: 'sess-a', clientTag: 'v2' },
    });

    expect(validated).toEqual({
      url: 'https://example.com',
      _meta: { progressToken: 'tok-1', sessionId: 'sess-a', clientTag: 'v2' },
    });
  });
});
