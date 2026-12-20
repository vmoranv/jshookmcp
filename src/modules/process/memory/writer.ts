/**
 * Memory Writer - platform-specific write implementations + batch write
 */

import { logger } from '@utils/logger';
import { nativeMemoryManager } from '@native/NativeMemoryManager';
import { isKoffiBindingUsable } from '@native/Win32API';
import { MEMORY_MAX_WRITE_BYTES, MEMORY_WRITE_TIMEOUT_MS } from '@src/constants';
import {
  execAsync,
  executePowerShellScript,
  type Platform,
  type MemoryWriteResult,
  type MemoryProtectionInfo,
  type MemoryPatch,
} from '@modules/process/memory/types';

// ── Windows ──

async function writeMemoryWindows(
  pid: number,
  address: bigint,
  data: Buffer,
): Promise<MemoryWriteResult> {
  try {
    const hexData = data.toString('hex').toUpperCase();

    const psScript = `
        Add-Type @"
          using System;
          using System.Runtime.InteropServices;
          using System.ComponentModel;

          public class MemoryWriter {
            [DllImport("kernel32.dll", SetLastError = true)]
            public static extern IntPtr OpenProcess(int access, bool inherit, int pid);

            [DllImport("kernel32.dll", SetLastError = true)]
            public static extern bool WriteProcessMemory(IntPtr hProcess, IntPtr addr, byte[] buffer, int size, out int written);

            [DllImport("kernel32.dll", SetLastError = true)]
            public static extern bool CloseHandle(IntPtr handle);

            const int PROCESS_VM_WRITE = 0x0020;
            const int PROCESS_VM_OPERATION = 0x0008;

            public static int WriteMemory(int pid, ulong address, string hexData) {
              IntPtr hProcess = OpenProcess(PROCESS_VM_WRITE | PROCESS_VM_OPERATION, false, pid);
              if (hProcess == IntPtr.Zero) {
                int error = Marshal.GetLastWin32Error();
                throw new Win32Exception(error, "Failed to open process. Run as Administrator.");
              }

              try {
                byte[] buffer = new byte[hexData.Length / 2];
                for (int i = 0; i < hexData.Length; i += 2) {
                  buffer[i / 2] = Convert.ToByte(hexData.Substring(i, 2), 16);
                }

                int bytesWritten;
                IntPtr targetPtr = unchecked((IntPtr)(long)address);
                bool success = WriteProcessMemory(hProcess, targetPtr, buffer, buffer.Length, out bytesWritten);

                if (!success) {
                  int error = Marshal.GetLastWin32Error();
                  throw new Win32Exception(error, "Failed to write memory");
                }

                return bytesWritten;
              } finally {
                CloseHandle(hProcess);
              }
            }
          }
"@

        try {
          $bytesWritten = [MemoryWriter]::WriteMemory(${pid}, [Convert]::ToUInt64("${address}", 16), "${hexData}")
          @{ success = $true; bytesWritten = $bytesWritten } | ConvertTo-Json -Compress
        } catch {
          @{ success = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
        }
      `;

    const { stdout } = await executePowerShellScript(psScript, { maxBuffer: 1024 * 1024 });

    const trimmed = stdout.trim();
    if (!trimmed) throw new Error('PowerShell returned empty output');
    const result = JSON.parse(trimmed);
    return {
      success: result.success,
      bytesWritten: result.bytesWritten,
      error: result.error,
    };
  } catch (error) {
    logger.error('Windows memory write failed:', error);
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : 'PowerShell execution failed. Run as Administrator.',
    };
  }
}

// ── Linux ──

let linuxProvider: import('@native/platform/PlatformMemoryAPI.js').PlatformMemoryAPI | null = null;
let linuxProviderChecked = false;

async function getLinuxProvider(): Promise<
  import('@native/platform/PlatformMemoryAPI.js').PlatformMemoryAPI | null
