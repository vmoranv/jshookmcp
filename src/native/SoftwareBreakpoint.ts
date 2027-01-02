/**
 * Software Breakpoint Engine — INT3-based breakpoints.
 *
 * Unlike hardware breakpoints (DR0-DR3, max 4), software breakpoints write
 * 0xCC (INT3) at the target address and handle the EXCEPTION_BREAKPOINT event.
 * No practical limit on concurrent breakpoints.
 *
 * Lifecycle per hit:
 *  1. Target thread hits 0xCC → EXCEPTION_BREAKPOINT debug event
 *  2. Restore original byte, set EFLAGS.TF (trap flag / single-step)
 *  3. Continue execution → thread executes restored instruction → SINGLE_STEP
 *  4. On SINGLE_STEP: re-write 0xCC, clear TF, report hit
 *
 * Thread-safety: save/restore is per-address, not per-thread. At the
 * single-step stage the thread's RIP has advanced past the restored
 * instruction, so re-writing 0xCC is safe even under multi-threaded
 * execution (other threads hitting the same address between restore and
 * re-write are rare but handled gracefully — they see EXCEPTION_BREAKPOINT
 * and wait for the single-step cycle to complete).
 *
 * @module SoftwareBreakpoint
 */

import { randomUUID } from 'node:crypto';
import { BREAKPOINT_HIT_TIMEOUT_MS, BREAKPOINT_TRACE_MAX_HITS } from '@src/constants';
import { ToolError } from '@errors/ToolError';
import type {
  BreakpointAccess,
  BreakpointHit,
  BreakpointListEntry,
  BreakpointSize,
} from './HardwareBreakpoint.types';
import {
  SuspendThread,
  ResumeThread,
  GetThreadContext,
  SetThreadContext,
  DebugActiveProcess,
  DebugActiveProcessStop,
  DebugSetProcessKillOnExit,
  WaitForDebugEvent,
  ContinueDebugEvent,
  FlushInstructionCache,
  openThreadForDebug,
  parseContext,
  writeContext,
  setSingleStepFlag,
  EXCEPTION_CODE,
  DBG,
  CONTEXT_FLAGS,
} from './Win32Debug';
import {
  CloseHandle,
  openProcessForMemory,
  ReadProcessMemory,
  VirtualProtectEx,
  WriteProcessMemory,
  PAGE,
} from './Win32API';

const HEX_RADIX = 16;
const toHex = (v: bigint): string => `0x${v.toString(HEX_RADIX).toUpperCase()}`;
const INT3_BYTE = 0xcc;
const SINGLE_BYTE_SIZE = 1;
const isArm64WindowsHost = (): boolean => process.platform === 'win32' && process.arch === 'arm64';

interface SavedByte {
  address: bigint;
  original: number;
}

interface ActiveSoftBreakpoint {
  id: string;
  pid: number;
  address: string;
  access: BreakpointAccess;
  size: BreakpointSize;
  enabled: boolean;
  savedBytes: SavedByte[];
  condition?: string;
}

/**
 * Write one instruction byte into a target process code page, temporarily
 * switching page protection to `PAGE_EXECUTE_READWRITE` and flushing I-cache.
 *
 * @param handle - Writable Win32 process handle.
 * @param address - Target instruction virtual address.
 * @param byteValue - Instruction byte to write (e.g. `0xCC` or saved byte).
 * @param rollbackByte - Byte to restore if the write or cache flush fails.
 */
function writeProtectedInstructionByte(
  handle: bigint,
  address: bigint,
  byteValue: number,
  rollbackByte?: number,
): void {
  const prot = VirtualProtectEx(handle, address, SINGLE_BYTE_SIZE, PAGE.EXECUTE_READWRITE);
  if (!prot.success) {
    throw new Error('VirtualProtectEx failed at ' + toHex(address));
  }

  let operationFailed = false;
  let operationError: unknown;
  let protectionRestoreFailed = false;
  let protectionRestoreError: unknown;
  const rollback = (): void => {
    if (rollbackByte === undefined) {
      return;
    }

    try {
      WriteProcessMemory(handle, address, Buffer.from([rollbackByte]));
      FlushInstructionCache(handle, address, SINGLE_BYTE_SIZE);
    } catch {
      // Preserve the original operation error. The rollback is best effort
      // because a native write or flush can fail independently as well.
    }
  };

  try {
    WriteProcessMemory(handle, address, Buffer.from([byteValue]));
    FlushInstructionCache(handle, address, SINGLE_BYTE_SIZE);
  } catch (error) {
    operationFailed = true;
    operationError = error;

    // WriteProcessMemory can complete before FlushInstructionCache throws.
    // Restore the pre-operation byte while the page is still writable so a
    // failed setBreakpoint call cannot leave an untracked INT3 behind.
    rollback();
  } finally {
    try {
      const restored = VirtualProtectEx(handle, address, SINGLE_BYTE_SIZE, prot.oldProtect);
      if (!restored.success) {
        protectionRestoreFailed = true;
        protectionRestoreError = new Error('VirtualProtectEx restore failed at ' + toHex(address));
        if (!operationFailed) {
          rollback();
        }
      }
    } catch (error) {
      protectionRestoreFailed = true;
      protectionRestoreError = error;
      if (!operationFailed) {
        rollback();
      }
    }
  }

  if (operationFailed) {
    throw operationError;
  }
  if (protectionRestoreFailed) {
    throw protectionRestoreError;
  }
}

