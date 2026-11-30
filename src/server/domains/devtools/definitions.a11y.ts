/**
 * Accessibility snapshot and uid-addressed input tools.
 *
 * Snapshot uids are produced by `devtools_snapshot` and consumed by
 * click/fill/hover/drag; uids are scoped to the current page and replaced by
 * every new snapshot.
 */

import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

export const a11yToolDefinitions: Tool[] = [
  tool('devtools_snapshot', (t) =>
    t
      .desc(
        'Capture an accessibility-tree snapshot and assign every node a uid that the ' +
          'click/fill/hover/drag tools accept. Requires an open page and replaces the uid ' +
          'map from previous snapshots.',
      )
      .string('selector', 'CSS selector for a subtree snapshot; omit to snapshot the whole tree.')
      .boolean('interactiveOnly', 'Only return nodes with interactive roles.', { default: false })
      .number('maxNodes', 'Maximum number of nodes to return.', {
        default: 300,
        minimum: 1,
        maximum: 5000,
      })
      .boolean(
        'includeBox',
        'Attach layout boxes from DOM.getBoxModel (one CDP call per node, capped at 100).',
        { default: false },
      )
      .string(
        'filePath',
        'Also write the snapshot as text to this path (project root or temp dir). The inline ' +
          'nodes are still returned; filePath and sizeBytes are added.',
      )
      .readOnly()
      .openWorld(),
  ),
  tool('devtools_click', (t) =>
    t
      .desc(
        'Click an element addressed by an accessibility uid, or by viewport coordinates. ' +
          'When both are supplied the uid wins. Dispatches CDP mouse pressed/released events.',
      )
      .string('uid', 'Accessibility uid from the latest devtools_snapshot.')
      .number('x', 'Viewport x coordinate; use together with y when no uid is given.')
      .number('y', 'Viewport y coordinate; use together with x when no uid is given.')
      .boolean('dblClick', 'Send a double click instead of a single click.', { default: false })
      .enum('button', ['left', 'right', 'middle'], 'Mouse button to click.', { default: 'left' })
      .destructive()
      .openWorld(),
  ),
  tool('devtools_fill', (t) =>
    t
      .desc(
        'Set the value of an input, textarea, or select (option matched by value or text) or ' +
          'replace contenteditable text, addressed by uid. Dispatches input and change events; ' +
          'unsupported elements return ok=false instead of failing.',
      )
      .string('uid', 'Accessibility uid from the latest devtools_snapshot.')
      .string('value', 'Value to assign; select options are matched by value first, then text.')
      .required('uid', 'value')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_fill_form', (t) =>
    t
      .desc(
        'Fill several elements in one call, each addressed by an accessibility uid. ' +
          'Returns per-element results; a failing field does not abort the remaining fields.',
      )
      .array(
        'elements',
        {
          type: 'object',
          properties: {
            uid: { type: 'string', description: 'Accessibility uid from devtools_snapshot.' },
            value: { type: 'string', description: 'Value to assign to the element.' },
          },
          required: ['uid', 'value'],
        },
        'Non-empty list of {uid, value} pairs to fill.',
      )
      .required('elements')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_type_text', (t) =>
    t
      .desc(
        'Insert text into the currently focused element via CDP Input.insertText, so input ' +
          'events fire and framework state updates. Optionally press Enter, Tab, or Escape ' +
          'afterwards. Fails with PREREQUISITE when nothing editable is focused.',
      )
      .string('text', 'Text to insert into the focused element.')
      .enum('submitKey', ['Enter', 'Tab', 'Escape'], 'Key to press after inserting the text.')
      .required('text')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_upload_files', (t) =>
    t
      .desc(
        'Attach browser-local file paths to a file input addressed by an accessibility uid, ' +
          'via CDP DOM.setFileInputFiles. Paths are resolved by the browser, not the server; ' +
          'non-file-input nodes return a soft failure.',
      )
      .string('uid', 'Accessibility uid of a file input from the latest devtools_snapshot.')
      .array(
        'filePaths',
        { type: 'string' },
        'Non-empty list of file paths as the browser sees them (absolute paths).',
      )
      .required('uid', 'filePaths')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_hover', (t) =>
    t
      .desc(
        'Move the mouse pointer to the center of an element addressed by uid, which can ' +
          'reveal hover-only UI. Requires a uid from the latest snapshot.',
      )
      .string('uid', 'Accessibility uid from the latest devtools_snapshot.')
      .required('uid')
      .openWorld(),
  ),
  tool('devtools_drag', (t) =>
    t
      .desc(
        'Drag from one element to another, interpolating mouse moves between their centers ' +
          'while holding the left button. Both elements must come from the same snapshot.',
      )
      .string('fromUid', 'Accessibility uid of the drag start element.')
      .string('toUid', 'Accessibility uid of the drag end element.')
      .number('steps', 'Number of interpolated mouse-move events.', {
        default: 10,
        minimum: 1,
        maximum: 100,
      })
      .required('fromUid', 'toUid')
      .destructive()
      .openWorld(),
  ),
  tool('devtools_wait_for', (t) =>
    t
      .desc(
        'Poll the page until one of the given texts matches an element accessible name exactly ' +
          'or appears in the body text. Set visible to also require layout; the call fails with ' +
          'TIMEOUT when the deadline passes.',
      )
      .array('text', { type: 'string' }, 'Non-empty list of texts; case-sensitive.')
      .boolean('visible', 'Only count the text when the matching content is rendered.', {
        default: false,
      })
      .number('timeoutMs', 'Overall timeout in milliseconds.', {
        default: 10000,
        minimum: 1,
        maximum: 120000,
      })
      .number('pollMs', 'Delay between polls in milliseconds.', {
        default: 200,
        minimum: 1,
        maximum: 5000,
      })
      .required('text')
      .readOnly()
      .openWorld(),
  ),
  tool('devtools_close_page', (t) =>
    t
      .desc(
        'Close the active page, or one page target by its 0-based index in Target.getTargets ' +
          'order. Closing the active page ends the current tab and invalidates its snapshot uids.',
      )
      .number('pageId', '0-based index among open page targets; omit to close the active page.', {
        minimum: 0,
      })
      .destructive()
      .openWorld(),
  ),
];
