/**
 * Shared helpers for analysis handlers.
 */

import { MAX_ANALYSIS_CODE_BYTES } from '@src/constants';
import { ToolError } from '@errors/ToolError';
import type { ToolArgs } from '@server/types';

/**
 * Extract the `code` argument, returning `null` when absent, non-string, or blank.
 * The caller decides the error message, keeping the validation rule in one place.
 *
 * Over-cap input throws instead of returning `null`: the null contract means
 * "caller supplies the message" and callers would report it as a missing
 * argument. Rejecting here gives every analysis entry point the byte cap that
 * only `deobfuscation.ts` enforced before, so no handler can hand an
 * arbitrarily large string to Babel.
 */
export function requireCodeArg(args: ToolArgs): string | null {
  const code = args.code;
  if (typeof code !== 'string' || code.trim().length === 0) {
    return null;
  }
  if (Buffer.byteLength(code, 'utf8') > MAX_ANALYSIS_CODE_BYTES) {
    throw new ToolError(
      'VALIDATION',
      `code exceeds MAX_ANALYSIS_CODE_BYTES (${MAX_ANALYSIS_CODE_BYTES} bytes)`,
    );
  }
  return code;
}
