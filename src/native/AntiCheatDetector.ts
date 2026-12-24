/**
 * Anti-Cheat / Anti-Debug Detection Engine.
 *
 * Scans processes for anti-debug mechanisms, guard pages, and code integrity
 * checks by analyzing imports, memory regions, and section hashes.
 *
 * @module AntiCheatDetector
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { logger } from '@utils/logger';
import { enumerateProcessModules, type ProcessModuleEntry } from './processModules';
import {
  openProcessForMemory,
  CloseHandle,
  ReadProcessMemory,
  VirtualQueryEx,
  PAGE,
} from '@native/Win32API';
import { PEAnalyzer } from '@native/PEAnalyzer';
import { USERSPACE_MAX_ADDRESS } from '@src/constants';
import type {
  AntiCheatDetection,
  AntiCheatMechanism,
  AntiCheatDetectorOptions,
  GuardPageInfo,
  GuardPageScanResult,
  IntegrityCheckInfo,
  IntegrityScanResult,
} from './AntiCheatDetector.types';

// ── Known anti-debug API imports ──

const ANTI_DEBUG_IMPORTS: {
  dll: string;
  funcs: {
    name: string;
    mechanism: AntiCheatMechanism;
    confidence: AntiCheatDetection['confidence'];
    bypass: string;
  }[];
}[] = [
  {
    dll: 'kernel32.dll',
    funcs: [
      {
        name: 'IsDebuggerPresent',
        mechanism: 'anti_debug_api',
        confidence: 'high',
        bypass: 'Hook IsDebuggerPresent to return 0, or patch PEB.BeingDebugged field',
      },
      {
        name: 'CheckRemoteDebuggerPresent',
        mechanism: 'anti_debug_api',
        confidence: 'high',
        bypass: 'Hook CheckRemoteDebuggerPresent to set output to FALSE and return TRUE',
      },
      {
        name: 'OutputDebugStringA',
        mechanism: 'exception_based',
        confidence: 'low',
        bypass: 'May be used for anti-debug timing — monitor for exception handler abuse',
      },
      {
        name: 'GetTickCount',
        mechanism: 'timing_check',
        confidence: 'low',
        bypass: 'Hook GetTickCount to return consistent delta values',
      },
      {
        name: 'GetTickCount64',
        mechanism: 'timing_check',
        confidence: 'low',
        bypass: 'Hook GetTickCount64 to return consistent delta values',
      },
      {
        name: 'QueryPerformanceCounter',
        mechanism: 'timing_check',
        confidence: 'medium',
        bypass: 'Hook QPC to filter out debugging time deltas',
      },
    ],
  },
  {
    dll: 'ntdll.dll',
    funcs: [
      {
        name: 'NtQueryInformationProcess',
        mechanism: 'ntquery_debug',
        confidence: 'high',
        bypass:
          'Hook NtQueryInformationProcess: return 0 for ProcessDebugPort (7), ProcessDebugObjectHandle (30), ' +
          'ProcessDebugFlags (31)',
      },
      {
        name: 'NtSetInformationThread',
        mechanism: 'thread_hiding',
        confidence: 'medium',
        bypass: 'Hook NtSetInformationThread: intercept ThreadHideFromDebugger (0x11) calls',
      },
      {
        name: 'NtClose',
        mechanism: 'exception_based',
        confidence: 'low',
        bypass: 'NtClose with invalid handle detects debugger via exception — hook to suppress',
      },
      {
        name: 'RtlGetNtGlobalFlags',
        mechanism: 'heap_flags',
        confidence: 'medium',
        bypass: 'Clear NtGlobalFlag (FLG_HEAP_*) in PEB at offset 0xBC (x64)',
      },
    ],
  },
];

const DR_CHECK_IMPORTS = ['GetThreadContext', 'SetThreadContext'];

const DEFAULT_LIMITS = {
  guardPageMaxRegions: 20_000,
  guardPageTimeoutMs: 2_000,
  integrityMaxModules: 32,
  integrityMaxSections: 128,
  integrityMaxBytes: 16 * 1024 * 1024,
  integrityMaxSectionBytes: 2 * 1024 * 1024,
  integrityTimeoutMs: 3_000,
  timingMaxModules: 8,
  timingMaxBytes: 4 * 1024 * 1024,
  timingTimeoutMs: 2_000,
} as const;

// Well-known system DLLs whose .text sections legitimately use RDTSC for perf.
// Skipping them cuts false positives from the timing-instruction scan.
const SYSTEM_DLL_RE =
  /^(kernel32|ntdll|kernelbase|win32u|user32|gdi32|advapi32|msvcrt|ucrtbase|shell32|ole32|combase|msvcp)/i;

// ── AntiCheatDetector Class ──

export class AntiCheatDetector {
  private peAnalyzer = new PEAnalyzer();
  private readonly options: Required<AntiCheatDetectorOptions>;

  constructor(options: AntiCheatDetectorOptions = {}) {
    this.options = { ...DEFAULT_LIMITS, ...options };
  }

  /**
   * Scan process for anti-debug / anti-cheat mechanisms by analyzing imports.
   */
  async detect(pid: number): Promise<AntiCheatDetection[]> {
    const detections: AntiCheatDetection[] = [];
    const hProcess = openProcessForMemory(pid);

    try {
      const modules = this.enumerateModules(hProcess);

      for (const mod of modules) {
        try {
          const imports = await this.peAnalyzer.parseImports(pid, mod.base);

          for (const imp of imports) {
            const dllLower = imp.dllName.toLowerCase();

            // Check anti-debug imports
            for (const knownDll of ANTI_DEBUG_IMPORTS) {
              if (dllLower.includes(knownDll.dll.toLowerCase().replace('.dll', ''))) {
                for (const func of knownDll.funcs) {
                  if (imp.functions.some((f) => f.name === func.name)) {
                    detections.push({
                      mechanism: func.mechanism,
                      confidence: func.confidence,
                      location: `import:${func.name}`,
                      moduleName: mod.name,
                      details: `${mod.name} imports ${func.name} from ${imp.dllName}`,
                      bypassSuggestion: func.bypass,
                    });
                  }
                }
              }
            }

            // Check DR register manipulation (hardware breakpoint detection)
            for (const func of imp.functions) {
              if (DR_CHECK_IMPORTS.includes(func.name)) {
                detections.push({
                  mechanism: 'hardware_breakpoint',
                  confidence: 'medium',
                  location: `import:${func.name}`,
                  moduleName: mod.name,
                  details: `${mod.name} imports ${func.name} — may check debug registers for hardware breakpoints`,
                  bypassSuggestion:
                    'Hook GetThreadContext to zero out DR0-DR3 and DR6/DR7 before returning',
                });
              }
            }
          }
        } catch (e) {
          logger.debug(`Import scan skipped for ${mod.name}: ${e}`);
        }
      }
    } finally {
      CloseHandle(hProcess);
    }

    // Runtime timing-instruction scan: detects embedded RDTSC/RDTSCP in
    // non-system module .text sections — a common anti-debug technique that
    // avoids the API imports checked above. Best-effort; low confidence because
    // legitimate performance code also uses these instructions.
    detections.push(...(await this.scanTimingInstructions(pid)));

    return detections;
  }

  /**
   * Scan a single executable section buffer for 2-byte RDTSC (0F 31) and
   * 3-byte RDTSCP (0F 01 F9) instructions up to `remainingHits`.
   *
   * @param mem - Raw executable section bytes.
   * @param sectionBase - Virtual base address of the section.
   * @param moduleName - Owning PE module name.
   * @param sectionName - Section header name (e.g. `.text`).
   * @param remainingHits - Remaining per-module detection quota.
   * @returns Matched timing-instruction detections.
   */
  private scanSectionBufferForTimingOpcodes(
    mem: Buffer,
    sectionBase: bigint,
    moduleName: string,
    sectionName: string,
    remainingHits: number,
  ): AntiCheatDetection[] {
    const OPCODE_TWO_BYTE_ESCAPE = 0x0f;
    const OPCODE_RDTSC_SECOND = 0x31;
    const OPCODE_RDTSCP_SECOND = 0x01;
    const OPCODE_RDTSCP_THIRD = 0xf9;

    const hits: AntiCheatDetection[] = [];
    for (let i = 0; i < mem.length - 1 && hits.length < remainingHits; i += 1) {
      if (mem.at(i) !== OPCODE_TWO_BYTE_ESCAPE) continue;
      const secondByte = mem.at(i + 1);
      const isRdtsc = secondByte === OPCODE_RDTSC_SECOND;
      const isRdtscp =
        i + 2 < mem.length &&
        secondByte === OPCODE_RDTSCP_SECOND &&
        mem.at(i + 2) === OPCODE_RDTSCP_THIRD;
      if (!isRdtscp && !isRdtsc) continue;

      const addr = sectionBase + BigInt(i);
      const mnemonic = isRdtscp ? 'RDTSCP' : 'RDTSC';
      hits.push({
        mechanism: 'timing_check',
        confidence: 'low',
        location: `0x${addr.toString(16)}`,
        moduleName,
        details: `${mnemonic} instruction in ${sectionName} of ${moduleName} — may be a timing-based anti-debug check or legitimate performance measurement.`,
        bypassSuggestion:
          'RDTSC/RDTSCP timing can be trapped via a VEH or hypervisor RDTSC interception. Verify the surrounding code before patching — may be benign performance instrumentation.',
      });
      i += isRdtscp ? 2 : 1;
    }
    return hits;
  }

  /**
   * Scan non-system module .text sections for embedded RDTSC (0F 31) and
   * RDTSCP (0F 01 F9) instructions.
   *
   * Modern anti-debug/anti-cheat code frequently reads the timestamp counter
   * directly via RDTSC to measure instruction-level timing deltas — this evades
   * the import-table scan in {@link detect} entirely because no API is imported.
   * This pass surfaces such embedded timing probes as `timing_check` detections
   * with `low` confidence (RDTSC is also used by legitimate perf code, hence the
   * conservative rating and a per-module hit cap to avoid flooding).
   */
  async scanTimingInstructions(pid: number): Promise<AntiCheatDetection[]> {
    const detections: AntiCheatDetection[] = [];
    const hProcess = openProcessForMemory(pid);
    const startedAt = Date.now();
    let bytesScanned = 0;

    try {
      const modules = this.enumerateModules(hProcess);
      const targets = modules
        .filter((m) => !SYSTEM_DLL_RE.test(m.name))
        .slice(0, this.options.timingMaxModules);

      for (const mod of targets) {
        if (this.isTimedOut(startedAt, this.options.timingTimeoutMs)) break;
        try {
          const sections = await this.peAnalyzer.listSections(pid, mod.base);
          let modHits = 0;

          const MAX_TIMING_HITS_PER_MODULE = 8;
          for (const sec of sections) {
            if (!sec.isExecutable || modHits >= MAX_TIMING_HITS_PER_MODULE) continue;
            const secRva = parseInt(sec.virtualAddress, 16);
            const secSize = Math.min(sec.virtualSize, this.options.timingMaxBytes);
            if (secSize <= 0) continue;
            if (bytesScanned + secSize > this.options.timingMaxBytes) break;

            const sectionBase = BigInt(mod.base) + BigInt(secRva);
            const mem = ReadProcessMemory(hProcess, sectionBase, secSize);
            bytesScanned += secSize;

            const found = this.scanSectionBufferForTimingOpcodes(
              mem,
              sectionBase,
              mod.name,
              sec.name,
              MAX_TIMING_HITS_PER_MODULE - modHits,
            );
            detections.push(...found);
            modHits += found.length;
          }
        } catch (e) {
          logger.debug(`Timing instruction scan skipped for ${mod.name}: ${e}`);
        }
      }
    } finally {
      CloseHandle(hProcess);
    }

    return detections;
  }
  async findGuardPages(pid: number): Promise<GuardPageInfo[]> {
    return (await this.scanGuardPages(pid)).guardPages;
  }

  async scanGuardPages(pid: number): Promise<GuardPageScanResult> {
    const guardPages: GuardPageInfo[] = [];
    const hProcess = openProcessForMemory(pid);
    const startedAt = Date.now();
    const stats = {
      scannedRegions: 0,
      queryFailures: 0,
      durationMs: 0,
      timedOut: false,
      truncated: false,
      maxRegions: this.options.guardPageMaxRegions,
      timeoutMs: this.options.guardPageTimeoutMs,
    };

    try {
      const modules = this.enumerateModules(hProcess);
      let address = 0n;
      const maxAddress = USERSPACE_MAX_ADDRESS; // Windows x64 user-mode ceiling

      while (address < maxAddress) {
        if (this.isTimedOut(startedAt, stats.timeoutMs)) {
          stats.timedOut = true;
          stats.truncated = true;
          break;
        }
        if (stats.scannedRegions >= stats.maxRegions) {
          stats.truncated = true;
          break;
        }

        try {
          const result = VirtualQueryEx(hProcess, address);
          if (!result.success) break;
          const mbi = result.info;
          const nextAddress = mbi.BaseAddress + mbi.RegionSize;

          stats.scannedRegions += 1;

          if ((mbi.Protect & PAGE.GUARD) !== 0) {
            // Find which module this belongs to
            let moduleName: string | null = null;
            for (const mod of modules) {
              const modBase = BigInt(mod.base);
              if (mbi.BaseAddress >= modBase && mbi.BaseAddress < modBase + BigInt(mod.size)) {
                moduleName = mod.name;
                break;
              }
            }

            guardPages.push({
              address: `0x${mbi.BaseAddress.toString(16)}`,
              size: Number(mbi.RegionSize),
              moduleName,
              nearbySymbol: null,
            });
          }

          if (mbi.RegionSize <= 0n || nextAddress <= address || nextAddress <= mbi.BaseAddress) {
            stats.truncated = true;
            break;
          }

          address = nextAddress;
        } catch {
          stats.queryFailures += 1;
          address += 0x1000n;
        }
      }
    } finally {
      stats.durationMs = Date.now() - startedAt;
      CloseHandle(hProcess);
    }

    return { guardPages, stats };
  }

  /**
   * Check code section integrity by comparing disk vs memory hashes.
   */
  async checkIntegrity(pid: number, moduleName?: string): Promise<IntegrityCheckInfo[]> {
    return (await this.scanIntegrity(pid, moduleName)).sections;
  }

  async scanIntegrity(pid: number, moduleName?: string): Promise<IntegrityScanResult> {
    const results: IntegrityCheckInfo[] = [];
    const hProcess = openProcessForMemory(pid);
    const startedAt = Date.now();
    const stats = {
      scannedModules: 0,
      scannedSections: 0,
      hashedBytes: 0,
      skippedModules: 0,
      skippedSections: 0,
      durationMs: 0,
      timedOut: false,
      truncated: false,
      maxModules: this.options.integrityMaxModules,
      maxSections: this.options.integrityMaxSections,
      maxBytes: this.options.integrityMaxBytes,
      timeoutMs: this.options.integrityTimeoutMs,
    };
    let stopScan = false;

    try {
      const modules = this.enumerateModules(hProcess);
      const targets = moduleName
        ? modules.filter((m) => m.name.toLowerCase().includes(moduleName.toLowerCase()))
        : modules;

      for (const mod of targets) {
        if (this.shouldStopIntegrityScan(stats, startedAt)) {
          if (this.isTimedOut(startedAt, stats.timeoutMs)) {
            stats.timedOut = true;
          }
          stats.truncated = true;
          break;
        }

        stats.scannedModules += 1;

        try {
          const diskData = await fs.readFile(mod.path);
          const sections = await this.peAnalyzer.listSections(pid, mod.base);

          for (const sec of sections) {
            if (this.shouldStopIntegrityScan(stats, startedAt)) {
              if (this.isTimedOut(startedAt, stats.timeoutMs)) {
                stats.timedOut = true;
              }
              stats.truncated = true;
              stopScan = true;
              break;
            }

            // Check executable sections (code — inline hooks) AND read-only
            // initialized-data sections (.rdata — where the IAT lives). IAT
            // hooks modify .rdata, not .text, so a .text-only integrity scan
            // silently misses them. pe-sieve checks all initialized sections;
            // we include .rdata here to close that gap. Writable sections
            // (.data) are excluded because they change during normal execution.
            const isReadOnlyData = sec.isReadable && !sec.isWritable && !sec.isExecutable;
            if (!sec.isExecutable && !isReadOnlyData) continue;

            const secRva = parseInt(sec.virtualAddress, 16);
            const secSize = Math.min(sec.virtualSize, sec.rawSize);
            if (secSize <= 0) continue;
            if (secSize > this.options.integrityMaxSectionBytes) {
              stats.skippedSections += 1;
              continue;
            }
            if (stats.hashedBytes + secSize > stats.maxBytes) {
              stats.truncated = true;
              stopScan = true;
              break;
            }

            // Read memory bytes
            const memBytes = ReadProcessMemory(
              hProcess,
              BigInt(mod.base) + BigInt(secRva),
              secSize,
            );

            // Read disk bytes (need RVA → file offset conversion)
            const diskOffset = this.rvaToFileOffset(diskData, secRva);
            if (diskOffset < 0 || diskOffset + secSize > diskData.length) continue;
            const diskBytes = diskData.subarray(diskOffset, diskOffset + secSize);

            const memoryHash = createHash('sha256').update(memBytes).digest('hex');
            const diskHash = createHash('sha256').update(diskBytes).digest('hex');

            results.push({
              sectionName: sec.name,
              moduleName: mod.name,
              diskHash,
              memoryHash,
              isModified: memoryHash !== diskHash,
            });
            stats.scannedSections += 1;
            stats.hashedBytes += secSize;
          }
        } catch (e) {
          stats.skippedModules += 1;
          logger.debug(`Integrity check skipped for ${mod.name}: ${e}`);
        }

        if (stopScan) break;
      }
    } finally {
      stats.durationMs = Date.now() - startedAt;
      CloseHandle(hProcess);
    }

    return { sections: results, stats };
  }

  // ── Private Helpers ──

  private enumerateModules(hProcess: bigint): ProcessModuleEntry[] {
    return enumerateProcessModules(hProcess);
  }

  private rvaToFileOffset(peData: Buffer, rva: number): number {
    // Delegate to PEAnalyzer's shared parser — section-header offsets are
    // PE/COFF-spec constants owned there (single source of truth).
    return this.peAnalyzer.rvaToFileOffset(peData, rva);
  }

  private isTimedOut(startedAt: number, timeoutMs: number): boolean {
    return Date.now() - startedAt >= timeoutMs;
  }

  private shouldStopIntegrityScan(
    stats: {
      scannedModules: number;
      scannedSections: number;
      hashedBytes: number;
      maxModules: number;
      maxSections: number;
      maxBytes: number;
      timeoutMs: number;
    },
    startedAt: number,
  ): boolean {
    return (
      this.isTimedOut(startedAt, stats.timeoutMs) ||
      stats.scannedModules >= stats.maxModules ||
      stats.scannedSections >= stats.maxSections ||
      stats.hashedBytes >= stats.maxBytes
    );
  }
}

export const antiCheatDetector = new AntiCheatDetector();
