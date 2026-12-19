/**
 * Win32 API Bindings using koffi FFI
 * Direct native calls to Windows kernel32.dll, ntdll.dll, psapi.dll
 *
 * This replaces PowerShell-based P/Invoke with direct FFI calls,
 * providing 10-100x performance improvement for memory operations.
 *
 * Note: We use inline types in function signatures to avoid
 * "Duplicate type name" errors in test environments where modules
 * may be loaded multiple times.
 *
 * @module Win32API
 */

import type { LibraryHandle } from 'koffi';
import { getKoffi, requireKoffi } from './koffi-loader';
import { logger } from '@utils/logger';
import { MEMORY_SYSCALL_EVASION } from '@src/constants';
import {
  ntOpenProcess,
  ntReadVirtualMemory,
  ntWriteVirtualMemory,
  ntAllocateVirtualMemory,
  ntProtectVirtualMemory,
  ntFreeVirtualMemory,
} from '@native/syscall';

// ── Type Definitions ──

// Struct type for TypeScript (parsed from Buffer)
export type MemoryBasicInfo = {
  BaseAddress: bigint;
  AllocationBase: bigint;
  AllocationProtect: number;
  RegionSize: bigint;
  State: number;
  Protect: number;
  Type: number;
};

export type ModuleInfoType = {
  lpBaseOfDll: bigint;
  SizeOfImage: number;
  EntryPoint: bigint;
};

// ── Constants ──

// Process access rights
export const PROCESS_ACCESS = {
  TERMINATE: 0x0001,
  CREATE_THREAD: 0x0002,
  SET_SESSIONID: 0x0004,
  VM_OPERATION: 0x0008,
  VM_READ: 0x0010,
  VM_WRITE: 0x0020,
  DUP_HANDLE: 0x0040,
  CREATE_PROCESS: 0x0080,
  SET_QUOTA: 0x0100,
  SET_INFORMATION: 0x0200,
  QUERY_INFORMATION: 0x0400,
  SUSPEND_RESUME: 0x0800,
  QUERY_LIMITED_INFORMATION: 0x1000,
  ALL_ACCESS: 0x1f0fff,
} as const;

// Memory states
export const MEM = {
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
} as const;

// Memory protection constants
export const PAGE = {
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
} as const;

// Memory types
export const MEM_TYPE = {
  IMAGE: 0x1000000,
  MAPPED: 0x40000,
  PRIVATE: 0x20000,
} as const;

// ── Library Loading ──

let kernel32: LibraryHandle | null = null;
let ntdll: LibraryHandle | null = null;
let psapi: LibraryHandle | null = null;
let koffiAvailable: boolean | null = null;

/**
 * Check whether koffi's native binding is actually usable on this platform.
 *
 * Stronger than `koffi-loader`'s `isKoffiAvailable()` (which only reports
 * "the koffi module resolved"): this also loads `kernel32.dll` through the
 * resolved binding, so a koffi install whose native addon is present but
 * broken (load throws) is reported as unusable. Callers that gate real FFI
 * work (memory read/write, process enumeration) should use this, not the
 * loader's resolve-only check.
 */
export function isKoffiBindingUsable(): boolean {
  if (koffiAvailable !== null) {
    return koffiAvailable;
  }

  try {
    // koffi may be absent (dynamic import rejected) — getKoffi() returns null.
    const koffi = getKoffi();
    if (!koffi) {
      koffiAvailable = false;
      return false;
    }
    // Try to load kernel32 to verify koffi's native binding works.
    const testLib = koffi.load('kernel32.dll');
    testLib.unload();
    koffiAvailable = true;
    return true;
  } catch {
    /* istanbul ignore next */
    koffiAvailable = false;
    /* istanbul ignore next */
    return false;
  }
}

/**
 * Check if running on Windows
 */
export function isWindows(): boolean {
  return process.platform === 'win32';
}

/**
 * Get or load kernel32.dll
 */
export function getKernel32(): LibraryHandle {
  if (!kernel32) {
    kernel32 = requireKoffi().load('kernel32.dll');
    logger.debug('Loaded kernel32.dll via koffi');
  }
  return kernel32;
}

