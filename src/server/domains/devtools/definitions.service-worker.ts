import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

/** Service-worker / dedicated-worker targeting tool definitions. */
export const serviceWorkerToolDefinitions: Tool[] = [
  tool('devtools_service_workers', (t) =>
    t
      .desc(
        'Inspect extension and page service workers (and, with "includeWorkers", dedicated ' +
          'workers) as independent CDP targets. Action "list" returns stable ids ("sw-1", ' +
          '"sw-2", …) with target id, type, url and title. "attach" opens the worker session ' +
          'and starts buffering console and network activity (up to 500 entries each); ' +
          '"console" and "network" read those buffers; "evaluate" runs an expression in the ' +
          'worker global scope; "detach" stops buffering while keeping the id and history. ' +
          'A worker id is required for every action except "list".',
      )
      .enum(
        'action',
        ['list', 'console', 'network', 'evaluate', 'attach', 'detach'],
        'Operation to perform. "list" needs no other arguments; all other actions require ' +
          '"serviceWorkerId".',
      )
      .string(
        'serviceWorkerId',
        'Stable worker id from action "list", for example "sw-1". Required for every action ' +
          'except "list".',
      )
      .boolean(
        'includeWorkers',
        'Also list dedicated workers, not only service workers. Only used by action "list".',
        { default: false },
      )
      .string(
        'expression',
        'Expression evaluated in the worker global scope. Provide exactly one of ' +
          '"expression", "function", or "sourcePath".',
      )
      .string(
        'function',
        'JavaScript function expression invoked with no arguments in the worker, e.g. ' +
          '"() => self.location.href". Provide exactly one of "expression", "function", or ' +
          '"sourcePath".',
      )
      .string(
        'sourcePath',
        'Path to a JavaScript file on the MCP server holding a function expression invoked ' +
          'with no arguments in the worker (max 2 MiB). Relative paths resolve from the ' +
          'current working directory.',
      )
      .number(
        'timeoutMs',
        'Maximum time to wait for the evaluated promise, in milliseconds. Only used by ' +
          'action "evaluate".',
        { minimum: 1 },
      )
      .number(
        'limit',
        'Maximum number of buffered entries to return, newest last. Defaults to 100 and is ' +
          'capped at 500. Used by "console" and "network".',
        { minimum: 1, maximum: 500 },
      )
      .array(
        'types',
        { type: 'string' },
        'Only return console entries whose type is one of these values, e.g. "log", "error", ' +
          '"exception". Used by action "console".',
      )
      .string(
        'url',
        'Only return network entries whose URL contains this substring. Used by action "network".',
      )
      .string(
        'filePath',
        'Path to write the JSON evaluation result to. When omitted the result is returned ' +
          'inline. Used by action "evaluate".',
      )
      .required('action')
      .destructive()
      .openWorld(),
  ),
];
