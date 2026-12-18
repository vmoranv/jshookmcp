/**
 * ManualMapInjector tests.
 *
 * Execution entrypoints fail closed before native process access.
 * Offline PE parsing remains covered with valid and malformed fixtures.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ManualMapInjector, parsePEFromBuffer } from '../../src/native/ManualMapInjector';

// ── Sample PE Data ──

/**
 * Build a minimal PE32+ DLL in a Buffer for testing parsePEFromBuffer.
 * This is a real valid PE structure with known header values.
 */
function buildMinimalPE64(): Buffer {
  // DOS header: 64 bytes
  const dosHeader = Buffer.alloc(64, 0);
  dosHeader.writeUInt16LE(0x5a4d, 0); // e_magic = MZ
  dosHeader.writeUInt32LE(0x80, 60); // e_lfanew = 128 (DOS header 64 + DOS stub 64)

  // DOS stub: 64 bytes (padding between DOS and NT headers)
  const dosStub = Buffer.alloc(64, 0);

  // NT headers start at offset 128 (0x80)
  // PE signature
  const peSig = Buffer.alloc(4, 0);
  peSig.writeUInt32LE(0x00004550, 0); // "PE\0\0"

  // File header: 20 bytes
  const fileHeader = Buffer.alloc(20, 0);
  fileHeader.writeUInt16LE(0x8664, 0); // Machine = x64
  fileHeader.writeUInt16LE(2, 2); // NumberOfSections = 2
  fileHeader.writeUInt16LE(0xf0, 16); // SizeOfOptionalHeader = 240 (PE32+)

  // Optional header: 240 bytes (PE32+)
  const optHeader = Buffer.alloc(240, 0);
  optHeader.writeUInt16LE(0x020b, 0); // Magic = PE32+
  optHeader.writeUInt32LE(0x1000, 16); // EntryPointRVA = 0x1000
  optHeader.writeBigUInt64LE(BigInt('0x180000000'), 24); // ImageBase
  optHeader.writeUInt32LE(0x3000, 56); // SizeOfImage = 3 pages
  optHeader.writeUInt32LE(0x400, 60); // SizeOfHeaders
  optHeader.writeUInt32LE(16, 108); // NumberOfRvaAndSizes
  // Data directories at offset 112: 16 * 8 = 128 bytes all zero

  // Section headers: 2 sections, each 40 bytes
  const sectionText = Buffer.alloc(40, 0);
  Buffer.from('.text\0\0\0').copy(sectionText, 0); // Name
  sectionText.writeUInt32LE(0x800, 8); // VirtualSize
  sectionText.writeUInt32LE(0x1000, 12); // VirtualAddress
  sectionText.writeUInt32LE(0x400, 16); // SizeOfRawData
  sectionText.writeUInt32LE(0x400, 20); // PointerToRawData
  sectionText.writeUInt32LE(0x60000020, 36); // Characteristics = CODE|EXECUTE|READ

  const sectionData = Buffer.alloc(40, 0);
  Buffer.from('.data\0\0\0').copy(sectionData, 0); // Name
  sectionData.writeUInt32LE(0x200, 8); // VirtualSize
  sectionData.writeUInt32LE(0x2000, 12); // VirtualAddress
  sectionData.writeUInt32LE(0x200, 16); // SizeOfRawData
  sectionData.writeUInt32LE(0x800, 20); // PointerToRawData
  sectionData.writeUInt32LE(0xc0000040, 36); // Characteristics = DATA|READ|WRITE

  return Buffer.concat([
    dosHeader,
    dosStub,
    peSig,
    fileHeader,
    optHeader,
    sectionText,
    sectionData,
  ]);
}

// ── Mock Helpers ──

const mockReadFileSync = vi.fn();
const mockOpenProcess = vi.fn();
const mockCloseHandle = vi.fn();
const mockReadProcessMemory = vi.fn();
const mockWriteProcessMemory = vi.fn();
const mockVirtualAllocEx = vi.fn();
const mockVirtualFreeEx = vi.fn();
const mockVirtualProtectEx = vi.fn();
const mockFlushInstructionCache = vi.fn();
const mockEnumProcessModules = vi.fn();
const mockGetModuleBaseName = vi.fn();
const mockGetModuleInformation = vi.fn();
const mockCreateRemoteThread = vi.fn();
const mockNtCreateThreadExSafe = vi.fn();
const mockEnumerateProcessThreads = vi.fn();
const mockOpenThread = vi.fn();
const mockSuspendThread = vi.fn();
const mockResumeThread = vi.fn();
const mockGetThreadContext = vi.fn();
const mockSetThreadContext = vi.fn();

// Default mock returns
const DEFAULT_ALLOC_BASE = BigInt('0x1A00000000');

