import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

export const gatewayToolDefinitions: Tool[] = [
  tool('devtools_cdp_protocol', (t) =>
    t
      .desc(
        'Inspect the exact CDP schema exposed by the active browser. Without domain, return supported ' +
          'domains and command/event names. With domain, return that domain’s complete live definition, ' +
          'including parameters, return values, events, and types. Uses the browser /json/protocol endpoint.',
      )
      .string('domain', 'Optional CDP domain name, for example "Network" or "Runtime"')
      .readOnly(),
  ),
  tool('devtools_cdp_send', (t) =>
    t
      .desc(
        'Send a raw Chrome DevTools Protocol command to the active page and return the result. ' +
          'This is the escape hatch for CDP domains the dedicated tools do not wrap yet ' +
          '(Accessibility, CSS, DOMSnapshot, Storage, IndexedDB, LayerTree, Overlay, Media, ' +
          'WebAudio, SystemInfo, ...). Browser, Target, and SystemInfo commands use the ' +
          'browser target by default and reject page scope. Commands are allowlisted; read-only methods ' +
          'work by default, and state-changing methods require allowDestructive=true. `HeapProfiler.*` and ' +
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
      .prop('scope', {
        type: 'string',
        enum: ['page', 'browser'],
        description:
          'CDP target scope. Defaults to page, with browser scope inferred for Browser, Target, and SystemInfo commands.',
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
  tool('devtools_cdp_subscribe', (t) =>
    t
      .desc(
        'Collect raw CDP events from the active target for a bounded window and return them verbatim. ' +
          'This is the receive-side counterpart to devtools_cdp_send: use it to observe any protocol ' +
          'event the dedicated monitors do not surface. Most domains emit nothing until enabled, so ' +
          'pass enableMethod (e.g. "Network.enable") to turn the domain on for the window. ' +
          'Events are read-only — there is no destructive tier — but the window and buffer are capped.',
      )
      .array('events', { type: 'string' }, 'CDP event names, e.g. ["Network.requestWillBeSent"]')
      .string(
        'enableMethod',
        'Optional CDP command to run before collecting, e.g. "Network.enable"',
      )
      .number('durationMs', 'Collection window in milliseconds', {
        default: 3000,
        minimum: 50,
        maximum: 30000,
      })
      .number('limit', 'Maximum events to retain (extras are counted as dropped)', {
        default: 200,
        minimum: 1,
        maximum: 1000,
      })
      .prop('scope', {
        type: 'string',
        enum: ['page', 'browser'],
        description: 'CDP target scope (default: page).',
      })
      .required('events')
      .readOnly()
      .openWorld(),
  ),
];
