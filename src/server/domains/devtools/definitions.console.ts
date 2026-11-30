import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

export const consoleToolDefinitions: Tool[] = [
  tool('devtools_get_console_message', (t) =>
    t
      .desc(
        'Fetch one captured console message by id. Ids come from console_get_logs and are assigned ' +
          'when a message is captured; console monitoring must have been enabled with ' +
          'console_monitor first.',
      )
      .string('id', 'Stable console message id from console_get_logs, for example "msg-3".')
      .boolean('includeArgs', 'Include the evaluated argument values captured with the message.', {
        default: false,
      })
      .boolean('includeStackTrace', 'Include the captured stack trace frames.', { default: false })
      .required('id')
      .readOnly(),
  ),
];