> {
  if (linuxProviderChecked) return linuxProvider;
  try {
    const { createPlatformProvider } = await import('@native/platform/factory.js');
    const provider = createPlatformProvider();
    const avail = await provider.checkAvailability();
    if (avail.available) {
      linuxProvider = provider;
    }
  } catch {
    // provider not available on this platform
  }
  linuxProviderChecked = true;
  return linuxProvider;
}

/** @internal Reset cached provider for test isolation */
export function resetLinuxProviderCache(): void {
  linuxProvider = null;
  linuxProviderChecked = false;
}

async function writeMemoryLinux(
  pid: number,
  address: bigint,
  data: Buffer,
): Promise<MemoryWriteResult> {
  // ── Native fast-path: direct /proc/pid/mem write (no sudo needed for same-user processes) ──
  // The native provider passes the address as the pwrite offset (a JS number);
  // above 2^53 that rounds to a different offset, so skip it and let the `dd`
  // fallback (whose seek= consumes the full 64-bit integer) handle it exactly.
  try {
    const provider = address <= MAX_SAFE_OFFSET ? await getLinuxProvider() : null;
    if (provider) {
      const handle = provider.openProcess(pid, true);
      try {
        const result = await provider.writeMemory(handle, address, data);
        logger.debug('Native Linux memory write succeeded');
        return { success: true, bytesWritten: result.bytesWritten };
      } finally {
        provider.closeProcess(handle);
      }
    }
  } catch (nativeErr) {
    logger.debug('Native Linux write failed, falling back to dd:', nativeErr);
  }

  // ── Fallback: dd via /proc/pid/mem (may require root) ──
  try {
    const hexData = data.toString('hex');

    const { stderr } = await execAsync(
      `printf "${hexData}" | xxd -r -p | dd of=/proc/${pid}/mem bs=1 seek=${address} conv=notrunc`,
      { maxBuffer: 1024 * 1024, timeout: MEMORY_WRITE_TIMEOUT_MS },
    );

    if (stderr && /error|denied|cannot/i.test(stderr)) {
      return {
        success: false,
        error:
          'Memory write failed. Requires ptrace access or root. Check kernel.yama.ptrace_scope if access denied.',
      };
    }

    return {
      success: true,
      bytesWritten: data.length,
    };
  } catch (error) {
    logger.error('Linux memory write failed:', error);
    return {
      success: false,
      error:
        'Memory write failed. Requires ptrace access or root (check kernel.yama.ptrace_scope).',
    };
  }
}

// ── macOS ──

