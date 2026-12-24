/**
 * APC Injection Detector — koffi FFI bindings.
 *
 * Detects queued APCs (Asynchronous Procedure Calls) in target process threads.
 * APCs can be injected via QueueUserAPC / NtQueueApcThread and are a common
 * code-injection technique used by malware and game cheats.
 *
 * Detection strategy:
 *   1. Enumerate threads of target process via CreateToolhelp32Snapshot.
 *   2. Open each thread with THREAD_QUERY_INFORMATION.
 *   3. Read ThreadApcState via NtQueryInformationThread (any pending APC → injected).
 *   4. Check if thread is in alertable wait state (SleepEx/WaitForMultipleObjectsEx/
 *      WaitForSingleObjectEx with bAlertable=TRUE).
 *
 * Win32 only.  Requires PROCESS_QUERY_INFORMATION + THREAD_QUERY_INFORMATION.
 *
 * @module APCDetector
 */

import type { LibraryHandle } from 'koffi';
import { requireKoffi } from './koffi-loader';
import { getKernel32, getNtdll } from './Win32API';

// ── Constants ──────────────────────────────────────────────────────────────────

const THREAD_QUERY_INFORMATION = 0x0040;
const THREAD_QUERY_LIMITED_INFORMATION = 0x0800;

/** NtQueryInformationThread / NtQuerySystemInformation classes */
const SYSTEM_PROCESS_INFORMATION = 5;
const ThreadQuerySetWin32StartAddress = 9;
const ThreadIsIoPending = 16;

/** NTSTATUS codes (unsigned 32-bit) */
const STATUS_INFO_LENGTH_MISMATCH = 0xc0000004;

/** CreateToolhelp32Snapshot flags */
const TH32CS_SNAPTHREAD = 0x00000004;

/** x64 SYSTEM_PROCESS_INFORMATION / SYSTEM_THREAD_INFORMATION layout */
const SYS_PROC_INFO_SIZE_X64 = 256;
const SYS_PROC_PID_OFFSET_X64 = 80;
const SYS_THREAD_INFO_SIZE_X64 = 80;
const SYS_THREAD_START_ADDR_OFFSET_X64 = 32;
const SYS_THREAD_TID_OFFSET_X64 = 48;
const SYS_THREAD_STATE_OFFSET_X64 = 68;
const SYS_THREAD_WAIT_REASON_OFFSET_X64 = 72;

const KTHREAD_STATE_WAITING = 5;
const KWAIT_DELAY_EXECUTION = 5;
const KWAIT_SUSPENDED = 6;
const KWAIT_USER_REQUEST = 13;
const KWAIT_WR_USER_REQUEST = 32;

const INITIAL_SYS_PROC_BUFFER_BYTES = 256 * 1024;
const MAX_SYS_PROC_BUFFER_BYTES = 32 * 1024 * 1024;
const SYS_PROC_GROW_PADDING_BYTES = 65536;
const MAX_NTQSI_RETRIES = 6;
const INVALID_HANDLE_U64 = 0xffffffffffffffffn;

// ── Win32 struct layouts (unpacked) ────────────────────────────────────────────

/** THREADENTRY32 */
interface ThreadEntry32 {
  threadId: number;
  ownerPid: number;
  tpBasePri: number;
}

/** PACKET — represents a single APC entry in the queue (simplified) */
interface ApcQueueInfo {
  threadId: number;
  /** true if any APC is pending on this thread */
  hasPendingApc: boolean;
  /** Number of pending kernel-mode APCs */
  kernelApcCount: number;
  /** Number of pending user-mode APCs */
  userApcCount: number | null;
  /** True if thread is in alertable wait */
  isAlertable: boolean;
  /** Thread start address (for heuristics) */
  startAddress: string;
}

// ── FFI function types ─────────────────────────────────────────────────────────

let _NtQueryInformationThread: ReturnType<LibraryHandle['func']> | null = null;
function getNtQIT() {
  if (!_NtQueryInformationThread) {
    _NtQueryInformationThread = getNtdll().func(
      'int32 NtQueryInformationThread(void *, uint32, _Out_ void *, uint32, _Out_ uint32 *)',
    );
  }
  return _NtQueryInformationThread;
}

let _OpenThread: ReturnType<LibraryHandle['func']> | null = null;
function getOpenThread() {
  if (!_OpenThread) {
    _OpenThread = getKernel32().func('void * OpenThread(uint32, int32, uint32)');
  }
  return _OpenThread;
}

