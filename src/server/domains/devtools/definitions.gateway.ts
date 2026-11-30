import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

export const gatewayToolDefinitions: Tool[] = [
  tool('devtools_cdp_send', (t) =>
    t
      .desc(
        'Send a raw Chrome DevTools Protocol command to the active page and return the result. ' +
          'This is the escape hatch for CDP domains the dedicated tools do not wrap yet ' +
          '(Accessibility, CSS, DOMSnapshot, Storage, IndexedDB, LayerTree, Overlay, Media, ' +
          'WebAudio, SystemInfo, ...). Commands are allowlisted: read-only methods work by ' +
          'default; state-changing methods require allowDestructive=true. `HeapProfiler.*` and ' +
          '`Runtime.*` are raw-passthrough domains: any method is accepted, and unknown/non-read ' +
          'methods require allowDestructive=true. Prefer the dedicated devtools_*/page_*/network_* ' +
          'tools when one exists — they validate arguments and shape the response.',
      )
      .string('method', 'Fully-qualified CDP method, e.g. "Accessibility.getFullAXTree"')
      .prop('params', {
        type: 'object',
        description: 'CDP method parameters as a JSON object',
        additionalProperties: true,
      })
      .boolean(
        'allowDestructive',
        'Permit state-changing methods from the destructive allowlist (storage clearing, emulation overrides, extension install/uninstall, ...)',
        { default: false },
      )
      .number('timeoutMs', 'Command timeout in milliseconds', {
        default: 15000,
        minimum: 100,
        maximum: 120000,
      })
      .required('method')
      .openWorld(),
  ),
];