function setupDefaultMocks(): void {
  mockReadFileSync.mockReturnValue(buildMinimalPE64());
  mockOpenProcess.mockReturnValue(BigInt('0x1000'));
  mockCloseHandle.mockReturnValue(true);
  mockVirtualAllocEx.mockReturnValue(DEFAULT_ALLOC_BASE);
  mockVirtualFreeEx.mockReturnValue(true);
  mockVirtualProtectEx.mockReturnValue({ success: true, oldProtect: 4 }); // RW->RX
  mockWriteProcessMemory.mockReturnValue(16);
  mockFlushInstructionCache.mockReturnValue(undefined);
  mockCreateRemoteThread.mockReturnValue({
    handle: BigInt('0x200'),
    threadId: 1234,
  });
  mockNtCreateThreadExSafe.mockReturnValue({
    status: 0,
    handle: BigInt('0x300'),
  });
  mockEnumerateProcessThreads.mockReturnValue([5678]);
  mockOpenThread.mockReturnValue(BigInt('0x400'));
  mockSuspendThread.mockReturnValue(0);
  mockResumeThread.mockReturnValue(0);

  // Default module enumeration
  mockEnumProcessModules.mockReturnValue({
    modules: [BigInt('0x7000')],
    count: 1,
  });
  mockGetModuleBaseName.mockReturnValue('kernel32.dll');
  mockGetModuleInformation.mockReturnValue({
    success: true,
    info: {
      lpBaseOfDll: BigInt('0x70000000000'),
      SizeOfImage: 0x100000,
      EntryPoint: BigInt('0x70000001000'),
    },
  });

  // Default thread context
  const ctxBuf = Buffer.alloc(1232, 0);
  ctxBuf.writeUInt32LE(0x0010001f, 0x30); // ContextFlags
  ctxBuf.writeBigUInt64LE(BigInt('0x7ff600001000'), 0xf8); // RIP
  ctxBuf.writeBigUInt64LE(BigInt('0x7ff600002000'), 0x98); // RSP
  mockGetThreadContext.mockReturnValue(ctxBuf);
  mockSetThreadContext.mockReturnValue(undefined);

  // Default read process memory — simulate valid PE headers
  mockReadProcessMemory.mockImplementation((_hProcess: bigint, _addr: bigint, size: number) => {
    const buf = Buffer.alloc(size, 0);
    // Return valid DOS header
    if (size >= 64) {
      buf.writeUInt16LE(0x5a4d, 0); // MZ
      buf.writeUInt32LE(0x80, 60); // e_lfanew
    }
    return buf;
  });
}

// ── Module mocking ──

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  readFileSync: (...args: unknown[]) => mockReadFileSync(...args),
}));

vi.mock('../../src/native/Win32API', () => ({
  openProcessForMemory: (...args: unknown[]) => mockOpenProcess(...args),
  CloseHandle: (...args: unknown[]) => mockCloseHandle(...args),
  ReadProcessMemory: (...args: unknown[]) => mockReadProcessMemory(...args),
  WriteProcessMemory: (...args: unknown[]) => mockWriteProcessMemory(...args),
  VirtualAllocEx: (...args: unknown[]) => mockVirtualAllocEx(...args),
  VirtualFreeEx: (...args: unknown[]) => mockVirtualFreeEx(...args),
  VirtualProtectEx: (...args: unknown[]) => mockVirtualProtectEx(...args),
  EnumProcessModules: (...args: unknown[]) => mockEnumProcessModules(...args),
  GetModuleBaseName: (...args: unknown[]) => mockGetModuleBaseName(...args),
  GetModuleInformation: (...args: unknown[]) => mockGetModuleInformation(...args),
  PAGE: {
    NOACCESS: 0x01,
    READONLY: 0x02,
    READWRITE: 0x04,
    WRITECOPY: 0x08,
    EXECUTE: 0x10,
    EXECUTE_READ: 0x20,
    EXECUTE_READWRITE: 0x40,
    EXECUTE_WRITECOPY: 0x80,
    GUARD: 0x100,
    NOCACHE: 0x200,
    WRITECOMBINE: 0x400,
  },
  MEM: {
    COMMIT: 0x1000,
    RESERVE: 0x2000,
    DECOMMIT: 0x4000,
    RELEASE: 0x8000,
    FREE: 0x10000,
    PRIVATE: 0x20000,
    MAPPED: 0x40000,
    RESET: 0x80000,
    TOP_DOWN: 0x100000,
    WRITE_WATCH: 0x200000,
    PHYSICAL: 0x400000,
    LARGE_PAGES: 0x20000000,
  },
  PROCESS_ACCESS: {
    VM_READ: 0x0010,
    VM_WRITE: 0x0020,
    VM_OPERATION: 0x0008,
    QUERY_INFORMATION: 0x0400,
    QUERY_LIMITED_INFORMATION: 0x1000,
    CREATE_THREAD: 0x0002,
    ALL_ACCESS: 0x1f0fff,
  },
  CreateRemoteThread: (...args: unknown[]) => mockCreateRemoteThread(...args),
  GetModuleHandle: () => BigInt('0x70000000000'),
  GetProcAddress: () => BigInt('0x70000001000'),
}));