let _CreateToolhelp32Snapshot: ReturnType<LibraryHandle['func']> | null = null;
function getSnapshot() {
  if (!_CreateToolhelp32Snapshot) {
    _CreateToolhelp32Snapshot = getKernel32().func(
      'void * CreateToolhelp32Snapshot(uint32, uint32)',
    );
  }
  return _CreateToolhelp32Snapshot;
}

let _Thread32First: ReturnType<LibraryHandle['func']> | null = null;
function getThread32First() {
  if (!_Thread32First) {
    _Thread32First = getKernel32().func('int32 Thread32First(void *, _Out_ void *)');
  }
  return _Thread32First;
}

let _Thread32Next: ReturnType<LibraryHandle['func']> | null = null;
function getThread32Next() {
  if (!_Thread32Next) {
    _Thread32Next = getKernel32().func('int32 Thread32Next(void *, _Out_ void *)');
  }
  return _Thread32Next;
}

let _CloseHandle: ReturnType<LibraryHandle['func']> | null = null;
function getCloseHandle() {
  if (!_CloseHandle) {
    _CloseHandle = getKernel32().func('int32 CloseHandle(void *)');
  }
  return _CloseHandle;
}

let cachedNtQuerySystemInformation: ReturnType<LibraryHandle['func']> | null = null;
function getNtQSI() {
  if (!cachedNtQuerySystemInformation) {
    cachedNtQuerySystemInformation = getNtdll().func(
      'int32 NtQuerySystemInformation(uint32, _Out_ void *, uint32, _Out_ uint32 *)',
    );
  }
  return cachedNtQuerySystemInformation;
}

/** Helper to convert koffi pointer to bigint safely */
function ptrToBigint(p: unknown): bigint {
  if (typeof p === 'bigint') return p;
  if (typeof p === 'number') return BigInt(p);
  return 0n;
}

function isInvalidWinHandle(h: bigint): boolean {
  return h === 0n || h === -1n || h === INVALID_HANDLE_U64;
}

export interface SystemThreadWaitInfo {
  threadId: number;
  threadState: number;
  waitReason: number;
  startAddress: bigint;
}

/**
 * Parse `SYSTEM_PROCESS_INFORMATION` (class 5) x64 buffer to extract per-thread
 * kernel wait states and start addresses for `targetPid`.
 *
 * @param buf - Raw `SystemProcessInformation` buffer.
 * @param targetPid - Target process ID.
 * @returns Map of `threadId -> SystemThreadWaitInfo`.
 */
export function parseSystemProcessThreadsX64(
  buf: Buffer,
  targetPid: number,
): Map<number, SystemThreadWaitInfo> {
  const result = new Map<number, SystemThreadWaitInfo>();
  let procOffset = 0;

  while (procOffset + SYS_PROC_INFO_SIZE_X64 <= buf.length) {
    const nextEntryOffset = buf.readUInt32LE(procOffset);
    const recordEnd = nextEntryOffset === 0 ? buf.length : procOffset + nextEntryOffset;
    if (recordEnd > buf.length || recordEnd < procOffset + SYS_PROC_INFO_SIZE_X64) break;
    const numberOfThreads = buf.readUInt32LE(procOffset + 4);
    const uniquePid = Number(buf.readBigUInt64LE(procOffset + SYS_PROC_PID_OFFSET_X64));

    if (uniquePid === targetPid) {
      const threadsBase = procOffset + SYS_PROC_INFO_SIZE_X64;
      for (
        let i = 0;
        i < numberOfThreads && threadsBase + (i + 1) * SYS_THREAD_INFO_SIZE_X64 <= recordEnd;
        i++
      ) {
        const tOff = threadsBase + i * SYS_THREAD_INFO_SIZE_X64;
        const startAddress = buf.readBigUInt64LE(tOff + SYS_THREAD_START_ADDR_OFFSET_X64);
        const threadId = Number(buf.readBigUInt64LE(tOff + SYS_THREAD_TID_OFFSET_X64));
        const threadState = buf.readUInt32LE(tOff + SYS_THREAD_STATE_OFFSET_X64);
        const waitReason = buf.readUInt32LE(tOff + SYS_THREAD_WAIT_REASON_OFFSET_X64);
        if (threadId > 0) {
          result.set(threadId, { threadId, threadState, waitReason, startAddress });
        }
      }
      break;
    }

    if (nextEntryOffset === 0) break;
    procOffset += nextEntryOffset;
  }

  return result;
}

/**
 * Query `NtQuerySystemInformation(SystemProcessInformation)` using unsigned
 * `NTSTATUS` comparison `(status >>> 0) === 0xC0000004` to grow the buffer safely.
 */
