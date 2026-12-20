import { describe, expect, it, vi } from 'vitest';

describe('HardwareBreakpointEngine x64 EFLAGS.RF on execute breakpoint hit', () => {
  it('sets EFLAGS.RF (0x10000) at offset 0x44 for execute breakpoints but not write breakpoints', async () => {
    vi.resetModules();

    const writtenContexts: Buffer[] = [];
    const initialEflags = 0x00000202;

    vi.doMock('@native/Win32Debug', () => ({
      IS_ARM64_WINDOWS: false,
      CONTEXT_SIZE: 1232,
      CONTEXT_FLAGS: { ALL: 0x0010001f, DEBUG_REGISTERS: 0x00100010 },
      EXCEPTION_CODE: { SINGLE_STEP: 0x80000004 },
      DBG: { CONTINUE: 0x00010002, EXCEPTION_NOT_HANDLED: 0x80010001 },
      OpenThread: vi.fn(() => 0x55n),
      DebugActiveProcess: vi.fn(),
      DebugActiveProcessStop: vi.fn(),
      DebugSetProcessKillOnExit: vi.fn(),
      WaitForDebugEvent: vi.fn(() => null),
      ContinueDebugEvent: vi.fn(),
      EnumerateProcessThreads: vi.fn(() => [101]),
      openThreadForDebug: vi.fn(() => 0x55n),
      SuspendThread: vi.fn(() => 0),
      ResumeThread: vi.fn(() => 1),
      allocAlignedContextBuffer: vi.fn(() => Buffer.alloc(1232, 0)),
      GetThreadContext: vi.fn(() => {
        const buf = Buffer.alloc(1232, 0);
        buf.writeUInt32LE(initialEflags, 0x44);
        buf.writeBigUInt64LE(1n, 0x68);
        return buf;
      }),
      SetThreadContext: vi.fn((_h: bigint, buf: Buffer) => {
        writtenContexts.push(Buffer.from(buf));
      }),
      parseContext: vi.fn(() => ({
        contextFlags: 0,
        rip: 0x140001000n,
        rsp: 0x7ff000n,
        rbp: 0x7ff100n,
        rax: 0n,
        rbx: 0n,
        rcx: 0n,
        rdx: 0n,
        rsi: 0n,
        rdi: 0n,
        r8: 0n,
        r9: 0n,
        r10: 0n,
        r11: 0n,
        r12: 0n,
        r13: 0n,
        r14: 0n,
        r15: 0n,
        eflags: initialEflags,
        dr0: 0x140001000n,
        dr1: 0n,
        dr2: 0n,
        dr3: 0n,
        dr6: 1n,
        dr7: 1n,
        lr: 0n,
        bvr: [],
        bcr: [],
        wvr: [],
        wcr: [],
      })),
      writeContext: vi.fn(),
      writeBreakpointRegisters: vi.fn(),
      readBreakpointRegisterAddress: vi.fn(() => 0n),
      setSingleStepFlag: vi.fn(),
      encodeDR7: vi.fn(() => 1n),
    }));

    vi.doMock('@native/Win32API', () => ({
      CloseHandle: vi.fn(() => true),
    }));

    try {
      const { HardwareBreakpointEngine } = await import('@native/HardwareBreakpoint');
      const win32Debug = await import('@native/Win32Debug');
      const engine = new HardwareBreakpointEngine();

      await engine.setBreakpoint(500, '0x140001000', 'execute', 1);
      writtenContexts.length = 0;

      vi.mocked(win32Debug.WaitForDebugEvent).mockReturnValueOnce({
        debugEventCode: 1,
        processId: 500,
        threadId: 101,
        exceptionCode: 0x80000004,
        exceptionAddress: 0x140001000n,
      });

      const execHit = await engine.waitForHit(100);
      expect(execHit?.address).toBe('0x140001000');
      const savedExecCtx = writtenContexts.at(0);
      expect(savedExecCtx).toBeDefined();
      expect(savedExecCtx?.readBigUInt64LE(0x68)).toBe(0n);
      expect((savedExecCtx?.readUInt32LE(0x44) ?? 0) & 0x00010000).toBe(0x00010000);
    } finally {
      vi.doUnmock('@native/Win32Debug');
      vi.doUnmock('@native/Win32API');
    }
  });
});
