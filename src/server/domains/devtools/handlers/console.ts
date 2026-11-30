/**
 * `devtools_get_console_message`: resolve one captured console message by the
 * stable id that `console_get_logs` reports.
 *
 * The monitor that captures messages lives outside this domain, so the lookup
 * arrives through `DevtoolsDeps.getConsoleMessage`; its absence means console
 * monitoring was never enabled.
 */

import { ToolError } from '@errors/ToolError';
import { argBool, argStringRequired } from '@server/domains/shared/parse-args';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import type { ToolArgs, ToolResponse } from '@server/types';
import type { DevtoolsConsoleMessage, DevtoolsContext } from '../cdp';

function shapeMessage(
  message: DevtoolsConsoleMessage,
  includeArgs: boolean,
  includeStackTrace: boolean,
): Record<string, unknown> {
  return {
    id: message.id,
    type: message.type,
    text: message.text,
    timestamp: message.timestamp,
    ...(message.url !== undefined ? { url: message.url } : {}),
    ...(message.lineNumber !== undefined ? { lineNumber: message.lineNumber } : {}),
    ...(message.columnNumber !== undefined ? { columnNumber: message.columnNumber } : {}),
    ...(includeArgs && message.args !== undefined ? { args: message.args } : {}),
    ...(includeStackTrace && message.stackTrace !== undefined
      ? { stackTrace: message.stackTrace }
      : {}),
  };
}

export async function handleDevtoolsGetConsoleMessage(
  ctx: DevtoolsContext,
  args: ToolArgs,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const lookup = ctx.deps.getConsoleMessage;
    if (!lookup) {
      throw new ToolError(
        'PREREQUISITE',
        'Console monitoring is not available; enable it with console_monitor first.',
      );
    }
    const id = argStringRequired(args, 'id');
    const includeArgs = argBool(args, 'includeArgs', false);
    const includeStackTrace = argBool(args, 'includeStackTrace', false);
    const message = await lookup.call(ctx.deps, id);
    if (!message) {
      throw new ToolError(
        'NOT_FOUND',
        `No console message with id "${id}"; call console_get_logs to list current ids.`,
      );
    }
    return { message: shapeMessage(message, includeArgs, includeStackTrace) };
  });
}