function queryProcessThreadStates(pid: number): Map<number, SystemThreadWaitInfo> {
  try {
    const ntQsi = getNtQSI();
    const retLen = Buffer.alloc(4);
    let allocSize = INITIAL_SYS_PROC_BUFFER_BYTES;
    let buf = Buffer.alloc(allocSize);
    let status = ntQsi(
      SYSTEM_PROCESS_INFORMATION,
      requireKoffi().address(buf),
      buf.length,
      requireKoffi().address(retLen),
    ) as number;

    let attempt = 0;
    while (
      status >>> 0 === STATUS_INFO_LENGTH_MISMATCH &&
      attempt < MAX_NTQSI_RETRIES &&
      allocSize <= MAX_SYS_PROC_BUFFER_BYTES
    ) {
      const needed = retLen.readUInt32LE(0);
      allocSize = Math.max(allocSize * 2, needed + SYS_PROC_GROW_PADDING_BYTES);
      if (allocSize > MAX_SYS_PROC_BUFFER_BYTES) {
        return new Map();
      }
      buf = Buffer.alloc(allocSize);
      status = ntQsi(
        SYSTEM_PROCESS_INFORMATION,
        requireKoffi().address(buf),
        buf.length,
        requireKoffi().address(retLen),
      ) as number;
      attempt++;
    }

    if (status < 0) {
      return new Map();
    }

    return parseSystemProcessThreadsX64(buf, pid);
  } catch {
    return new Map();
  }
}

// ── Thread enumeration ─────────────────────────────────────────────────────────

function enumThreadsByPid(pid: number): ThreadEntry32[] {
  const snap = ptrToBigint(getSnapshot()(TH32CS_SNAPTHREAD, 0));
  if (isInvalidWinHandle(snap)) {
    return [];
  }

  const entryBuf = Buffer.alloc(28);
  entryBuf.writeUInt32LE(28, 0);
  const threads: ThreadEntry32[] = [];

  try {
    let r = getThread32First()(snap, requireKoffi().address(entryBuf)) as number;
    while (r) {
      const ownerPid = entryBuf.readUInt32LE(12);
      if (ownerPid === pid) {
        threads.push({
          threadId: entryBuf.readUInt32LE(8),
          ownerPid,
          tpBasePri: entryBuf.readUInt32LE(16),
        });
      }
      entryBuf.writeUInt32LE(28, 0);
      r = getThread32Next()(snap, requireKoffi().address(entryBuf)) as number;
    }
    return threads;
  } finally {
    getCloseHandle()(snap);
  }
}

// ── APC queue probing ──────────────────────────────────────────────────────────

function isApcSusceptibleWait(waitState: SystemThreadWaitInfo | undefined): boolean {
  if (!waitState || waitState.threadState !== KTHREAD_STATE_WAITING) {
    return false;
  }
  return (
    waitState.waitReason === KWAIT_DELAY_EXECUTION ||
    waitState.waitReason === KWAIT_SUSPENDED ||
    waitState.waitReason === KWAIT_USER_REQUEST ||
    waitState.waitReason === KWAIT_WR_USER_REQUEST
  );
}

