/**
 * Tests for process_suspend / process_resume MCP handlers.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  suspendProcess: vi.fn(),
  resumeProcess: vi.fn(),
}));

vi.mock('@modules/process/memory/scanner', () => ({
  suspendProcess: (...args: unknown[]) => state.suspendProcess(...args),
  resumeProcess: (...args: unknown[]) => state.resumeProcess(...args),
}));

vi.mock('@utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { ProcessSuspendHandlers } from '@server/domains/process/handlers/process-suspend';

describe('ProcessSuspendHandlers', () => {
  let handlers: ProcessSuspendHandlers;

  beforeEach(() => {
    vi.clearAllMocks();
    handlers = new ProcessSuspendHandlers();
  });

  describe('handleProcessSuspend', () => {
    it('returns success shape when suspendProcess resolves true', async () => {
      state.suspendProcess.mockResolvedValue(true);

      const result = await handlers.handleProcessSuspend({ pid: 1234 });

      expect(result).toEqual({
        success: true,
        pid: 1234,
        suspended: true,
        platform: expect.any(String),
        message: 'Suspended process 1234',
      });
      expect(state.suspendProcess).toHaveBeenCalledWith(expect.any(String), 1234);
    });

    it('returns success=false message when suspendProcess resolves false', async () => {
      state.suspendProcess.mockResolvedValue(false);

      const result = await handlers.handleProcessSuspend({ pid: 1234 });

      // Fail-secure (CWE-636): `success` mirrors the OUTCOME, not the attempt.
      // A caller reading `success` must not conclude the process was frozen
      // when the primitive reported no effect.
      expect(result).toMatchObject({
        success: false,
        pid: 1234,
        suspended: false,
      });
      expect(String((result as { message: string }).message)).toContain('Failed to suspend');
    });

    it('rejects pid <= 0 with error shape', async () => {
      const result = await handlers.handleProcessSuspend({ pid: 0 });

      expect(result).toEqual({ success: false, error: 'pid must be a positive integer' });
      expect(state.suspendProcess).not.toHaveBeenCalled();
    });

    it('rejects missing pid with error shape', async () => {
      const result = await handlers.handleProcessSuspend({});

      expect(result).toEqual({ success: false, error: 'pid must be a positive integer' });
      expect(state.suspendProcess).not.toHaveBeenCalled();
    });

    it.each([
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
      ['NaN', Number.NaN],
      ['1.5', 1.5],
      ['-1', -1],
      ['0', 0],
    ])('rejects a non-integer / non-positive pid (%s) without suspending', async (_label, pid) => {
      const result = await handlers.handleProcessSuspend({ pid });

      expect(result).toEqual({ success: false, error: 'pid must be a positive integer' });
      expect(state.suspendProcess).not.toHaveBeenCalled();
    });

    it('attempts the operation for a valid positive integer pid', async () => {
      state.suspendProcess.mockResolvedValue(true);

      await handlers.handleProcessSuspend({ pid: 4321 });

      expect(state.suspendProcess).toHaveBeenCalledWith(expect.any(String), 4321);
    });

    it('does not report unqualified success when the suspend primitive returns false', async () => {
      state.suspendProcess.mockResolvedValue(false);

      const result = (await handlers.handleProcessSuspend({ pid: 1234 })) as {
        success: boolean;
        suspended: boolean;
      };

      // A caller must be able to tell "the tool ran" from "the process is
      // actually suspended": an unqualified `success: true` with
      // `suspended: false` reads as a successful suspension.
      expect(result.suspended).toBe(false);
      expect(result.success).toBe(false);
    });

    it('returns error shape when suspendProcess throws', async () => {
      state.suspendProcess.mockRejectedValue(new Error('boom'));

      const result = await handlers.handleProcessSuspend({ pid: 1234 });

      expect(result).toMatchObject({ success: false, pid: 1234 });
      expect(String((result as { error: string }).error)).toContain('boom');
    });
  });

  describe('handleProcessResume', () => {
    it('returns success shape when resumeProcess resolves true', async () => {
      state.resumeProcess.mockResolvedValue(true);

      const result = await handlers.handleProcessResume({ pid: 1234 });

      expect(result).toEqual({
        success: true,
        pid: 1234,
        resumed: true,
        platform: expect.any(String),
      });
      expect(state.resumeProcess).toHaveBeenCalledWith(expect.any(String), 1234);
    });

    it('reports resumed:false with an explanatory message when the primitive fails', async () => {
      state.resumeProcess.mockResolvedValue(false);

      const result = (await handlers.handleProcessResume({ pid: 1234 })) as {
        success: boolean;
        resumed: boolean;
        message?: string;
      };

      // Fail-secure (CWE-636): `success` mirrors the OUTCOME, not the attempt.
      expect(result.success).toBe(false);
      expect(result.resumed).toBe(false);
      expect(String(result.message)).toContain('Failed to resume process 1234');
    });

    it('rejects pid <= 0 with error shape', async () => {
      const result = await handlers.handleProcessResume({ pid: -1 });

      expect(result).toEqual({ success: false, error: 'pid must be a positive integer' });
      expect(state.resumeProcess).not.toHaveBeenCalled();
    });

    it('rejects missing pid with error shape', async () => {
      const result = await handlers.handleProcessResume({});

      expect(result).toEqual({ success: false, error: 'pid must be a positive integer' });
      expect(state.resumeProcess).not.toHaveBeenCalled();
    });

    it.each([
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
      ['NaN', Number.NaN],
      ['1.5', 1.5],
      ['-1', -1],
      ['0', 0],
    ])('rejects a non-integer / non-positive pid (%s) without resuming', async (_label, pid) => {
      const result = await handlers.handleProcessResume({ pid });

      expect(result).toEqual({ success: false, error: 'pid must be a positive integer' });
      expect(state.resumeProcess).not.toHaveBeenCalled();
    });

    it('attempts the operation for a valid positive integer pid', async () => {
      state.resumeProcess.mockResolvedValue(true);

      await handlers.handleProcessResume({ pid: 4321 });

      expect(state.resumeProcess).toHaveBeenCalledWith(expect.any(String), 4321);
    });

    it('does not report unqualified success when the resume primitive returns false', async () => {
      state.resumeProcess.mockResolvedValue(false);

      const result = (await handlers.handleProcessResume({ pid: 1234 })) as {
        success: boolean;
        resumed: boolean;
      };

      // Same fail-open guard as suspend: `success` must not be true while
      // `resumed` is false.
      expect(result.resumed).toBe(false);
      expect(result.success).toBe(false);
    });

    it('returns error shape when resumeProcess throws', async () => {
      state.resumeProcess.mockRejectedValue(new Error('resume boom'));

      const result = await handlers.handleProcessResume({ pid: 1234 });

      expect(result).toMatchObject({ success: false, pid: 1234 });
      expect(String((result as { error: string }).error)).toContain('resume boom');
    });
  });

  describe('platform resolution', () => {
    it('uses platformValue from processMgmt when provided', async () => {
      state.suspendProcess.mockResolvedValue(true);
      const fakeProcessMgmt = {
        platformValue: 'linux',
      } as unknown as ConstructorParameters<typeof ProcessSuspendHandlers>[0];

      const localHandlers = new ProcessSuspendHandlers(fakeProcessMgmt);
      const result = await localHandlers.handleProcessSuspend({ pid: 777 });

      expect((result as { platform: string }).platform).toBe('linux');
      expect(state.suspendProcess).toHaveBeenCalledWith('linux', 777);
    });
  });
});