/**
 * Get or load ntdll.dll
 */
export function getNtdll(): LibraryHandle {
  if (!ntdll) {
    ntdll = requireKoffi().load('ntdll.dll');
    logger.debug('Loaded ntdll.dll via koffi');
  }
  return ntdll;
}

/**
 * Get or load psapi.dll
 */
function getPsapi(): LibraryHandle {
  if (!psapi) {
    psapi = requireKoffi().load('psapi.dll');
    logger.debug('Loaded psapi.dll via koffi');
  }
  return psapi;
}

function toPointerBigInt(value: unknown): bigint {
  if (value === null || value === undefined) return 0n;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(value);
  return requireKoffi().address(value);
}

/**
 * A koffi-callable function with the `.async` member (see koffi's
 * `KoffiFunc` type). `fn.async(...args, cb)` runs the native call on a koffi
 * worker thread instead of the libuv event loop, so long FFI calls do not
 * block request processing (a4-01).
 */
type KoffiCallable = {
  (...args: unknown[]): unknown;
  async: (...args: unknown[]) => void;
};

/**
 * Promisify a koffi `.async()` invocation. koffi's callback is `(err, res)`;
 * `err` is null on success. The `buffer`/`bytesRead` arguments must stay alive
 * until the callback fires — the closure over `args` guarantees that.
 *
 * NOTE: `GetLastError`-style diagnostics are NOT reliable across the worker
 * thread boundary (the call runs on a worker, the callback on the main thread),
 * so callers of this helper must not rely on `GetLastError` after an async call.
 */
/**
 * koffi re-parses the prototype, regenerates the FFI trampoline and re-resolves
 * the symbol on EVERY `LibraryHandle.func()` call (~9400 ns vs ~4 ns for a
 * memoized callable), so cache each declared prototype.
 *
 * The cache is keyed by prototype string alone — every prototype declared in
 * this module names a distinct exported symbol, so no two libraries can
 * collide. It stays lazy: the library is only touched on the first call for a
 * given prototype, and `unloadLibraries()` drops every cached callable
 * alongside the handles they were bound to.
 */
type KoffiFunc = ReturnType<LibraryHandle['func']>;

const declaredFuncs = new Map<string, KoffiFunc>();

function libFunc(getLib: () => LibraryHandle, prototype: string): KoffiFunc {
  let fn = declaredFuncs.get(prototype);
  if (!fn) {
    fn = getLib().func(prototype);
    declaredFuncs.set(prototype, fn);
  }
  return fn;
}

function koffiAsync<TResult>(fn: KoffiCallable, ...args: unknown[]): Promise<TResult> {
  return new Promise<TResult>((resolve, reject) => {
    fn.async(...args, (err: unknown, result: TResult) => {
      if (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      } else {
        resolve(result);
      }
    });
  });
}

// ── kernel32.dll Functions ──

/**
 * Open a process handle
 */
export function OpenProcess(
  dwDesiredAccess: number,
  bInheritHandle: boolean,
  dwProcessId: number,
): bigint {
  const fn = libFunc(getKernel32, 'void * OpenProcess(uint32, int, uint32)');
  return toPointerBigInt(fn(dwDesiredAccess, bInheritHandle ? 1 : 0, dwProcessId));
}

/**
 * Close a handle
 */
export function CloseHandle(hObject: bigint): boolean {
  const fn = libFunc(getKernel32, 'int CloseHandle(void *)');
  return fn(hObject) !== 0;
}

/**
 * Read process memory - returns buffer directly.
 * When MEMORY_SYSCALL_EVASION is set, bypasses kernel32 and calls ntdll directly.
 */
export function ReadProcessMemory(hProcess: bigint, lpBaseAddress: bigint, size: number): Buffer {
  if (MEMORY_SYSCALL_EVASION) {
    try {
      return ntReadVirtualMemory(hProcess, lpBaseAddress, size);
    } catch {
      // fall through
    }
  }

  const fn = libFunc(
    getKernel32,
    'int ReadProcessMemory(void *, void *, _Out_ uint8_t *, size_t, _Out_ size_t *)',
  );
  const buffer = Buffer.alloc(size);
  const bytesReadBuf = Buffer.alloc(8);

  const result = fn(hProcess, lpBaseAddress, buffer, BigInt(size), bytesReadBuf);

  if (result === 0) {
    const error = GetLastError();
    throw new Error(`ReadProcessMemory failed. Error: 0x${error.toString(16)}`);
  }

  const bytesRead = Number(bytesReadBuf.readBigUInt64LE(0));
  return bytesRead < size ? buffer.subarray(0, bytesRead) : buffer;
}

