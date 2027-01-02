import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { PROXY_TOOLS } from '@server/domains/proxy/definitions';
import { buildZodShape } from '@server/MCPServer.schema';

describe('proxy domain definitions', () => {
  it('declares rule lifecycle tools', () => {
    const names = PROXY_TOOLS.map((tool) => tool.name);

    expect(names).toContain('proxy_add_rule');
    expect(names).toContain('proxy_list_rules');
    expect(names).toContain('proxy_clear_rules');
  });

  it('marks list_rules as read-only and clear_rules as resettable', () => {
    const listRules = PROXY_TOOLS.find((tool) => tool.name === 'proxy_list_rules');
    const clearRules = PROXY_TOOLS.find((tool) => tool.name === 'proxy_clear_rules');

    expect(listRules?.annotations?.readOnlyHint).toBe(true);
    expect(clearRules?.annotations?.destructiveHint).toBe(true);
    expect(clearRules?.annotations?.idempotentHint).toBe(true);
  });

  it('nests chainUpstream inside forwardOptions on proxy_add_rule and preserves it via buildZodShape', () => {
    const addRule = PROXY_TOOLS.find((tool) => tool.name === 'proxy_add_rule')!;
    const props = addRule.inputSchema.properties as Record<string, Record<string, unknown>>;
    const forwardProps = props.forwardOptions?.properties as Record<string, unknown>;

    expect(props).not.toHaveProperty('chainUpstream');
    expect(forwardProps).toHaveProperty('chainUpstream');
    expect(forwardProps).not.toHaveProperty('callbackScript');

    const schema = z.object(buildZodShape(addRule.inputSchema as Record<string, unknown>));
    const parsed = schema.parse({
      action: 'forward',
      forwardOptions: {
        chainUpstream: {
          proxyUrl: 'http://upstream-proxy:8080',
          noProxy: ['localhost', '*.internal'],
          trustedCAs: [{ certPath: '/tmp/ca.pem' }],
        },
      },
    });
    expect(parsed.forwardOptions).toEqual({
      chainUpstream: {
        proxyUrl: 'http://upstream-proxy:8080',
        noProxy: ['localhost', '*.internal'],
        trustedCAs: [{ certPath: '/tmp/ca.pem' }],
      },
    });
  });

  it('declares leaseId on proxy_status and preserves it via buildZodShape', () => {
    const statusTool = PROXY_TOOLS.find((tool) => tool.name === 'proxy_status')!;
    expect(statusTool.inputSchema.properties).toHaveProperty('leaseId');

    const schema = z.object(buildZodShape(statusTool.inputSchema as Record<string, unknown>));
    const parsed = schema.parse({ leaseId: 'lease-abc-123' });
    expect(parsed).toEqual({ leaseId: 'lease-abc-123' });
  });
});