/** Close a native handle without masking an earlier operation failure. */
function closeHandlePreservingError(handle: bigint, operationError: unknown): void {
  try {
    CloseHandle(handle);
  } catch (closeError) {
    if (operationError === undefined) {
      throw closeError;
    }
  }
}

export class SoftwareBreakpointEngine {
  private breakpoints = new Map<string, ActiveSoftBreakpoint>();
  private attachedPids = new Set<number>();
  private pendingAddresses = new Set<string>();
  private pendingSingleSteps = new Set<string>();

  private breakpointKey(pid: number, address: bigint): string {
    return String(pid) + ':' + address.toString(16);
  }

  private threadKey(pid: number, threadId: number): string {
    return String(pid) + ':' + String(threadId);
  }

  /** Attach to process as debugger. */
  async attach(pid: number): Promise<void> {
    if (isArm64WindowsHost()) {
      throw new ToolError(
        'PREREQUISITE',
        'Software breakpoints use the x64 INT3 instruction and are not supported on Windows-on-ARM64.',
      );
    }
    if (this.attachedPids.has(pid)) return;
    let attached = false;
    try {
      DebugActiveProcess(pid);
      attached = true;
      this.attachedPids.add(pid);
      DebugSetProcessKillOnExit(false);

      for (let i = 0; i < 100; i++) {
        const evt = WaitForDebugEvent(100);
        if (!evt) break;
        ContinueDebugEvent(evt.processId, evt.threadId, DBG.CONTINUE);
      }
    } catch (error) {
      if (attached) {
        try {
          DebugActiveProcessStop(pid);
          this.attachedPids.delete(pid);
        } catch {
          // Keep the attached state so callers can retry detach. Preserve the
          // original attach or event-processing error.
        }
      } else {
        this.attachedPids.delete(pid);
      }
      throw error;
    }
  }