vi.mock('../../src/native/Win32Debug', () => ({
  FlushInstructionCache: (...args: unknown[]) => mockFlushInstructionCache(...args),
  OpenThread: (...args: unknown[]) => mockOpenThread(...args),
  SuspendThread: (...args: unknown[]) => mockSuspendThread(...args),
  ResumeThread: (...args: unknown[]) => mockResumeThread(...args),
  GetThreadContext: (...args: unknown[]) => mockGetThreadContext(...args),
  SetThreadContext: (...args: unknown[]) => mockSetThreadContext(...args),
  EnumerateProcessThreads: (...args: unknown[]) => mockEnumerateProcessThreads(...args),
  CONTEXT_FLAGS: {
    AMD64: 0x00100000,
    CONTROL: 0x00100001,
    INTEGER: 0x00100002,
    SEGMENTS: 0x00100004,
    FLOATING_POINT: 0x00100008,
    DEBUG_REGISTERS: 0x00100010,
    FULL: 0x0010000b,
    ALL: 0x0010001f,
  },
  THREAD_ACCESS: {
    SUSPEND_RESUME: 0x0002,
    GET_CONTEXT: 0x0008,
    SET_CONTEXT: 0x0010,
    QUERY_INFORMATION: 0x0040,
    ALL_ACCESS: 0x1f03ff,
  },
  parseContext: (buf: Buffer) => ({
    contextFlags: buf.readUInt32LE(0x30),
    dr0: 0n,
    dr1: 0n,
    dr2: 0n,
    dr3: 0n,
    dr6: 0n,
    dr7: 0n,
    rax: 0n,
    rcx: 0n,
    rdx: 0n,
    rbx: 0n,
    rsp: buf.readBigUInt64LE(0x98),
    rbp: 0n,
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
    rip: buf.readBigUInt64LE(0xf8),
    eflags: buf.readUInt32LE(0x44),
  }),
  writeContext: (buf: Buffer, values: { rip?: bigint; eflags?: number }) => {
    if (values.rip !== undefined) buf.writeBigUInt64LE(values.rip, 0xf8);
    if (values.eflags !== undefined) buf.writeUInt32LE(values.eflags, 0x44);
  },
  openThreadForDebug: (...args: unknown[]) => mockOpenThread(...args),
}));

vi.mock('../../src/native/syscall/NtInjection', () => ({
  ntCreateThreadExSafe: (...args: unknown[]) => mockNtCreateThreadExSafe(...args),
  ntCreateThreadEx: (...args: unknown[]) => mockNtCreateThreadExSafe(...args),
  ntAllocateVirtualMemory: () => ({ status: 0, address: DEFAULT_ALLOC_BASE }),
  ntProtectVirtualMemory: () => ({ status: 0, oldProtect: 4 }),
  ntClose: () => 0,
  ntSuccess: (s: number) => s >= 0,
}));

vi.mock('../../src/utils/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// ── Tests ──

describe('ManualMapInjector', () => {
  let injector: ManualMapInjector;

  beforeEach(() => {
    // Set env gate
    process.env.JSHOOK_INJECTION_ENABLE = '1';
    setupDefaultMocks();
    injector = new ManualMapInjector();
  });

  describe('fail-closed execution entrypoints', () => {
    it.each([
      ['inject', () => injector.inject({ pid: 1234, dllPath: 'unused.dll' })],
      ['injectFromBuffer', () => injector.injectFromBuffer(1234, buildMinimalPE64(), {})],
      ['injectShellcode', () => injector.injectShellcode(1234, Buffer.from([0xc3]))],
      ['injectViaThreadHijack', () => injector.injectViaThreadHijack(1234, Buffer.from([0xc3]))],
    ])('%s rejects before process or memory operations', async (_name, invoke) => {
      await expect(invoke()).rejects.toMatchObject({ code: 'PREREQUISITE' });
      await expect(invoke()).rejects.toThrow(/DllMain ABI.*thread-hijack trampoline/);
      expect(mockOpenProcess).not.toHaveBeenCalled();
      expect(mockVirtualAllocEx).not.toHaveBeenCalled();
      expect(mockWriteProcessMemory).not.toHaveBeenCalled();
      expect(mockNtCreateThreadExSafe).not.toHaveBeenCalled();
      expect(mockSuspendThread).not.toHaveBeenCalled();
      expect(mockSetThreadContext).not.toHaveBeenCalled();
    });
  });

  describe('pure PE parsing', () => {
    it('parses a valid PE buffer without native process operations', () => {
      const parsed = parsePEFromBuffer(buildMinimalPE64());
      expect(parsed.entryPointRva).toBe(0x1000);
      expect(parsed.sizeOfImage).toBe(0x3000);
      expect(parsed.sections.map((section) => section.name)).toEqual(['.text', '.data']);
      expect(mockOpenProcess).not.toHaveBeenCalled();
    });

    it('rejects invalid DOS header', () => {
      expect(() => parsePEFromBuffer(Buffer.alloc(128, 0))).toThrow('Invalid DOS header');
    });

    it('rejects invalid PE signature', () => {
      const buf = buildMinimalPE64();
      buf.writeUInt32LE(0, 0x80);
      expect(() => parsePEFromBuffer(buf)).toThrow('Invalid PE signature');
    });
  });
});
