import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { protocolAnalysisTools } from '@server/domains/protocol-analysis/definitions';
import { buildZodShape } from '@server/MCPServer.schema';

describe('protocol-analysis definitions', () => {
  const getTool = (name: string) => protocolAnalysisTools.find((tool) => tool.name === name);

  it('should expose fields for payload_template_build', async () => {
    const tool = getTool('payload_template_build');
    expect(tool?.inputSchema.properties).toHaveProperty('fields');
    expect(tool?.inputSchema.properties).toHaveProperty('endian');
  });

  it('should expose real packet inputs for raw_ip_packet_build', async () => {
    const tool = getTool('raw_ip_packet_build');
    expect(tool?.inputSchema.properties).toHaveProperty('version');
    expect(tool?.inputSchema.properties).toHaveProperty('sourceIp');
    expect(tool?.inputSchema.properties).toHaveProperty('destinationIp');
  });

  it('should expose strategy-based mutations for payload_mutate', async () => {
    const tool = getTool('payload_mutate');
    const mutationsProperty = tool?.inputSchema.properties?.['mutations'] as
      | { items?: { properties?: Record<string, unknown> } }
      | undefined;
    const mutationItems = mutationsProperty?.items;
    expect(mutationItems?.properties).toHaveProperty('strategy');
    expect(mutationItems?.properties).toHaveProperty('data');
  });

  it('declares optional name on proto_auto_detect and preserves it through buildZodShape', () => {
    const tool = getTool('proto_auto_detect')!;
    const prop = tool.inputSchema.properties?.['name'] as Record<string, unknown>;
    expect(prop.type).toBe('string');
    const parsed = z
      .object(buildZodShape(tool.inputSchema))
      .parse({ hexPayloads: ['deadbeef'], name: 'custom_proto' });
    expect(parsed.name).toBe('custom_proto');
  });

  it('declares optional simplify on proto_infer_state_machine and preserves it through buildZodShape', () => {
    const tool = getTool('proto_infer_state_machine')!;
    const prop = tool.inputSchema.properties?.['simplify'] as Record<string, unknown>;
    expect(prop.type).toBe('boolean');
    expect(prop.default).toBe(false);
    const parsed = z.object(buildZodShape(tool.inputSchema)).parse({
      messages: [{ direction: 'req', timestamp: 1, fields: {}, raw: '00' }],
      simplify: true,
    });
    expect(parsed.simplify).toBe(true);
  });
});
