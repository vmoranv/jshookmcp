/**
 * Generic CDP gateway — allowlisted escape hatch over every protocol domain.
 */

import { ToolError } from '@errors/ToolError';
import { DESTRUCTIVE_CDP_METHODS, RAW_CDP_DOMAINS, READ_ONLY_CDP_METHODS } from '../cdp-allowlist';
import {
  argBool,
  argNumber,
  argObject,
  argStringRequired,
} from '@server/domains/shared/parse-args';
import { handleSafe, R } from '@server/domains/shared/ResponseBuilder';
import { logger } from '@utils/logger';
import type { DevtoolsContext } from '../cdp';
import { withSession } from '../cdp';
import type { ToolResponse } from '@server/types';

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, method: string): Promise<T> {
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    reject(new ToolError('TIMEOUT', `CDP ${method} timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

export async function handleDevtoolsCdpSend(
  ctx: DevtoolsContext,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  return handleSafe(async () => {
    const method = argStringRequired(args, 'method').trim();
    if (!/^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/.test(method)) {
      throw new ToolError('VALIDATION', `Invalid CDP method "${method}". Use "Domain.method".`);
    }
    const allowDestructive = argBool(args, 'allowDestructive', false);
    const timeoutMs = argNumber(args, 'timeoutMs', 15000);
    const params = argObject(args, 'params') ?? {};

    const domain = method.slice(0, method.indexOf('.'));
    const readOnly = READ_ONLY_CDP_METHODS.has(method);
    // HeapProfiler and Runtime are raw-passthrough domains: every method is
    // reachable, but anything not explicitly read-only is gated as destructive.
    const destructive =
      DESTRUCTIVE_CDP_METHODS.has(method) || (!readOnly && RAW_CDP_DOMAINS.has(domain));
    if (!readOnly && !destructive) {
      throw new ToolError(
        'PERMISSION',
        `CDP method "${method}" is not on the gateway allowlist. ` +
          'Use a dedicated tool for this capability, or add the method to ' +
          'src/server/domains/devtools/cdp-allowlist.ts after review.',
        { details: { method } },
      );
    }
    if (destructive && !allowDestructive) {
      throw new ToolError(
        'PERMISSION',
        `CDP method "${method}" changes state. Re-run with allowDestructive=true to confirm.`,
        { details: { method } },
      );
    }

    const result = await withSession(ctx.deps, async (session) =>
      withTimeout(session.send(method, params), timeoutMs, method),
    );

    if (destructive) {
      logger.warn(`devtools_cdp_send executed destructive CDP method ${method}`);
    }

    return R.ok()
      .set('method', method)
      .set('domain', domain)
      .set('destructive', destructive)
      .set('result', result === undefined ? null : result)
      .json();
  });
}
