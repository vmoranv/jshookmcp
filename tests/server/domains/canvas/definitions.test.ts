import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { canvasTools } from '@server/domains/canvas/definitions';
import { skiaTools } from '@server/domains/canvas/skia/definitions';
import { buildZodShape } from '@server/MCPServer.schema';

describe('canvas domain definitions', () => {
  // ── Array shape ───────────────────────────────────────────────────────

  it('exports a non-empty tools array', async () => {
    expect(Array.isArray(canvasTools)).toBe(true);
    expect(canvasTools.length).toBeGreaterThan(0);
  });

  it('defines exactly 8 tools', async () => {
    expect(canvasTools).toHaveLength(8);
  });

  it('has unique tool names', async () => {
    const names = canvasTools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('every tool has a non-empty description', async () => {
    for (const tool of canvasTools) {
      expect(typeof tool.description === 'string').toBe(true);
      expect((tool.description ?? '').trim().length).toBeGreaterThan(0);
    }
  });

  it('every tool has inputSchema.type equal to "object"', async () => {
    for (const tool of canvasTools) {
      expect(tool.inputSchema.type).toBe('object');
    }
  });

  it('every tool has required structure', async () => {
    for (const tool of canvasTools) {
      expect(tool).toEqual(
        expect.objectContaining({
          name: expect.any(String),
          description: expect.any(String),
          inputSchema: expect.objectContaining({
            type: 'object',
            properties: expect.any(Object),
          }),
        }),
      );
    }
  });

  // ── Tool names ───────────────────────────────────────────────────────

  it('includes canvas_engine_fingerprint', async () => {
    expect(canvasTools.find((t) => t.name === 'canvas_engine_fingerprint')).toBeDefined();
  });

  it('includes canvas_scene_dump', async () => {
    expect(canvasTools.find((t) => t.name === 'canvas_scene_dump')).toBeDefined();
  });

  it('includes canvas_pick_object_at_point', async () => {
    expect(canvasTools.find((t) => t.name === 'canvas_pick_object_at_point')).toBeDefined();
  });

  it('includes canvas_trace_click_handler', async () => {
    expect(canvasTools.find((t) => t.name === 'canvas_trace_click_handler')).toBeDefined();
  });

  // ── canvas_engine_fingerprint schema ─────────────────────────────────

  describe('canvas_engine_fingerprint', () => {
    const tool = canvasTools.find((t) => t.name === 'canvas_engine_fingerprint')!;

    it('has no required properties (query tool)', async () => {
      expect(tool.inputSchema.required).toBeUndefined();
    });

    it('declares optional canvasId and preserves it through buildZodShape', () => {
      const prop = tool.inputSchema.properties!.canvasId as Record<string, unknown>;
      expect(prop.type).toBe('string');
      const parsed = z.object(buildZodShape(tool.inputSchema)).parse({ canvasId: 'game-canvas' });
      expect(parsed.canvasId).toBe('game-canvas');
    });
  });

  describe('skiaTools functional parameters', () => {
    it('skia_detect_renderer declares optional canvasId and preserves it through buildZodShape', () => {
      const tool = skiaTools.find((t) => t.name === 'skia_detect_renderer')!;
      const prop = tool.inputSchema.properties!.canvasId as Record<string, unknown>;
      expect(prop.type).toBe('string');
      const parsed = z.object(buildZodShape(tool.inputSchema)).parse({ canvasId: 'skia-canvas' });
      expect(parsed.canvasId).toBe('skia-canvas');
    });

    it('skia_extract_scene declares includeDrawCommands defaulting to true and preserves it through buildZodShape', () => {
      const tool = skiaTools.find((t) => t.name === 'skia_extract_scene')!;
      const prop = tool.inputSchema.properties!.includeDrawCommands as Record<string, unknown>;
      expect(prop.type).toBe('boolean');
      expect(prop.default).toBe(true);
      const parsed = z
        .object(buildZodShape(tool.inputSchema))
        .parse({ canvasId: 'skia-canvas', includeDrawCommands: false });
      expect(parsed.includeDrawCommands).toBe(false);
    });
  });

  // ── canvas_scene_dump schema ─────────────────────────────────────────

  describe('canvas_scene_dump', () => {
    const tool = canvasTools.find((t) => t.name === 'canvas_scene_dump')!;

    it('has canvasId as optional string', async () => {
      const prop = tool.inputSchema.properties!.canvasId as Record<string, unknown>;
      expect(prop.type).toBe('string');
      const required: string[] | undefined = tool.inputSchema.required;
      expect(required === undefined || !required.includes('canvasId')).toBe(true);
    });

    it('has maxDepth as optional number with default 20', async () => {
      const prop = tool.inputSchema.properties!.maxDepth as Record<string, unknown>;
      expect(prop.type).toBe('number');
      expect(prop.default).toBe(20);
    });

    it('has onlyInteractive as optional boolean with default false', async () => {
      const prop = tool.inputSchema.properties!.onlyInteractive as Record<string, unknown>;
      expect(prop.type).toBe('boolean');
      expect(prop.default).toBe(false);
    });

    it('has onlyVisible as optional boolean with default false', async () => {
      const prop = tool.inputSchema.properties!.onlyVisible as Record<string, unknown>;
      expect(prop.type).toBe('boolean');
      expect(prop.default).toBe(false);
    });
  });

  // ── canvas_pick_object_at_point schema ──────────────────────────────

  describe('canvas_pick_object_at_point', () => {
    const tool = canvasTools.find((t) => t.name === 'canvas_pick_object_at_point')!;

    it('requires x and y as numbers', async () => {
      expect(tool.inputSchema.required).toContain('x');
      expect(tool.inputSchema.required).toContain('y');

      const xProp = tool.inputSchema.properties!.x as Record<string, unknown>;
      const yProp = tool.inputSchema.properties!.y as Record<string, unknown>;
      expect(xProp.type).toBe('number');
      expect(yProp.type).toBe('number');
    });

    it('has canvasId as optional string', async () => {
      const prop = tool.inputSchema.properties!.canvasId as Record<string, unknown>;
      expect(prop.type).toBe('string');
      const required: string[] | undefined = tool.inputSchema.required;
      expect(required === undefined || !required.includes('canvasId')).toBe(true);
    });

    it('has highlight as optional boolean with default false', async () => {
      const prop = tool.inputSchema.properties!.highlight as Record<string, unknown>;
      expect(prop.type).toBe('boolean');
      expect(prop.default).toBe(false);
    });
  });

  // ── canvas_trace_click_handler schema ───────────────────────────────────

  describe('canvas_trace_click_handler', () => {
    const tool = canvasTools.find((t) => t.name === 'canvas_trace_click_handler')!;

    it('requires x and y as numbers', async () => {
      expect(tool.inputSchema.required).toContain('x');
      expect(tool.inputSchema.required).toContain('y');

      const xProp = tool.inputSchema.properties!.x as Record<string, unknown>;
      const yProp = tool.inputSchema.properties!.y as Record<string, unknown>;
      expect(xProp.type).toBe('number');
      expect(yProp.type).toBe('number');
    });

    it('has canvasId as optional string', async () => {
      const prop = tool.inputSchema.properties!.canvasId as Record<string, unknown>;
      expect(prop.type).toBe('string');
      const required: string[] | undefined = tool.inputSchema.required;
      expect(required === undefined || !required.includes('canvasId')).toBe(true);
    });

    it('has breakpointType as optional enum with default "click"', async () => {
      const prop = tool.inputSchema.properties!.breakpointType as Record<string, unknown>;
      expect(prop.type).toBe('string');
      expect(prop.enum).toEqual(['click', 'mousedown', 'pointerdown']);
      expect(prop.default).toBe('click');
    });

    it('has maxFrames as optional number with default 50', async () => {
      const prop = tool.inputSchema.properties!.maxFrames as Record<string, unknown>;
      expect(prop.type).toBe('number');
      expect(prop.default).toBe(50);
    });
  });
});