/**
 * Write process memory.
 * When MEMORY_SYSCALL_EVASION is set, bypasses kernel32 and calls ntdll directly.
 */
export function WriteProcessMemory(hProcess: bigint, lpBaseAddress: bigint, data: Buffer): number {
  if (MEMORY_SYSCALL_EVASION) {
    try {
      return ntWriteVirtualMemory(hProcess, lpBaseAddress, data);
    } catch {
      // fall through
    }
  }

  const fn = libFunc(
    getKernel32,
    'int WriteProcessMemory(void *, void *, uint8_t *, size_t, _Out_ size_t *)',
  );
  const bytesWrittenBuf = Buffer.alloc(8);
  const result = fn(hProcess, lpBaseAddress, data, BigInt(data.length), bytesWrittenBuf);

  if (result === 0) {
    const error = GetLastError();
    throw new Error(`WriteProcessMemory failed. Error: 0x${error.toString(16)}`);
  }

  return Number(bytesWrittenBuf.readBigUInt64LE());
}

/**
 * Read process memory asynchronously — runs on a koffi worker thread so the
 * 16 MB chunk reads from the memory scanner do not block the event loop (a4-01).
 * Same contract as {@link ReadProcessMemory}; resolves with the populated buffer.
 */
export async function ReadProcessMemoryAsync(
  hProcess: bigint,
  lpBaseAddress: bigint,
  size: number,
): Promise<Buffer> {
  if (MEMORY_SYSCALL_EVASION) {
    // DirectSyscallInvoker stubs are built via koffi.decode, which does not
    // expose an `.async` member. Fall back to the synchronous syscall path for
    // this opt-in evasion mode (registered as a follow-up).
    try {
      return ntReadVirtualMemory(hProcess, lpBaseAddress, size);
    } catch {
      // fall through to the async kernel32 path
    }
  }

  const fn = libFunc(
    getKernel32,
    'int ReadProcessMemory(void *, void *, _Out_ uint8_t *, size_t, _Out_ size_t *)',
  );
  const buffer = Buffer.alloc(size);
  const bytesReadBuf = Buffer.alloc(8);

  const result = await koffiAsync<number>(
    fn,
    hProcess,
    lpBaseAddress,
    buffer,
    BigInt(size),
    bytesReadBuf,
  );

  if (result === 0) {
    // GetLastError is thread-local and the async call ran on a worker thread,
    // so it is intentionally omitted here — the error is surfaced as a thrown
    // Error without a (potentially stale) Win32 code.
    throw new Error('ReadProcessMemory failed');
  }

  const bytesRead = Number(bytesReadBuf.readBigUInt64LE(0));
  return bytesRead < size ? buffer.subarray(0, bytesRead) : buffer;
}

/**
 * Write process memory asynchronously — see {@link ReadProcessMemoryAsync}.
 * Resolves with the number of bytes written.
 */
export async function WriteProcessMemoryAsync(
  hProcess: bigint,
  lpBaseAddress: bigint,
  data: Buffer,
): Promise<number> {
  if (MEMORY_SYSCALL_EVASION) {
    try {
      return ntWriteVirtualMemory(hProcess, lpBaseAddress, data);
    } catch {
      // fall through to the async kernel32 path
    }
  }

  const fn = libFunc(
    getKernel32,
    'int WriteProcessMemory(void *, void *, uint8_t *, size_t, _Out_ size_t *)',
  );
  const bytesWrittenBuf = Buffer.alloc(8);

  const result = await koffiAsync<number>(
    fn,
    hProcess,
    lpBaseAddress,
    data,
    BigInt(data.length),
    bytesWrittenBuf,
  );

  if (result === 0) {
    throw new Error('WriteProcessMemory failed');
  }

  return Number(bytesWrittenBuf.readBigUInt64LE());
}

