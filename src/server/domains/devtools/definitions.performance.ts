import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

export const performanceToolDefinitions: Tool[] = [
  tool('devtools_performance_insight', (t) =>
    t
      .desc(
        'Summarize a saved Chrome trace into deterministic insights: long tasks, layout shifts, ' +
          'render-blocking and third-party resources, cache hit ratio, LCP phases, and DOM size. ' +
          'Pass traceEvents inline, or tracePath for a JSON trace under the project root or system ' +
          'temp directory; tracePath takes precedence when both are present.',
      )
      .string(
        'tracePath',
        'Trace JSON path, relative to the project root or absolute within allowed output roots',
      )
      .array(
        'traceEvents',
        { type: 'object' },
        'Inline trace events as an alternative to tracePath',
      )
      .array('insights', { type: 'string' }, 'Restrict the response to these insight ids')
      .number('topN', 'Maximum entries per ranked list', {
        default: 10,
        minimum: 1,
        maximum: 100,
      })
      .readOnly(),
  ),
  tool('devtools_lighthouse_audit', (t) =>
    t
      .desc(
        'Run a Lighthouse audit against an http(s) URL in a separate headless Chrome instance and ' +
          'save the JSON report under artifacts/reports. Requires the optional lighthouse and ' +
          'chrome-launcher packages; the audit does not touch the active browser page.',
      )
      .string('url', 'http or https URL to audit')
      .array(
        'categories',
        {
          type: 'string',
          enum: ['performance', 'accessibility', 'best-practices', 'seo', 'pwa'],
        },
        "Lighthouse categories to run (default ['performance'])",
      )
      .enum('formFactor', ['mobile', 'desktop'], 'Emulated device form factor', {
        default: 'mobile',
      })
      .string('outputDir', 'Report directory under the project root (default artifacts/reports)')
      .number('timeoutMs', 'Overall audit budget in milliseconds', {
        default: 120000,
        minimum: 1000,
        maximum: 600000,
      })
      .required('url')
      .destructive()
      .openWorld(),
  ),
];
