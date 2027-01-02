/**
 * The single opt-in gate for tools that write to another process.
 *
 * Four copies of this check existed before: two in the memory domain, one in
 * the process domain, and one added by a review fix. Centralising it keeps the
 * error message and the gated-tool list from drifting apart again — the drift
 * is what let four write paths stay ungated through two review rounds.
 *
 * Not every cross-process mutation belongs here. The gate covers writes that
 * change the target's memory or code: patching, software breakpoints,
 * injecting, freezing, remote allocation, and speedhack timer hooks.
 * Read-only inspection (scan, dump, PE headers, integrity check) and hardware
 * debugger breakpoints, which only update debug registers, stay ungated.
 */

import { readEnvString } from '@src/config/environment';

export const INJECTION_ENV_GATE = 'JSHOOK_INJECTION_ENABLE';

export function assertInjectionEnabled(toolName: string): void {
  if (readEnvString(INJECTION_ENV_GATE, '') !== '1') {
    throw new Error(
      `${toolName} writes to another process and requires ${INJECTION_ENV_GATE}=1. ` +
        `Set it in your MCP client config env block or .env to enable cross-process memory tools.`,
    );
  }
}