/**
 * Query memory region information
 * Uses Buffer parsing to avoid koffi struct registration issues
 */
export function VirtualQueryEx(
  hProcess: bigint,
  lpAddress: bigint,
): { success: boolean; info: MemoryBasicInfo } {
  // Define struct inline in the function signature
  // MEMORY_BASIC_INFORMATION on x64: 48 bytes
  // void* BaseAddress (8) + void* AllocationBase (8) + uint32 AllocationProtect (4) + padding (4)
  // + size_t RegionSize (8) + uint32 State (4) + uint32 Protect (4) + uint32 Type (4) + padding (4)
  const fn = libFunc(getKernel32, 'size_t VirtualQueryEx(void *, void *, _Out_ uint8_t *, size_t)');

  const structSize = 48;
  const buffer = Buffer.alloc(structSize);

  const result = fn(hProcess, lpAddress, buffer, BigInt(structSize));

  if (Number(result) !== structSize) {
    return { success: false, info: {} as MemoryBasicInfo };
  }

  // Parse the struct manually from buffer
  // Layout: BaseAddress(8), AllocationBase(8), AllocationProtect(4), padding(4), RegionSize(8), State(4), Protect(4),
  // Type(4), padding(4)
  const info: MemoryBasicInfo = {
    BaseAddress: buffer.readBigUInt64LE(0),
    AllocationBase: buffer.readBigUInt64LE(8),
    AllocationProtect: buffer.readUInt32LE(16),
    RegionSize: buffer.readBigUInt64LE(24),
    State: buffer.readUInt32LE(32),
    Protect: buffer.readUInt32LE(36),
    Type: buffer.readUInt32LE(40),
  };

  return { success: true, info };
}

/**
 * Change memory protection.
 * When MEMORY_SYSCALL_EVASION is set, bypasses kernel32 and calls ntdll directly.
 */
export function VirtualProtectEx(
  hProcess: bigint,
  lpAddress: bigint,
  dwSize: number,
  flNewProtect: number,
): { success: boolean; oldProtect: number } {
  if (MEMORY_SYSCALL_EVASION) {
    try {
      const r = ntProtectVirtualMemory(hProcess, lpAddress, dwSize, flNewProtect);
      return { success: true, oldProtect: r.oldProtect };
    } catch {
      // fall through
    }
  }

  const fn = libFunc(
    getKernel32,
    'int VirtualProtectEx(void *, void *, size_t, uint32, _Out_ uint32 *)',
  );
  const oldProtectBuf = Buffer.alloc(4);

  const result = fn(hProcess, lpAddress, BigInt(dwSize), flNewProtect, oldProtectBuf);

  return {
    success: result !== 0,
    oldProtect: oldProtectBuf.readUInt32LE(0),
  };
}

/**
 * Allocate memory in another process.
 * When MEMORY_SYSCALL_EVASION is set, bypasses kernel32 and calls ntdll directly.
 */
export function VirtualAllocEx(
  hProcess: bigint,
  lpAddress: bigint,
  dwSize: number,
  flAllocationType: number,
  flProtect: number,
): bigint {
  if (MEMORY_SYSCALL_EVASION) {
    try {
      return ntAllocateVirtualMemory(hProcess, dwSize, flAllocationType, flProtect);
    } catch {
      // fall through
    }
  }

  const fn = libFunc(getKernel32, 'void * VirtualAllocEx(void *, void *, size_t, uint32, uint32)');
  return toPointerBigInt(fn(hProcess, lpAddress, BigInt(dwSize), flAllocationType, flProtect));
}

/**
 * Free memory in another process.
 * When MEMORY_SYSCALL_EVASION is set, bypasses kernel32 and calls ntdll directly.
 */
