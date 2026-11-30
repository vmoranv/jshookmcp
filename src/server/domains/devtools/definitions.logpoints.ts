import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

/** Debugger logpoint and screenshot tool definitions. */
export const logpointTools: Tool[] = [
  tool('devtools_set_logpoints', (t) =>
    t
      .desc(
        'Install non-pausing console logpoints on the active page. Each logpoint logs an expression ' +
          'at a script location via a Debugger breakpoint condition that always resumes execution. ' +
          'The call replaces every logpoint previously installed by this tool on the page; pass an ' +
          'empty array to remove them without installing new ones. Individual entries that fail ' +
          'are reported without discarding the ones that applied.',
      )
      .array(
        'logpoints',
        {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Exact URL of the script to instrument.' },
            urlRegex: {
              type: 'string',
              description: 'Regex matched against script URLs. Provide instead of `url`.',
            },
            lineNumber: { type: 'number', description: '1-based line number in the script.' },
            columnNumber: {
              type: 'number',
              description: 'Optional 1-based column number in the script.',
            },
            expression: {
              type: 'string',
              description: 'Expression evaluated and passed to console.log on every hit.',
            },
          },
          required: ['lineNumber', 'expression'],
        },
        'Logpoints to install. Exactly one of url/urlRegex per entry; empty array clears.',
      )
      .required('logpoints')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_screenshot', (t) =>
    t
      .desc(
        'Capture the active page as a PNG or JPEG image artifact. Target an accessibility node by ' +
          'uid, the full scrollable page, or the current viewport (default). Returns the artifact ' +
          'path plus the captured pixel dimensions. Requires an active page.',
      )
      .string('uid', 'Accessibility uid from devtools_snapshot. Captures only that node.')
      .boolean('fullPage', 'Capture the full scrollable page instead of the viewport.', {
        default: false,
      })
      .enum('format', ['png', 'jpeg'], 'Image format', { default: 'png' })
      .number('quality', 'JPEG quality (0-100). Ignored for PNG.', { minimum: 0, maximum: 100 })
      .readOnly()
      .openWorld(),
  ),
];
