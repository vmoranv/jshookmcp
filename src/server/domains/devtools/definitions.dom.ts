import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

/**
 * DOM deep-inspection tools: full-page DOM snapshots and per-node event
 * listener enumeration. Both are read-only CDP surfaces (DOMSnapshot /
 * DOMDebugger) that reverse-engineering workflows hit constantly — "what does
 * this page actually contain" and "what is this control wired to".
 */
export const domToolDefinitions: Tool[] = [
  tool('devtools_dom_snapshot', (t) =>
    t
      .desc(
        'Capture a serialized DOM snapshot of the active page via DOMSnapshot.captureSnapshot: ' +
          'the full document tree with computed styles (whitelist), layout boxes, and paint ' +
          'order. Much heavier than devtools_snapshot (accessibility tree) — use it when you ' +
          'need style/layout truth per node rather than interaction targets. Large snapshots ' +
          'are offloaded to disk by the response pipeline automatically.',
      )
      .array(
        'computedStyles',
        { type: 'string' },
        'Explicit style-property whitelist to embed per node (e.g. ["display", "position", "visibility"]). Omit for none.',
      )
      .boolean('includePaintOrder', 'Include paint-order indices per node.', { default: false })
      .boolean('includeDOMRects', 'Include client and scroll DOM rects per node.', {
        default: false,
      })
      .readOnly()
      .openWorld(),
  ),
  tool('devtools_get_event_listeners', (t) =>
    t
      .desc(
        'Enumerate the event listeners attached to a DOM node via DOMDebugger.getEventListeners: ' +
          'listener type, capture/inline flags, and the handler function object, including ' +
          '[[FunctionLocation]] — scriptId + line/column — under includeLocation. ' +
          'includeHandlerSource additionally evaluates the handler function source so you can ' +
          'read the listener body without opening DevTools. Address the node by accessibility uid (from ' +
          'devtools_snapshot), backendNodeId, or CSS selector.',
      )
      .string('uid', 'Accessibility uid from the latest devtools_snapshot.')
      .integer('backendNodeId', 'Backend node id of the target node.', { minimum: 1 })
      .string('selector', 'CSS selector resolved against the document root.')
      .number('depth', 'How many levels of subtree listeners to include (DOMDebugger depth).')
      .boolean('pierce', 'Include listeners inside shadow trees / iframes.', { default: false })
      .boolean(
        'includeLocation',
        'Resolve handler [[FunctionLocation]] for up to detailLimit listeners (default 20, maximum 100).',
        {
          default: false,
        },
      )
      .boolean(
        'includeHandlerSource',
        'Return handler source for up to detailLimit listeners (default 20, maximum 100).',
        { default: false },
      )
      .integer('detailLimit', 'Maximum listeners to enrich with location or source details.', {
        minimum: 0,
        maximum: 100,
        default: 20,
      })
      .readOnly()
      .openWorld(),
  ),
];