function probeThreadApc(
  threadId: number,
  waitState: SystemThreadWaitInfo | undefined,
): ApcQueueInfo | null {
  const hThread = ptrToBigint(
    getOpenThread()(THREAD_QUERY_INFORMATION | THREAD_QUERY_LIMITED_INFORMATION, 0, threadId),
  );
  if (isInvalidWinHandle(hThread)) {
    return null;
  }

  try {
    const info: ApcQueueInfo = {
      threadId,
      hasPendingApc: false,
      kernelApcCount: 0,
      userApcCount: 0,
      isAlertable: false,
      startAddress: '0x0',
    };

    // 1. Query ThreadQuerySetWin32StartAddress (class 9)
    const addrBuf = Buffer.alloc(8);
    const addrRet = Buffer.alloc(4);
    const startStatus = getNtQIT()(
      hThread,
      ThreadQuerySetWin32StartAddress,
      requireKoffi().address(addrBuf),
      addrBuf.length,
      requireKoffi().address(addrRet),
    ) as number;

    let resolvedStartAddr = waitState?.startAddress ?? 0n;
    if (startStatus >>> 0 === 0) {
      resolvedStartAddr = addrBuf.readBigUInt64LE(0);
    }
    if (resolvedStartAddr !== 0n) {
      info.startAddress = `0x${resolvedStartAddr.toString(16)}`;
    }

    // 2. Query ThreadIsIoPending (class 16, 4-byte ULONG) with unsigned NTSTATUS handling
    const ioPendingBuf = Buffer.alloc(4);
    const ioRetLen = Buffer.alloc(4);
    const ioStatusRaw = getNtQIT()(
      hThread,
      ThreadIsIoPending,
      requireKoffi().address(ioPendingBuf),
      ioPendingBuf.length,
      requireKoffi().address(ioRetLen),
    ) as number;
    const ioStatus = ioStatusRaw >>> 0;
    const ioPending = ioStatus === 0 && ioPendingBuf.readUInt32LE(0) !== 0;
    const lengthMismatch = ioStatus === STATUS_INFO_LENGTH_MISMATCH;

    // 3. Combine SystemProcessInformation thread wait state with Early-Bird suspended / alertable wait heuristics
    const alertableWait = isApcSusceptibleWait(waitState);
    const isEarlyBirdSuspended =
      waitState?.threadState === KTHREAD_STATE_WAITING && waitState.waitReason === KWAIT_SUSPENDED;

    if (isEarlyBirdSuspended || lengthMismatch || (alertableWait && ioPending)) {
      info.hasPendingApc = true;
      info.isAlertable = alertableWait || lengthMismatch;
      // 等待状态只能提供线索，无法据此给出已测量的队列长度。
      info.userApcCount = null;
      info.kernelApcCount = ioPending && !isEarlyBirdSuspended ? 1 : 0;
    }

    return info;
  } finally {
    getCloseHandle()(hThread);
  }
}

// ── Main entry point ───────────────────────────────────────────────────────────

export interface ApcDetectionResult {
  success: boolean;
  pid: number;
  threadCount: number;
  suspiciousThreads: number;
  apcThreads: ApcQueueInfo[];
  verdict: 'clean' | 'suspicious' | 'infected';
  confidence: number; // 0-100
  riskReasons: string[];
  error?: string;
  requiresElevation?: boolean;
}

export function detectApcInjection(pid: number): ApcDetectionResult {
  try {
    const threads = enumThreadsByPid(pid);

    if (threads.length === 0) {
      return {
        success: false,
        pid,
        error: `No threads found for PID ${pid} (process may have exited or access denied)`,
        threadCount: 0,
        suspiciousThreads: 0,
        apcThreads: [],
        verdict: 'clean',
        confidence: 0,
        riskReasons: [],
        requiresElevation: true,
      };
    }

    const waitStates = queryProcessThreadStates(pid);
    const apcThreads: ApcQueueInfo[] = [];
    const riskReasons: string[] = [];

    for (const t of threads) {
      const info = probeThreadApc(t.threadId, waitStates.get(t.threadId));
      if (!info) continue;

      if (info.hasPendingApc) {
        apcThreads.push(info);

        if (info.isAlertable) {
          riskReasons.push(
            `Thread ${t.threadId}: possible APC activity inferred from thread state (queue length unknown)`,
          );
        } else if (info.kernelApcCount > 0) {
          riskReasons.push(
            `Thread ${t.threadId}: pending kernel-mode APC(s) — possible injection or system event`,
          );
        }
      }
    }

    const suspiciousCount = apcThreads.length;

    let verdict: ApcDetectionResult['verdict'] = 'clean';
    let confidence = 0;

    if (suspiciousCount === 0) {
      verdict = 'clean';
      confidence = 95;
    } else if (
      suspiciousCount <= 2 &&
      apcThreads.every((thread) => !thread.isAlertable && thread.kernelApcCount > 0)
    ) {
      // A small number of kernel-only signals may reflect ordinary system activity.
      verdict = 'clean';
      confidence = 70;
    } else {
      // Wait states and pending I/O are heuristics, not independent confirmation.
      // Repeating the same signal across threads must not establish infection.
      verdict = 'suspicious';
      confidence = 60;
    }

    return {
      success: true,
      pid,
      threadCount: threads.length,
      suspiciousThreads: suspiciousCount,
      apcThreads,
      verdict,
      confidence,
      riskReasons,
      requiresElevation: suspiciousCount === 0 && threads.length > 0 ? false : undefined,
    };
  } catch (err) {
    return {
      success: false,
      pid,
      error: err instanceof Error ? err.message : String(err),
      threadCount: 0,
      suspiciousThreads: 0,
      apcThreads: [],
      verdict: 'clean',
      confidence: 0,
      riskReasons: [],
      requiresElevation: true,
    };
  }
}