async function writeMemoryMac(
  pid: number,
  address: bigint,
  data: Buffer,
  checkProtectionFn: (pid: number, address: string) => Promise<MemoryProtectionInfo>,
): Promise<MemoryWriteResult> {
  if (address === 0n) {
    return { success: false, error: 'Invalid address: null pointer (0x0)' };
  }
  if (data.length === 0 || data.length > MEMORY_MAX_WRITE_BYTES) {
    return {
      success: false,
      error: `Invalid write size: must be 1–${MEMORY_MAX_WRITE_BYTES} bytes`,
    };
  }
  const addrHex = `0x${address.toString(16)}`;

  // ── Native fast-path: task_for_pid + mach_vm_write (zero-pause) ──
  try {
    const { createPlatformProvider } = await import('@native/platform/factory.js');
    const provider = createPlatformProvider();
    const avail = await provider.checkAvailability();
    if (avail.available) {
      const handle = provider.openProcess(pid, true);
      try {
        const result = await provider.writeMemory(handle, address, data);
        logger.debug('Native Mach memory write succeeded (zero-pause)');
        return { success: true, bytesWritten: result.bytesWritten };
      } finally {
        provider.closeProcess(handle);
      }
    }
  } catch (nativeErr) {
    logger.debug('Native Mach write failed, falling back to lldb:', nativeErr);
  }

  // ── Fallback: lldb subprocess (pauses target briefly) ──
  const prot = await checkProtectionFn(pid, addrHex);
  if (!prot.success) {
    return { success: false, error: `Cannot verify memory region: ${prot.error}` };
  }
  if (!prot.isWritable) {
    return {
      success: false,
      error: `Address ${addrHex} is not writable (protection: ${prot.protection ?? 'unknown'})`,
    };
  }

  try {
    const hexBytes = Array.from(data)
      .map((b) => `0x${b.toString(16).padStart(2, '0')}`)
      .join(' ');
    const { stdout } = await execAsync(
      `lldb --batch -p ${pid} -o "memory write ${addrHex} ${hexBytes}" -o "process detach"`,
      { timeout: MEMORY_WRITE_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
    );
    if (stdout.includes('error:')) {
      const errLine = stdout.split('\n').find((l) => l.includes('error:')) ?? stdout;
      return { success: false, error: `lldb memory write failed: ${errLine.trim()}` };
    }
    return { success: true, bytesWritten: data.length };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// ── Public dispatchers ──

/** Strict hex address pattern — rejects embedded shell metacharacters. */
const HEX_ADDR = /^(?:0[xX])?[0-9a-fA-F]{1,16}$/;

/** Highest address that fits a JS number without rounding (pwrite offset limit). */
const MAX_SAFE_OFFSET = BigInt(Number.MAX_SAFE_INTEGER);

function parseHexAddressBigInt(address: string): bigint | null {
  if (!HEX_ADDR.test(address)) {
    return null;
  }
  const normalized =
    address.startsWith('0x') || address.startsWith('0X') ? address : `0x${address}`;
  try {
    return BigInt(normalized);
  } catch {
    return null;
  }
}

export async function writeMemory(
  platform: Platform,
  pid: number,
  address: string,
  data: string,
  encoding: 'hex' | 'base64' = 'hex',
  checkProtectionFn: (pid: number, address: string) => Promise<MemoryProtectionInfo>,
): Promise<MemoryWriteResult> {
  try {
    const addrBig = parseHexAddressBigInt(address);
    if (addrBig === null) {
      return { success: false, error: 'Invalid address format. Use hex like "0x12345678"' };
    }

    let buffer: Buffer;
    try {
      if (encoding === 'base64') {
        buffer = Buffer.from(data, 'base64');
      } else {
        const cleanHex = data.replace(/\s/g, '');
        buffer = Buffer.from(cleanHex, 'hex');
      }
    } catch {
      return { success: false, error: `Invalid ${encoding} data` };
    }

    if (buffer.length === 0 || buffer.length > MEMORY_MAX_WRITE_BYTES) {
      return {
        success: false,
        error:
          `Write size must be 1–${MEMORY_MAX_WRITE_BYTES} bytes (` +
          `${(MEMORY_MAX_WRITE_BYTES / 1024).toFixed(0)} KB)`,
      };
    }

    // Try native FFI first on Windows (10-100x faster). The native path only
    // recognises a lowercase `0x` prefix; pass the canonical 0x-prefixed form
    // (also tolerates bare hex and `0X...` input).
    if (platform === 'win32' && isKoffiBindingUsable()) {
      try {
        const result = await nativeMemoryManager.writeMemory(
          pid,
          `0x${addrBig.toString(16)}`,
          data,
          encoding,
        );
        if (result.success) {
          logger.debug('Native memory write succeeded');
          return result;
        }
        logger.warn('Native memory write failed, falling back to PowerShell:', result.error);
      } catch (nativeError) {
        logger.warn('Native memory write error, falling back to PowerShell:', nativeError);
      }
    }

    switch (platform) {
      case 'win32':
        return writeMemoryWindows(pid, addrBig, buffer);
      case 'linux':
        return writeMemoryLinux(pid, addrBig, buffer);
      case 'darwin':
        return writeMemoryMac(pid, addrBig, buffer, checkProtectionFn);
      default:
        return {
          success: false,
          error: `Memory operations not supported on platform: ${platform}`,
        };
    }
  } catch (error) {
    logger.error('Memory write failed:', error);
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const MAX_BATCH_PATCHES = 1000;

/**
 * Bounded write fan-out. Each write may fall back to a PowerShell spawn
 * (~200-400 ms), so 1000 serial patches cost minutes; a small window keeps the
 * spawn pressure sane while collapsing the wall clock.
 */
const MAX_BATCH_CONCURRENCY = 8;

type PatchRange = { start: bigint; end: bigint };

function resolvePatchRange(patch: MemoryPatch): PatchRange | null {
  const start = parseHexAddressBigInt(patch.address);
  if (start === null) {
    return null;
  }
  let buffer: Buffer;
  try {
    buffer =
      (patch.encoding ?? 'hex') === 'base64'
        ? Buffer.from(patch.data, 'base64')
        : Buffer.from(patch.data.replace(/\s/g, ''), 'hex');
  } catch {
    return null;
  }
  if (buffer.length === 0) {
    return null;
  }
  return { start, end: start + BigInt(buffer.length) };
}

/**
 * True when the batch may run out of order, i.e. when reordering could change
 * the final memory contents.
 *
 * Patches at disjoint addresses commute, so they are safe to run concurrently.
 * But two patches whose byte spans overlap (e.g. two writes to the same
 * address, or a wide write followed by a narrower one inside it) are
 * order-dependent: the serial loop guarantees "last patch wins", and nothing
 * else preserves that once the writes race. An unparseable patch is treated as
 * possibly overlapping everything, so such a batch stays serial.
 */
function hasOrderDependency(patches: readonly MemoryPatch[]): boolean {
  const ranges: PatchRange[] = [];
  for (const patch of patches) {
    const range = resolvePatchRange(patch);
    if (!range) {
      return true;
    }
    ranges.push(range);
  }
  // Sweep over start-sorted spans: any span overlapping its predecessor (or
  // any earlier span it reaches) makes the batch order-dependent.
  ranges.sort((a, b) => {
    if (a.start !== b.start) {
      return a.start < b.start ? -1 : 1;
    }
    if (a.end !== b.end) {
      return a.end < b.end ? -1 : 1;
    }
    return 0;
  });
  let maxEnd: bigint | null = null;
  for (const range of ranges) {
    if (maxEnd !== null && range.start < maxEnd) {
      return true;
    }
    if (maxEnd === null || range.end > maxEnd) {
      maxEnd = range.end;
    }
  }
  return false;
}

export async function batchMemoryWrite(
  pid: number,
  patches: MemoryPatch[],
  writeFn: (
    pid: number,
    address: string,
    data: string,
    encoding: 'hex' | 'base64',
  ) => Promise<MemoryWriteResult>,
): Promise<{
  success: boolean;
  results: { address: string; success: boolean; error?: string }[];
  error?: string;
}> {
  if (patches.length > MAX_BATCH_PATCHES) {
    return {
      success: false,
      results: [],
      error: `Too many patches (${patches.length}), max ${MAX_BATCH_PATCHES}`,
    };
  }
  const results: { address: string; success: boolean; error?: string }[] = [];

  if (hasOrderDependency(patches)) {
    // Order-dependent batch: keep the original serial semantics so a later
    // overlapping patch still wins.
    for (const patch of patches) {
      const result = await writeFn(pid, patch.address, patch.data, patch.encoding || 'hex');
      results.push({
        address: patch.address,
        success: result.success,
        error: result.error,
      });
    }
  } else {
    // Disjoint patches commute, so a bounded worker pool over a shared cursor
    // is safe. Results are written by patch index, which keeps `results` in
    // the caller's patch order regardless of completion order.
    const slots: { address: string; success: boolean; error?: string }[] = Array.from(
      { length: patches.length },
      () => ({ address: '', success: false }),
    );
    let cursor = 0;
    const workerCount = Math.min(patches.length, MAX_BATCH_CONCURRENCY);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < patches.length) {
          const index = cursor++;
          const patch = patches[index]!;
          const result = await writeFn(pid, patch.address, patch.data, patch.encoding || 'hex');
          slots[index] = {
            address: patch.address,
            success: result.success,
            error: result.error,
          };
        }
      }),
    );
    results.push(...slots);
  }

  const allSuccess = results.every((r) => r.success);
  return {
    success: allSuccess,
    results,
    error: allSuccess
      ? undefined
      : `Failed to write ${results.filter((r) => !r.success).length} of ${results.length} patches`,
  };
}
