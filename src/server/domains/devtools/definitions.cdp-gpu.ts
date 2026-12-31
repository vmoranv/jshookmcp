import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

export const MAX_FEATURE_NAMES = 64;
export const MAX_FEATURE_NAME_LENGTH = 128;

export const gpuToolDefinitions: Tool[] = [
  tool('devtools_gpu_info', (t) =>
    t
      .desc(
        'Inspect browser GPU devices, graphics feature status, driver workarounds and video ' +
          'codec capabilities via CDP SystemInfo. Reports unavailable and truncated fields.',
      )
      .prop('featureNames', {
        type: 'array',
        maxItems: MAX_FEATURE_NAMES,
        items: { type: 'string', minLength: 1, maxLength: MAX_FEATURE_NAME_LENGTH },
        description:
          'Optional browser-specific feature names for individual SystemInfo.getFeatureState queries.',
        default: [],
      })
      .boolean(
        'includeFeatureState',
        'Query supplied feature names. An empty list skips this step.',
        {
          default: true,
        },
      )
      .boolean(
        'includeProcessInfo',
        'Include GPU process IDs and cumulative CPU time in seconds.',
        {
          default: true,
        },
      )
      .query(),
  ),
];
