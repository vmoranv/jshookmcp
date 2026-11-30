import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

/** Page-side JavaScript evaluation tool definitions. */
export const scriptToolDefinitions: Tool[] = [
  tool('devtools_evaluate_script', (t) =>
    t
      .desc(
        'Evaluate JavaScript in the active page. Provide exactly one source: the inline ' +
          '"function" body or "sourcePath" (a local file, max 2 MiB). With format "function" ' +
          '(default) the source is called as a function and "args" may pass accessible element ' +
          'uids as arguments; with format "script" the source is evaluated as a classic script ' +
          'and "args" is rejected. The returned value must be JSON-serializable; it is returned ' +
          'inline unless "filePath" is given, in which case the JSON result is written there. ' +
          'Dialogs opened by the page are handled according to "dialogAction" ("accept", ' +
          '"dismiss", or the text to type into window.prompt). After the action the tool waits ' +
          'for DOM mutations to settle when "waitForStableDom" is true. Set "serviceWorkerId" ' +
          'to evaluate inside a service worker instead; "args" is then rejected and the ' +
          'page-only dialog and DOM options are ignored.',
      )
      .string(
        'function',
        'Inline JavaScript source. Provide either this or sourcePath, but not both. The source ' +
          'is interpreted according to format, e.g. "() => document.title" or "(el) => el.innerText".',
      )
      .string(
        'sourcePath',
        'Absolute or relative path to a JavaScript file on the MCP server. Relative paths ' +
          'resolve from the current working directory. Provide either this or function, not both.',
      )
      .enum('format', ['function', 'script'], 'How to interpret the source', {
        default: 'function',
      })
      .array(
        'args',
        { type: 'string' },
        'Accessibility snapshot uids passed to the function as element arguments. ' +
          'Only valid with format "function".',
      )
      .string(
        'serviceWorkerId',
        'Stable service-worker id from devtools_service_workers action "list" (for example ' +
          '"sw-1"). When set, the source runs in that worker instead of the page; "args" is ' +
          'rejected and "dialogAction"/"waitForStableDom" are ignored.',
      )
      .string(
        'filePath',
        'Path to write the JSON result to. When omitted the result is returned inline.',
      )
      .string(
        'dialogAction',
        'Dialog handling while the script runs: "accept", "dismiss", or the text to type into ' +
          'window.prompt.',
        { default: 'accept' },
      )
      .boolean('waitForStableDom', 'Wait for DOM mutations to stop after the action', {
        default: true,
      })
      .destructive()
      .openWorld(),
  ),
];