export function VirtualFreeEx(
  hProcess: bigint,
  lpAddress: bigint,
  dwSize: number,
  dwFreeType: number,
): boolean {
  if (MEMORY_SYSCALL_EVASION) {
    try {
      ntFreeVirtualMemory(hProcess, lpAddress, dwSize, dwFreeType);
      return true;
    } catch {
      // fall through
    }
  }

  const fn = libFunc(getKernel32, 'int VirtualFreeEx(void *, void *, size_t, uint32)');
  return fn(hProcess, lpAddress, BigInt(dwSize), dwFreeType) !== 0;
}

/**
 * Create a remote thread in another process
 */
export function CreateRemoteThread(
  hProcess: bigint,
  lpStartAddress: bigint,
  lpParameter: bigint,
): { handle: bigint; threadId: number } {
  const fn = libFunc(
    getKernel32,
    'void * CreateRemoteThread(void *, void *, size_t, void *, void *, uint32, _Out_ uint32 *)',
  );
  const threadIdBuf = Buffer.alloc(4);

  const handle = toPointerBigInt(
    fn(hProcess, null, 0n, lpStartAddress, lpParameter, 0, threadIdBuf),
  );

  return {
    handle,
    threadId: threadIdBuf.readUInt32LE(0),
  };
}

/** Wait for a kernel object to become signalled. */
export function WaitForSingleObject(hHandle: bigint, timeoutMs: number): number {
  const fn = libFunc(getKernel32, 'uint32 WaitForSingleObject(void *, uint32)');
  return fn(hHandle, timeoutMs);
}

/** Read a completed thread's 32-bit exit code. */
export function GetExitCodeThread(hThread: bigint): { success: boolean; exitCode: number } {
  const fn = libFunc(getKernel32, 'int GetExitCodeThread(void *, _Out_ uint32 *)');
  const exitCodeBuf = Buffer.alloc(4);
  const success = fn(hThread, exitCodeBuf) !== 0;
  return { success, exitCode: exitCodeBuf.readUInt32LE(0) };
}

/**
 * Get module handle by name
 */
export function GetModuleHandle(lpModuleName: string | null): bigint {
  const fn = libFunc(getKernel32, 'void * GetModuleHandleA(char *)');
  return toPointerBigInt(fn(lpModuleName));
}

/**
 * Get function address from module
 */
export function GetProcAddress(hModule: bigint, lpProcName: string): bigint {
  const fn = libFunc(getKernel32, 'void * GetProcAddress(void *, char *)');
  return toPointerBigInt(fn(hModule, lpProcName));
}

/**
 * Get last error code
 */
export function GetLastError(): number {
  const fn = libFunc(getKernel32, 'uint32 GetLastError()');
  return fn();
}

// ── ntdll.dll Functions ──

/**
 * NtQueryInformationProcess for anti-debug detection
 */
export function NtQueryInformationProcess(
  hProcess: bigint,
  processInformationClass: number,
): { status: number; debugPort: number } {
  const fn = libFunc(
    getNtdll,
    'int32 NtQueryInformationProcess(void *, uint32, _Out_ void *, uint32, void *)',
  );
  const debugPortBuf = Buffer.alloc(8);

  const status = fn(hProcess, processInformationClass, debugPortBuf, 8, null);

  return {
    status,
    debugPort: Number(debugPortBuf.readBigUInt64LE()),
  };
}

// ── psapi.dll Functions ──

/**
 * Enumerate process modules
 */
export function EnumProcessModules(
  hProcess: bigint,
  maxModules: number = 1024,
): { success: boolean; modules: bigint[]; count: number } {
  const fn = libFunc(
    getPsapi,
    'int EnumProcessModules(void *, _Out_ void *, uint32, _Out_ uint32 *)',
  );
  const moduleBuf = Buffer.alloc(maxModules * 8);
  const neededBuf = Buffer.alloc(4);

  const result = fn(hProcess, moduleBuf, maxModules * 8, neededBuf);

  const needed = neededBuf.readUInt32LE(0);
  // `needed` is the total byte count the process reports, which may exceed the
  // buffer we allocated for `maxModules`. Never read past that capacity.
  const capacity = maxModules;
  const count = Math.min(Math.floor(needed / 8), capacity);

  const modules: bigint[] = [];
  for (let i = 0; i < count; i++) {
    modules.push(moduleBuf.readBigUInt64LE(i * 8));
  }

  return {
    success: result !== 0,
    modules,
    count,
  };
}

