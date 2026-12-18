import { describe, expect, it, vi } from 'vitest';

vi.mock('@src/utils/concurrency', () => ({
  cpuLimit: vi.fn(async (fn: () => Promise<unknown> | unknown) => fn()),
}));

import { cpuLimit } from '@utils/concurrency';
import { ExecutionSandbox } from '@modules/security/ExecutionSandbox';

describe('ExecutionSandbox', () => {
  it('executes code and returns its primitive output', async () => {
    const result = await new ExecutionSandbox().execute({ code: '1 + 2' });

    expect(result).toMatchObject({ ok: true, output: 3, timedOut: false });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(cpuLimit).toHaveBeenCalledOnce();
  });

  it('does not expose Node process through the global constructor chain', async () => {
    const result = await new ExecutionSandbox().execute({
      code: 'this.constructor.constructor("return typeof process")()',
    });

    expect(result).toMatchObject({ ok: true, output: 'undefined', timedOut: false });
  });

  it('reports syntax and runtime failures without throwing', async () => {
    const syntaxResult = await new ExecutionSandbox().execute({ code: 'function {' });
    const runtimeResult = await new ExecutionSandbox().execute({ code: 'throw new Error("x")' });

    expect(syntaxResult).toMatchObject({ ok: false, timedOut: false });
    expect(runtimeResult).toMatchObject({ ok: false, timedOut: false });
    expect(runtimeResult.error).toContain('x');
  });

  it('enforces the guest execution timeout', async () => {
    const result = await new ExecutionSandbox().execute({ code: 'while (true) {}', timeoutMs: 25 });

    expect(result).toMatchObject({ ok: false, timedOut: true });
  });
});