  /** Detach from process, restoring all INT3 bytes. */
  async detach(pid: number): Promise<void> {
    let firstError: unknown;
    let failed = false;
    for (const [id, bp] of this.breakpoints) {
      if (bp.pid === pid) {
        try {
          await this.restoreBytes(pid, bp);
          this.breakpoints.delete(id);
        } catch (error) {
          if (!failed) {
            failed = true;
            firstError = error;
          }
        }
      }
    }

    // Keep the debugger attached when restoration failed. Stopping the debug
    // session while an INT3 is still installed would leave an untracked trap
    // in the target and make a retry impossible to repair safely.
    if (this.attachedPids.has(pid) && !failed) {
      try {
        DebugActiveProcessStop(pid);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
      if (!failed) {
        this.attachedPids.delete(pid);
      }
    }
    if (!failed) {
      for (const key of this.pendingSingleSteps) {
        if (key.startsWith(String(pid) + ':')) this.pendingSingleSteps.delete(key);
      }
    }
    if (failed) throw firstError;
  }

  /** Set a software breakpoint by writing 0xCC at the target address. */
  async setBreakpoint(
    pid: number,
    address: string,
    access: BreakpointAccess,
    size: BreakpointSize = 1,
    condition?: string,
  ): Promise<ActiveSoftBreakpoint> {
    if (isArm64WindowsHost()) {
      throw new ToolError(
        'PREREQUISITE',
        'Software breakpoints use the x64 INT3 instruction and are not supported on Windows-on-ARM64.',
      );
    }
    if (access !== 'execute') {
      throw new ToolError(
        'PREREQUISITE',
        'Software breakpoints only support access="execute". Use hardware breakpoints for data watchpoints.',
      );
    }
    if (size !== SINGLE_BYTE_SIZE) {
      throw new ToolError(
        'VALIDATION',
        'Software breakpoints only support size=1 because INT3 replaces one instruction byte.',
      );
    }

    const normalized =
      address.startsWith('0x') || address.startsWith('0X') ? address : '0x' + address;
    const targetAddr = BigInt(normalized);
    if (targetAddr < 0n) {
      throw new ToolError('VALIDATION', 'Software breakpoint address must be non-negative.');
    }
    const key = this.breakpointKey(pid, targetAddr);
    const duplicate = Array.from(this.breakpoints.values()).some(
      (bp) => bp.pid === pid && BigInt(bp.address) === targetAddr,
    );
    if (duplicate || this.pendingAddresses.has(key)) {
      throw new ToolError(
        'PREREQUISITE',
        'A software breakpoint is already active at ' + toHex(targetAddr) + ' for pid ' + pid + '.',
      );
    }

    this.pendingAddresses.add(key);
    const wasAttached = this.attachedPids.has(pid);
    try {
      if (!wasAttached) {
        await this.attach(pid);
      }

      const handle = openProcessForMemory(pid, true);
      const savedBytes: SavedByte[] = [];
      let operationError: unknown;
      try {
        const originalBuf = ReadProcessMemory(handle, targetAddr, SINGLE_BYTE_SIZE);
        const originalByte = originalBuf.at(0) ?? 0;
        writeProtectedInstructionByte(handle, targetAddr, INT3_BYTE, originalByte);
        savedBytes.push({ address: targetAddr, original: originalByte });
      } catch (error) {
        operationError = error;
        throw error;
      } finally {
        closeHandlePreservingError(handle, operationError);
      }

      const config: ActiveSoftBreakpoint = {
        id: randomUUID(),
        pid,
        address: '0x' + targetAddr.toString(16).toUpperCase(),
        access,
        size,
        enabled: true,
        savedBytes,
        condition,
      };

      this.breakpoints.set(config.id, config);
      return config;
    } catch (error) {
      if (!wasAttached && this.attachedPids.has(pid) && !this.hasBreakpointsForPid(pid)) {
        try {
          await this.detach(pid);
        } catch {
          // Preserve the original setBreakpoint error.
        }
      }
      throw error;
    } finally {
      this.pendingAddresses.delete(key);
    }
  }

  /** Remove a software breakpoint by restoring original bytes. */
  async removeBreakpoint(id: string): Promise<boolean> {
    const bp = this.breakpoints.get(id);
    if (!bp) return false;

    await this.restoreBytes(bp.pid, bp);
    this.breakpoints.delete(id);
    return true;
  }

  /** List all active software breakpoints. */
  listBreakpoints(): BreakpointListEntry[] {
    return Array.from(this.breakpoints.values()).map((bp) => ({
      id: bp.id,
      address: bp.address,
      access: bp.access,
      size: bp.size,
      enabled: bp.enabled,
      hitCount: 0,
    }));
  }

  /** Wait for a software breakpoint hit. */
  async waitForHit(timeoutMs?: number): Promise<BreakpointHit | null> {
    const timeout = timeoutMs ?? BREAKPOINT_HIT_TIMEOUT_MS;
    const deadline = Date.now() + timeout;

    while (Date.now() < deadline) {
      const remaining = Math.max(100, deadline - Date.now());
      const evt = WaitForDebugEvent(Math.min(remaining, 500));
      if (!evt) continue;

      let hit: BreakpointHit | null = null;
      let handlerError: unknown;
      let handlerFailed = false;
      try {
        if (evt.exceptionCode === EXCEPTION_CODE.BREAKPOINT) {
          hit = this.processBreakpointHit(evt.threadId, evt.processId, evt.exceptionAddress);
        } else if (evt.exceptionCode === EXCEPTION_CODE.SINGLE_STEP) {
          this.handleSingleStep(evt.threadId, evt.processId);
        }
      } catch (error) {
        handlerFailed = true;
        handlerError = error;
      }

      // Always continue the event before returning: leaving it uncontinued
      // freezes the debuggee and prevents the follow-up SINGLE_STEP from
      // being delivered/re-armed.
      let continueError: unknown;
      let continueFailed = false;
      try {
        ContinueDebugEvent(evt.processId, evt.threadId, DBG.CONTINUE);
      } catch (error) {
        continueFailed = true;
        continueError = error;
      }
      if (handlerFailed) throw handlerError;
      if (continueFailed) throw continueError;
      if (hit) return hit;
    }

    return null;
  }

  /** Trace access: collect multiple hits. */
  async traceAccess(
    pid: number,
    address: string,
    access: BreakpointAccess,
    maxHits?: number,
    timeoutMs?: number,
  ): Promise<BreakpointHit[]> {
    const max = maxHits ?? BREAKPOINT_TRACE_MAX_HITS;
    const timeout = timeoutMs ?? BREAKPOINT_HIT_TIMEOUT_MS;
    const bp = await this.setBreakpoint(pid, address, access);
    const hits: BreakpointHit[] = [];
    const deadline = Date.now() + timeout;

    let operationError: unknown;
    let operationFailed = false;
    try {
      while (hits.length < max && Date.now() < deadline) {
        const remaining = Math.max(100, deadline - Date.now());
        const evt = WaitForDebugEvent(Math.min(remaining, 500));
        if (!evt) continue;

        let handlerError: unknown;
        let handlerFailed = false;
        try {
          if (evt.exceptionCode === EXCEPTION_CODE.BREAKPOINT) {
            const hit = this.processBreakpointHit(
              evt.threadId,
              evt.processId,
              evt.exceptionAddress,
            );
            if (hit?.breakpointId === bp.id) {
              hits.push(hit);
            }
          } else if (evt.exceptionCode === EXCEPTION_CODE.SINGLE_STEP) {
            this.handleSingleStep(evt.threadId, evt.processId);
          }
        } catch (error) {
          handlerFailed = true;
          handlerError = error;
        }

        let continueError: unknown;
        let continueFailed = false;
        try {
          ContinueDebugEvent(evt.processId, evt.threadId, DBG.CONTINUE);
        } catch (error) {
          continueFailed = true;
          continueError = error;
        }
        if (handlerFailed) throw handlerError;
        if (continueFailed) throw continueError;
      }
    } catch (error) {
      operationFailed = true;
      operationError = error;
    }

    let cleanupError: unknown;
    let cleanupFailed = false;
    try {
      await this.removeBreakpoint(bp.id);
    } catch (error) {
      cleanupFailed = true;
      cleanupError = error;
    }
    if (operationFailed) throw operationError;
    if (cleanupFailed) throw cleanupError;
    return hits;
  }

  /** Check if a condition passes for a given breakpoint hit. Returns true if no condition set. */
  evaluateCondition(breakpointId: string, registers: Record<string, string>): boolean {
    const bp = this.breakpoints.get(breakpointId);
    if (!bp?.condition) return true;

    try {
      // Lazy-load ConditionEvaluator to avoid circular deps
      const {
        evaluateBreakpointCondition,
        buildConditionContext,
      } = require('./ConditionEvaluator');
      return evaluateBreakpointCondition(bp.condition, buildConditionContext(registers));
    } catch {
      return false;
    }
  }

  // ── Private ──

  private restoreBytes(pid: number, bp: ActiveSoftBreakpoint): void {
    const handle = openProcessForMemory(pid, true);
    let operationError: unknown;
    try {
      for (const saved of bp.savedBytes) {
        writeProtectedInstructionByte(handle, saved.address, saved.original);
      }
    } catch (error) {
      operationError = error;
      throw error;
    } finally {
      closeHandlePreservingError(handle, operationError);
    }
  }

  private hasBreakpointsForPid(pid: number): boolean {
    return Array.from(this.breakpoints.values()).some((bp) => bp.pid === pid);
  }

  private rearmBreakpoint(bp: ActiveSoftBreakpoint): void {
    let handle: bigint;
    try {
      handle = openProcessForMemory(bp.pid, true);
    } catch {
      return;
    }
    try {
      for (const saved of bp.savedBytes) {
        try {
          writeProtectedInstructionByte(handle, saved.address, INT3_BYTE, saved.original);
        } catch {
          // Preserve the original event-processing error. Rearming is best effort.
        }
      }
    } finally {
      try {
        CloseHandle(handle);
      } catch {
        // Preserve the original event-processing error.
      }
    }
  }

  private processBreakpointHit(
    threadId: number,
    processId: number,
    exceptionAddress?: bigint,
  ): BreakpointHit | null {
    // Find which breakpoint was hit (match by address)
    const excAddr = exceptionAddress ?? 0n;
    let hitBp: ActiveSoftBreakpoint | undefined;

    for (const bp of this.breakpoints.values()) {
      if (bp.pid !== processId) continue;
      const bpAddr = BigInt(bp.address);
      if (bpAddr === excAddr) {
        hitBp = bp;
        break;
      }
    }

    if (!hitBp) return null;

    let hThread: bigint;
    try {
      hThread = openThreadForDebug(threadId);
    } catch {
      return null;
    }

    let threadSuspended = false;
    let originalByteRestored = false;
    let threadResumed = false;
    let handlerError: unknown;
    try {
      SuspendThread(hThread);
      threadSuspended = true;
      const ctxBuf = GetThreadContext(hThread, CONTEXT_FLAGS.ALL);
      const ctx = parseContext(ctxBuf);

      // Restore original byte
      const handle = openProcessForMemory(processId, true);
      let memoryError: unknown;
      try {
        for (const saved of hitBp.savedBytes) {
          writeProtectedInstructionByte(handle, saved.address, saved.original);
        }
        originalByteRestored = true;
      } catch (error) {
        memoryError = error;
        throw error;
      } finally {
        closeHandlePreservingError(handle, memoryError);
      }

      // Enable single-step (arch-aware: EFLAGS.TF on x64, PSTATE.SS on ARM64)
      setSingleStepFlag(ctxBuf, true);
      // Set PC back to the INT3 address so the restored original instruction runs
      writeContext(ctxBuf, { rip: excAddr, contextFlags: CONTEXT_FLAGS.ALL });
      SetThreadContext(hThread, ctxBuf);
      this.pendingSingleSteps.add(this.threadKey(processId, threadId));
      ResumeThread(hThread);
      threadSuspended = false;
      threadResumed = true;

      const registers = {
        rax: toHex(ctx.rax),
        rbx: toHex(ctx.rbx),
        rcx: toHex(ctx.rcx),
        rdx: toHex(ctx.rdx),
        rsi: toHex(ctx.rsi),
        rdi: toHex(ctx.rdi),
        rsp: toHex(ctx.rsp),
        rbp: toHex(ctx.rbp),
        r8: toHex(ctx.r8),
        r9: toHex(ctx.r9),
        r10: toHex(ctx.r10),
        r11: toHex(ctx.r11),
        r12: toHex(ctx.r12),
        r13: toHex(ctx.r13),
        r14: toHex(ctx.r14),
        r15: toHex(ctx.r15),
        rip: toHex(ctx.rip),
        rflags: `0x${ctx.eflags.toString(16).toUpperCase()}`,
      };

      return {
        breakpointId: hitBp.id,
        address: hitBp.address,
        accessAddress: hitBp.address,
        instructionAddress: toHex(ctx.rip),
        threadId,
        accessType: hitBp.access,
        timestamp: Date.now(),
        registers,
      };
    } catch (error) {
      handlerError = error;
      if (originalByteRestored && !threadResumed) {
        this.pendingSingleSteps.delete(this.threadKey(processId, threadId));
        this.rearmBreakpoint(hitBp);
      }
      throw error;
    } finally {
      if (threadSuspended) {
        try {
          ResumeThread(hThread);
        } catch {
          /* best-effort resume when context/memory operation fails */
        }
      }
      closeHandlePreservingError(hThread, handlerError);
    }
  }

  /**
   * On SINGLE_STEP: the original instruction has executed. Re-write 0xCC
   * across armed breakpoints owned by `processId` using a writable handle.
   */
  private handleSingleStep(threadId: number, processId: number): void {
    const key = this.threadKey(processId, threadId);
    if (!this.pendingSingleSteps.has(key)) {
      return;
    }
    this.pendingSingleSteps.delete(key);

    let contextError: unknown;
    let hThread: bigint | undefined;
    try {
      hThread = openThreadForDebug(threadId);
      try {
        const ctxBuf = GetThreadContext(hThread, CONTEXT_FLAGS.ALL);
        setSingleStepFlag(ctxBuf, false);
        SetThreadContext(hThread, ctxBuf);
      } catch (error) {
        contextError = error;
      } finally {
        try {
          CloseHandle(hThread);
        } catch (error) {
          if (!contextError) contextError = error;
        }
      }
    } catch (error) {
      contextError = error;
    }

    const processBreakpoints = Array.from(this.breakpoints.values()).filter(
      (bp) => bp.pid === processId,
    );
    if (processBreakpoints.length === 0) {
      if (contextError) throw contextError;
      return;
    }

    let rearmError: unknown;
    let handle: bigint | undefined;
    try {
      handle = openProcessForMemory(processId, true);
      for (const bp of processBreakpoints) {
        for (const saved of bp.savedBytes) {
          try {
            writeProtectedInstructionByte(handle, saved.address, INT3_BYTE);
          } catch (error) {
            if (!rearmError) rearmError = error;
          }
        }
      }
    } finally {
      if (handle !== undefined) {
        try {
          CloseHandle(handle);
        } catch (error) {
          if (!rearmError) rearmError = error;
        }
      }
    }
    if (contextError) throw contextError;
    if (rearmError) throw rearmError;
  }
}

export const softwareBreakpointEngine = new SoftwareBreakpointEngine();
