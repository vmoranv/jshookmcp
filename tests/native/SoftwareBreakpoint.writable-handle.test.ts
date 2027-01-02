import { describe, expect, it, vi } from 'vitest';

describe('SoftwareBreakpointEngine writable handle & finally ResumeThread', () => {
  it('opens process with writeAccess=true, toggles VirtualProtectEx + FlushInstructionCache, and resumes thread if GetThreadContext throws', async () => {
    vi.resetModules();
    const calls: string[] = [];
    let failGetContext = false;

    vi.doMock('@native/Win32API', () => ({
      openProcessForMemory: vi.fn((pid: number, writeAccess: boolean) => {
        calls.push(`openProcess:${pid}:${String(writeAccess)}`);
        return 0x900n;
      }),
      ReadProcessMemory: vi.fn(() => Buffer.from([0x55])),
      WriteProcessMemory: vi.fn(() => {
        calls.push('WriteProcessMemory');
        return 1;
      }),
      VirtualProtectEx: vi.fn((h: bigint, addr: bigint, sz: number, prot: number) => {
        void h;
        void addr;
        void sz;
        calls.push(`VirtualProtectEx:0x${prot.toString(16)}`);
        return { success: true, oldProtect: 0x20 };
      }),
      CloseHandle: vi.fn((h: bigint) => {
        calls.push(`CloseHandle:0x${h.toString(16)}`);
        return true;
      }),
      PAGE: { EXECUTE_READWRITE: 0x40 },
    }));

    vi.doMock('@native/Win32Debug', () => ({
      DebugActiveProcess: vi.fn(),
      DebugActiveProcessStop: vi.fn(),
      DebugSetProcessKillOnExit: vi.fn(),
      WaitForDebugEvent: vi.fn(() => null),
      ContinueDebugEvent: vi.fn(),
      FlushInstructionCache: vi.fn(() => {
        calls.push('FlushInstructionCache');
      }),
      openThreadForDebug: vi.fn(() => 0x777n),
      SuspendThread: vi.fn(() => {
        calls.push('SuspendThread');
        return 0;
      }),
      ResumeThread: vi.fn(() => {
        calls.push('ResumeThread');
        return 1;
      }),
      GetThreadContext: vi.fn(() => {
        if (failGetContext) {
          throw new Error('GetThreadContext failure');
        }
        return Buffer.alloc(1232);
      }),
      SetThreadContext: vi.fn(),
      parseContext: vi.fn(),
      writeContext: vi.fn(),
      setSingleStepFlag: vi.fn(),
      EXCEPTION_CODE: { BREAKPOINT: 0x80000003, SINGLE_STEP: 0x80000004 },
      DBG: { CONTINUE: 0x00010002 },
      CONTEXT_FLAGS: { ALL: 0x0010001f },
    }));

    try {
      const { SoftwareBreakpointEngine } = await import('@native/SoftwareBreakpoint');
      const win32Debug = await import('@native/Win32Debug');
      const engine = new SoftwareBreakpointEngine();

      await engine.setBreakpoint(321, '0x401000', 'execute', 1);
      expect(calls).toEqual([
        'openProcess:321:true',
        'VirtualProtectEx:0x40',
        'WriteProcessMemory',
        'FlushInstructionCache',
        'VirtualProtectEx:0x20',
        'CloseHandle:0x900',
      ]);

      calls.length = 0;
      failGetContext = true;
      vi.mocked(win32Debug.WaitForDebugEvent).mockReturnValueOnce({
        debugEventCode: 1,
        processId: 321,
        threadId: 88,
        exceptionCode: 0x80000003,
        exceptionAddress: 0x401000n,
      });

      await expect(engine.waitForHit(100)).rejects.toThrow('GetThreadContext failure');
      expect(calls).toEqual(['SuspendThread', 'ResumeThread', 'CloseHandle:0x777']);
    } finally {
      vi.doUnmock('@native/Win32API');
      vi.doUnmock('@native/Win32Debug');
    }
  });

  it('restores the original byte when FlushInstructionCache fails while setting a breakpoint', async () => {
    vi.resetModules();
    const calls: string[] = [];
    let flushCalls = 0;

    vi.doMock('@native/Win32API', () => ({
      openProcessForMemory: vi.fn((pid: number, writeAccess: boolean) => {
        calls.push('openProcess:' + pid + ':' + String(writeAccess));
        return 0x900n;
      }),
      ReadProcessMemory: vi.fn(() => Buffer.from([0x55])),
      WriteProcessMemory: vi.fn((_handle: bigint, _address: bigint, data: Buffer) => {
        calls.push('WriteProcessMemory:0x' + (data.at(0) ?? 0).toString(16));
        return 1;
      }),
      VirtualProtectEx: vi.fn(
        (_handle: bigint, _address: bigint, _size: number, protection: number) => {
          calls.push('VirtualProtectEx:0x' + protection.toString(16));
          return { success: true, oldProtect: 0x20 };
        },
      ),
      CloseHandle: vi.fn((handle: bigint) => {
        calls.push('CloseHandle:0x' + handle.toString(16));
        return true;
      }),
      PAGE: { EXECUTE_READWRITE: 0x40 },
    }));

    vi.doMock('@native/Win32Debug', () => ({
      DebugActiveProcess: vi.fn(),
      DebugActiveProcessStop: vi.fn(),
      DebugSetProcessKillOnExit: vi.fn(),
      WaitForDebugEvent: vi.fn(() => null),
      ContinueDebugEvent: vi.fn(),
      FlushInstructionCache: vi.fn(() => {
        flushCalls += 1;
        calls.push('FlushInstructionCache:' + flushCalls);
        if (flushCalls === 1) {
          throw new Error('FlushInstructionCache failure');
        }
      }),
      openThreadForDebug: vi.fn(() => 0x777n),
      SuspendThread: vi.fn(),
      ResumeThread: vi.fn(),
      GetThreadContext: vi.fn(),
      SetThreadContext: vi.fn(),
      parseContext: vi.fn(),
      writeContext: vi.fn(),
      setSingleStepFlag: vi.fn(),
      EXCEPTION_CODE: { BREAKPOINT: 0x80000003, SINGLE_STEP: 0x80000004 },
      DBG: { CONTINUE: 0x00010002 },
      CONTEXT_FLAGS: { ALL: 0x0010001f },
    }));

    try {
      const { SoftwareBreakpointEngine } = await import('@native/SoftwareBreakpoint');
      const engine = new SoftwareBreakpointEngine();

      await expect(engine.setBreakpoint(321, '0x401000', 'execute', 1)).rejects.toThrow(
        'FlushInstructionCache failure',
      );
      expect(calls).toEqual([
        'openProcess:321:true',
        'VirtualProtectEx:0x40',
        'WriteProcessMemory:0xcc',
        'FlushInstructionCache:1',
        'WriteProcessMemory:0x55',
        'FlushInstructionCache:2',
        'VirtualProtectEx:0x20',
        'CloseHandle:0x900',
      ]);
      expect(engine.listBreakpoints()).toEqual([]);
    } finally {
      vi.doUnmock('@native/Win32API');
      vi.doUnmock('@native/Win32Debug');
    }
  });
});
