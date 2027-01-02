import type { JSONValue, Tool } from '@modelcontextprotocol/server';

const detectRendererProperties: Record<string, JSONValue> = {
  canvasId: {
    type: 'string',
    description: 'Optional canvas element ID to target for renderer detection.',
  },
};
const extractSceneProperties: Record<string, JSONValue> = {
  canvasId: {
    type: 'string',
    description: 'Optional canvas element ID to target for extraction.',
  },
  includeDrawCommands: {
    type: 'boolean',
    default: true,
    description: 'Include captured draw commands in the extracted scene tree.',
  },
};
const correlateProperties: Record<string, JSONValue> = {
  canvasId: {
    type: 'string',
    description: 'Optional canvas element ID to target for correlation.',
  },
  skiaNodeIds: {
    type: 'array',
    items: {
      type: 'string',
    },
    description: 'Optional list of Skia node identifiers to correlate.',
  },
};

export const skiaTools: Tool[] = [
  {
    name: 'skia_detect_renderer',
    description: 'Detect the active Skia renderer backend from the current page context.',
    inputSchema: {
      type: 'object',
      properties: detectRendererProperties,
      required: [],
    },
  },
  {
    name: 'skia_extract_scene',
    description: 'Extract a lightweight Skia scene tree from the selected canvas.',
    inputSchema: {
      type: 'object',
      properties: extractSceneProperties,
      required: [],
    },
  },
  {
    name: 'skia_correlate_objects',
    description: 'Correlate requested Skia node identifiers with the extracted scene tree.',
    inputSchema: {
      type: 'object',
      properties: correlateProperties,
      required: [],
    },
  },
];
