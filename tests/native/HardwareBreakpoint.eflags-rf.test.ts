import { describe, expect, it, vi } from 'vitest';

const X64_EFLAGS_OFFSET = 0x44;
const X64_DR6_OFFSET = 0x68;
const X64_EFLAGS_RF = 0x00010000;

async function setupMockedEngine(initialEflags: number) {
  vi.resetModules();

  const writtenContexts: Buffer[] = [];
  let currentDr6 = 1n;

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
      buf.writeUInt32LE(initialEflags, X64_EFLAGS_OFFSET);
      buf.writeBigUInt64LE(currentDr6, X64_DR6_OFFSET);
      return buf;
    }),
    SetThreadContext: vi.fn((_h: bigint, buf: Buffer) => {
      writtenContexts.push(Buffer.from(buf));
    }),
    parseContext: vi.fn((buf: Buffer) => ({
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
      eflags: buf.readUInt32LE(X64_EFLAGS_OFFSET),
      dr0: 0x140001000n,
      dr1: 0x140002000n,
      dr2: 0n,
      dr3: 0n,
      dr6: buf.readBigUInt64LE(X64_DR6_OFFSET),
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

  const { HardwareBreakpointEngine } = await import('@native/HardwareBreakpoint');
  const win32Debug = await import('@native/Win32Debug');

  return {
    engine: new HardwareBreakpointEngine(),
    win32Debug,
    writtenContexts,
    setDr6: (value: bigint) => {
      currentDr6 = value;
    },
    cleanup: () => {
      vi.doUnmock('@native/Win32Debug');
      vi.doUnmock('@native/Win32API');
    },
  };
}

describe('HardwareBreakpointEngine x64 EFLAGS.RF on execute breakpoint hit', () => {
  it('sets EFLAGS.RF (0x10000) at offset 0x44 for execute breakpoints while preserving original flags', async () => {
    const initialEflags = 0x00000202;
    const { engine, win32Debug, writtenContexts, setDr6, cleanup } =
      await setupMockedEngine(initialEflags);

    try {
      await engine.setBreakpoint(500, '0x140001000', 'execute', 1);
      writtenContexts.length = 0;
      setDr6(1n);

      vi.mocked(win32Debug.WaitForDebugEvent).mockReturnValueOnce({
        debugEventCode: 1,
        processId: 500,
        threadId: 101,
        exceptionCode: 0x80000004,
        exceptionAddress: 0x140001000n,
      });

      const execHit = await engine.waitForHit(100);
      expect(execHit?.address).toBe('0x140001000');
      expect(execHit?.accessType).toBe('execute');
      expect(writtenContexts).toHaveLength(1);
      const savedExecCtx = writtenContexts.at(0);
      expect(savedExecCtx?.readBigUInt64LE(X64_DR6_OFFSET)).toBe(0n);
      expect(savedExecCtx?.readUInt32LE(X64_EFLAGS_OFFSET)).toBe(initialEflags | X64_EFLAGS_RF);
    } finally {
      cleanup();
    }
  });

  it('does not modify original EFLAGS on data-write hardware breakpoint hits', async () => {
    const initialEflags = 0x00000246;
    const { engine, win32Debug, writtenContexts, setDr6, cleanup } =
      await setupMockedEngine(initialEflags);

    try {
      await engine.setBreakpoint(500, '0x140002000', 'write', 4);
      writtenContexts.length = 0;
      setDr6(1n);

      vi.mocked(win32Debug.WaitForDebugEvent).mockReturnValueOnce({
        debugEventCode: 1,
        processId: 500,
        threadId: 101,
        exceptionCode: 0x80000004,
        exceptionAddress: 0x140001000n,
      });

      const writeHit = await engine.waitForHit(100);
      expect(writeHit?.address).toBe('0x140002000');
      expect(writeHit?.accessType).toBe('write');
      expect(writtenContexts).toHaveLength(1);
      const savedWriteCtx = writtenContexts.at(0);
      expect(savedWriteCtx?.readBigUInt64LE(X64_DR6_OFFSET)).toBe(0n);
      expect(savedWriteCtx?.readUInt32LE(X64_EFLAGS_OFFSET)).toBe(initialEflags);
      expect((savedWriteCtx?.readUInt32LE(X64_EFLAGS_OFFSET) ?? 0) & X64_EFLAGS_RF).toBe(0);
    } finally {
      cleanup();
    }
  });

  it('queues all matching hits when multiple execute breakpoints trigger simultaneously in DR6', async () => {
    const initialEflags = 0x00000202;
    const { engine, win32Debug, writtenContexts, setDr6, cleanup } =
      await setupMockedEngine(initialEflags);

    try {
      const bp0 = await engine.setBreakpoint(500, '0x140001000', 'execute', 1);
      const bp1 = await engine.setBreakpoint(500, '0x140001000', 'execute', 1);
      writtenContexts.length = 0;
      setDr6(0b11n);

      vi.mocked(win32Debug.WaitForDebugEvent).mockReturnValueOnce({
        debugEventCode: 1,
        processId: 500,
        threadId: 101,
        exceptionCode: 0x80000004,
        exceptionAddress: 0x140001000n,
      });

      const firstHit = await engine.waitForHit(100);
      const secondHit = await engine.waitForHit(100);

      expect(firstHit?.breakpointId).toBe(bp0.id);
      expect(secondHit?.breakpointId).toBe(bp1.id);
      expect(writtenContexts).toHaveLength(1);
      expect(writtenContexts[0]?.readBigUInt64LE(X64_DR6_OFFSET)).toBe(0n);
      expect(writtenContexts[0]?.readUInt32LE(X64_EFLAGS_OFFSET)).toBe(
        initialEflags | X64_EFLAGS_RF,
      );
      expect(engine.listBreakpoints().map((b) => b.hitCount)).toEqual([1, 1]);
    } finally {
      cleanup();
    }
  });
});