/**
 * Get module base name
 */
export function GetModuleBaseName(
  hProcess: bigint,
  hModule: bigint,
  maxSize: number = 260,
): string {
  const fn = libFunc(getPsapi, 'uint32 GetModuleBaseNameA(void *, void *, _Out_ char *, uint32)');
  const buffer = Buffer.alloc(maxSize);

  fn(hProcess, hModule, buffer, maxSize);

  // Find null terminator
  let len = 0;
  while (len < maxSize && buffer[len] !== 0) {
    len++;
  }

  return buffer.toString('utf8', 0, len);
}

/**
 * Get full module path from a remote process.
 * Returns null when the API is unavailable or the module path cannot be resolved.
 */
export function GetModuleFileNameEx(
  hProcess: bigint,
  hModule: bigint,
  maxSize: number = 32_768,
): string | null {
  const fn = libFunc(getPsapi, 'uint32 GetModuleFileNameExA(void *, void *, _Out_ char *, uint32)');
  const buffer = Buffer.alloc(maxSize);
  const result = fn(hProcess, hModule, buffer, maxSize);
  if (typeof result !== 'number' || result <= 0) {
    return null;
  }

  let len = 0;
  while (len < maxSize && buffer[len] !== 0) {
    len++;
  }

  return len > 0 ? buffer.toString('utf8', 0, len) : null;
}

/**
 * Get module information
 * Uses Buffer parsing to avoid koffi struct registration issues
 */
export function GetModuleInformation(
  hProcess: bigint,
  hModule: bigint,
): { success: boolean; info: ModuleInfoType } {
  // MODULEINFO on x64: 24 bytes
  // void* lpBaseOfDll (8) + uint32 SizeOfImage (4) + padding (4) + void* EntryPoint (8)
  const fn = libFunc(getPsapi, 'int GetModuleInformation(void *, void *, _Out_ uint8_t *, uint32)');

  const buffer = Buffer.alloc(24);
  const result = fn(hProcess, hModule, buffer, 24);

  const info: ModuleInfoType = {
    lpBaseOfDll: buffer.readBigUInt64LE(0),
    SizeOfImage: buffer.readUInt32LE(8),
    EntryPoint: buffer.readBigUInt64LE(16),
  };

  return {
    success: result !== 0,
    info,
  };
}

// ── Helper Functions ──

/**
 * Open a process with standard memory access rights.
 *
 * When `JSHOOK_SYSCALL_EVASION=1` this bypasses kernel32!OpenProcess
 * (which WD/火绒/360 hook) and calls NtOpenProcess (ntdll) via koffi
 * instead, evading user-mode API monitoring.
 */
export function openProcessForMemory(pid: number, writeAccess: boolean = false): bigint {
  const access = writeAccess
    ? PROCESS_ACCESS.VM_READ |
      PROCESS_ACCESS.VM_WRITE |
      PROCESS_ACCESS.VM_OPERATION |
      PROCESS_ACCESS.QUERY_INFORMATION
    : PROCESS_ACCESS.VM_READ | PROCESS_ACCESS.QUERY_INFORMATION;

  if (MEMORY_SYSCALL_EVASION) {
    try {
      return ntOpenProcess(pid, access, false);
    } catch {
      // fall through to kernel32 path
    }
  }

  const handle = OpenProcess(access, false, pid);

  if (handle === 0n) {
    const error = GetLastError();
    throw new Error(
      `Failed to open process ${pid}. Error: 0x${error.toString(16)}. Run as Administrator.`,
    );
  }

  return handle;
}

// ── Cleanup ──

/**
 * Unload all loaded libraries
 */
export function unloadLibraries(): void {
  // Callables are bound to the handle they were declared on, so they must be
  // dropped with it — otherwise the next call would invoke into an unloaded
  // library.
  declaredFuncs.clear();
  if (kernel32) {
    kernel32.unload();
    kernel32 = null;
  }
  if (ntdll) {
    ntdll.unload();
    ntdll = null;
  }
  if (psapi) {
    psapi.unload();
    psapi = null;
  }
  logger.debug('Unloaded all native libraries');
}
