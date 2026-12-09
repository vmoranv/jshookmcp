/**
 * Memory operation handlers — read/write/scan/audit/protection/filtered/batch/dump/regions.
 */

import { logger } from '@utils/logger';
import type { MemoryOperationHost, ProcessHandlerDeps } from './shared-types';
import {
  requireString,
  requirePositiveNumber,
  normalizePatternType,
  getOptionalPid,
  getOptionalString,
  getOptionalBinaryEncoding,
  getOptionalPositiveNumber,
  getWriteSize,
  normalizeBinaryEncoding,
} from '../handlers.base.types';
import { resolvePidOrAttachedRenderer } from '@server/runtime/renderer-pid';
import { MEMORY_ENUM_REGIONS_RETURN_LIMIT } from '@src/constants';
import { readEnvString } from '@src/config/environment';

const INJECTION_ENV_GATE = 'JSHOOK_INJECTION_ENABLE';

/**
 * Cross-process memory writes require an explicit opt-in.
 *
 * `pid` is optional on these tools and falls back to the attached Chrome
 * renderer, so without this gate a caller can mutate another process's memory
 * with no argument identifying the target.
 */
function assertInjectionEnabled(): void {
  if (readEnvString(INJECTION_ENV_GATE, '') !== '1') {
    throw new Error(
      `Memory write tools require ${INJECTION_ENV_GATE}=1 environment variable. ` +
        `Set this to enable memory_write and memory_batch_write.`,
    );
  }
}

type AuditedMemoryOperation = 'memory_read' | 'memory_write' | 'memory_scan';
type MemoryToolResponse = {
  content: Array<{
    type: 'text';
    text: string;
  }>;
};
type MemoryPatch = {
  address: string;
  data: string;
  encoding?: 'hex' | 'base64';
};

/**
 * Page budget for memory_list_regions. Even filtered to committed memory a
 * Chromium renderer has a few thousand regions, and every entry costs a text
 * line in the response; the cap keeps one listing from eating the context
 * window while `summary` still reports the true totals.
 */
const LIST_REGIONS_DEFAULT_LIMIT = 2000;

/** The subset of a region record this file reads; native and PowerShell shapes both fit. */
interface RegionRecord {
  baseAddress?: unknown;
  size?: unknown;
  state?: unknown;
  protection?: unknown;
  /** macOS `vmmap` names the field `protect` ('rw-'), not `protection`. */
  protect?: unknown;
  isReadable?: unknown;
  isExecutable?: unknown;
  type?: unknown;
}

function readRegionSize(region: RegionRecord): number {
  const size = Number(region.size);
  return Number.isFinite(size) && size > 0 ? size : 0;
}

function readRegionProtection(region: RegionRecord): string {
  if (typeof region.protection === 'string') return region.protection;
  if (typeof region.protect === 'string') return region.protect;
  return '';
}

/**
 * Native states are COMMITTED/RESERVED/FREE; PowerShell uses COMMIT/RESERVE/FREE.
 * macOS `vmmap` reports no state at all — it lists mapped regions and marks the
 * unmapped gaps with an all-dash protection string, so that is the only signal
 * available. Without this branch every Darwin row would be UNKNOWN and a state
 * filter would return an empty list.
 */
function regionState(region: RegionRecord): string {
  if (typeof region.state !== 'string') {
    if (typeof region.protect === 'string') {
      return /^[-?]+$/.test(region.protect) ? 'FREE' : 'COMMITTED';
    }
    return 'UNKNOWN';
  }
  const state = region.state.toUpperCase();
  return state === 'COMMIT' ? 'COMMITTED' : state === 'RESERVE' ? 'RESERVED' : state;
}

function isExecutableRegion(region: RegionRecord): boolean {
  if (region.isExecutable === true) return true;
  return /X/i.test(readRegionProtection(region));
}

interface RegionSummary {
  totalRegions: number;
  totalBytes: number;
  returnedRegions: number;
  truncated: boolean;
  byState: Record<string, { regions: number; bytes: number }>;
  executableRegions: number;
  readableRegions: number;
  writableExecutableRegions: number;
}

function summarizeRegions(
  regions: RegionRecord[],
  returnedRegions: number,
  truncated: boolean,
): RegionSummary {
  const summary: RegionSummary = {
    totalRegions: regions.length,
    totalBytes: 0,
    returnedRegions,
    truncated,
    byState: {},
    executableRegions: 0,
    readableRegions: 0,
    writableExecutableRegions: 0,
  };

  for (const region of regions) {
    const size = readRegionSize(region);
    summary.totalBytes += size;

    const state = regionState(region);
    const bucket = summary.byState[state] ?? { regions: 0, bytes: 0 };
    bucket.regions += 1;
    bucket.bytes += size;
    summary.byState[state] = bucket;

    const executable = isExecutableRegion(region);
    if (executable) summary.executableRegions += 1;
    if (region.isReadable === true) summary.readableRegions += 1;

    // Protection strings are not consistently cased across backends: Win32
    // reports 'PAGE_EXECUTE_READWRITE' while Linux /proc maps and macOS vmmap
    // give the shorthand 'rwxp' / 'rwx'. Case-sensitive 'W' misses every
    // non-Windows W+X mapping, which silently under-reports the one category
    // an attacker most cares about. Darwin also names the field `protect`.
    const protection = readRegionProtection(region);
    if (executable && /W/i.test(protection)) {
      summary.writableExecutableRegions += 1;
    }
  }

  return summary;
}

export class MemoryOperationHandlers {
  private readonly memoryManager: ProcessHandlerDeps['memoryManager'];
  private readonly processManager: ProcessHandlerDeps['processManager'];
  private readonly platform: string;
  private readonly host: MemoryOperationHost;
  private readonly ctx?: ProcessHandlerDeps['ctx'];

  constructor(deps: ProcessHandlerDeps, host: MemoryOperationHost) {
    this.memoryManager = deps.memoryManager;
    this.processManager = deps.processManager;
    this.platform = deps.platform;
    this.host = host;
    this.ctx = deps.ctx;
  }

  async handleMemoryRead(args: Record<string, unknown>): Promise<MemoryToolResponse> {
    const startedAt = Date.now();
    try {
      const pid = await this.resolvePid(args.pid);
      const address = requireString(args.address, 'address');
      const size = requirePositiveNumber(args.size, 'size');

      const availability = await this.memoryManager.checkAvailability();
      if (!availability.available) {
        return this.auditedUnavailableResponse({
          operation: 'memory_read',
          pid,
          address,
          size,
          startedAt,
          reason: availability.reason,
          extra: {
            requestedAddress: address,
            requestedSize: size,
          },
        });
      }

      const result = await this.memoryManager.readMemory(pid, address, size);
      return this.auditedResultResponse({
        operation: 'memory_read',
        pid,
        address,
        size,
        startedAt,
        result,
        payload: {
          success: result.success,
          data: result.data,
          error: result.error,
          pid,
          address,
          size,
          platform: this.platform,
        },
      });
    } catch (error) {
      logger.error('Memory read failed:', error);
      return this.auditedExceptionResponse({
        operation: 'memory_read',
        pid: getOptionalPid(args.pid) ?? null,
        address: getOptionalString(args.address) ?? null,
        size: getOptionalPositiveNumber(args.size) ?? null,
        startedAt,
        error,
      });
    }
  }

  async handleMemoryWrite(args: Record<string, unknown>): Promise<MemoryToolResponse> {
    const startedAt = Date.now();
    try {
      assertInjectionEnabled();
      const pid = await this.resolvePid(args.pid);
      const address = requireString(args.address, 'address');
      const data = requireString(args.data, 'data');
      const encoding = normalizeBinaryEncoding(args.encoding, 'encoding') ?? 'hex';
      const size = getWriteSize(data, encoding);

      const availability = await this.memoryManager.checkAvailability();
      if (!availability.available) {
        return this.auditedUnavailableResponse({
          operation: 'memory_write',
          pid,
          address,
          size,
          startedAt,
          reason: availability.reason,
          extra: {
            requestedAddress: address,
            dataLength: data.length,
            encoding,
          },
        });
      }

      const result = await this.memoryManager.writeMemory(pid, address, data, encoding);
      return this.auditedResultResponse({
        operation: 'memory_write',
        pid,
        address,
        size,
        startedAt,
        result,
        payload: {
          success: result.success,
          bytesWritten: result.bytesWritten,
          error: result.error,
          pid,
          address,
          dataLength: data.length,
          encoding,
          platform: this.platform,
        },
      });
    } catch (error) {
      logger.error('Memory write failed:', error);
      const data = getOptionalString(args.data);
      const encoding = getOptionalBinaryEncoding(args.encoding) ?? 'hex';
      return this.auditedExceptionResponse({
        operation: 'memory_write',
        pid: getOptionalPid(args.pid) ?? null,
        address: getOptionalString(args.address) ?? null,
        size: data ? getWriteSize(data, encoding) : null,
        startedAt,
        error,
      });
    }
  }

  async handleMemoryScan(args: Record<string, unknown>): Promise<MemoryToolResponse> {
    const startedAt = Date.now();
    try {
      const pid = await this.resolvePid(args.pid);
      const pattern = requireString(args.pattern, 'pattern');
      const patternType = normalizePatternType(args.patternType);
      const suspendTarget = args.suspendTarget === true;

      const availability = await this.memoryManager.checkAvailability();
      if (!availability.available) {
        return this.auditedUnavailableResponse({
          operation: 'memory_scan',
          pid,
          address: null,
          size: null,
          startedAt,
          reason: availability.reason,
          extra: {
            requestedPattern: pattern,
            patternType,
            addresses: [],
          },
        });
      }

      const result = await this.memoryManager.scanMemory(pid, pattern, patternType, suspendTarget);
      return this.auditedResultResponse({
        operation: 'memory_scan',
        pid,
        address: null,
        size: null,
        startedAt,
        result,
        payload: {
          success: result.success,
          addresses: result.addresses,
          error: result.error,
          pid,
          pattern,
          patternType,
          platform: this.platform,
          stats: result.stats,
          // Coverage comes from the native scanner. Its absence means the scan
          // ran on a backend that cannot count regions — say so instead of
          // letting a zero-hit result read as proof of absence. Which fallback
          // that is depends on the platform (the PowerShell enumerator is
          // Windows-only), so the hint stays backend-neutral.
          coverage: result.coverage ?? null,
          coverageAvailable: result.coverage !== undefined,
          coverageHint:
            result.coverage === undefined && result.success
              ? 'Scan coverage is unavailable on this backend: a zero-hit result is not evidence that the pattern is absent.'
              : undefined,
        },
      });
    } catch (error) {
      logger.error('Memory scan failed:', error);
      return this.auditedExceptionResponse({
        operation: 'memory_scan',
        pid: getOptionalPid(args.pid) ?? null,
        address: null,
        size: null,
        startedAt,
        error,
      });
    }
  }

  async handleMemoryAuditExport(args: Record<string, unknown>): Promise<MemoryToolResponse> {
    try {
      const entries = this.host.exportMemoryAuditEntries();
      const clear = args.clear === true;
      const count = this.host.getMemoryAuditCount();

      if (clear) {
        this.host.clearMemoryAuditEntries();
      }

      return this.jsonResponse({
        success: true,
        count,
        cleared: clear,
        entries,
      });
    } catch (error) {
      logger.error('Memory audit export failed:', error);
      return this.errorResponse(error);
    }
  }

  async handleMemoryCheckProtection(args: Record<string, unknown>): Promise<MemoryToolResponse> {
    try {
      const pid = await this.resolvePid(args.pid);
      const address = requireString(args.address, 'address');
      const result = await this.memoryManager.checkMemoryProtection(pid, address);
      return this.jsonResponse(result);
    } catch (error) {
      logger.error('Memory check protection failed:', error);
      return this.errorResponse(error);
    }
  }

  async handleMemoryScanFiltered(args: Record<string, unknown>): Promise<MemoryToolResponse> {
    try {
      const pid = await this.resolvePid(args.pid);
      const pattern = requireString(args.pattern, 'pattern');
      const addresses = this.requireStringArray(args.addresses, 'addresses');
      const patternType = normalizePatternType(args.patternType);
      if (addresses.length === 0) {
        return this.jsonResponse({
          success: false,
          error: 'addresses must contain at least one address',
        });
      }

      const availability = await this.memoryManager.checkAvailability();
      if (!availability.available) {
        return this.unavailableResponse(pid, availability.reason);
      }

      const result = await this.memoryManager.scanMemoryFiltered(
        pid,
        pattern,
        addresses,
        patternType,
      );
      return this.jsonResponse(result);
    } catch (error) {
      logger.error('Memory scan filtered failed:', error);
      return this.errorResponse(error);
    }
  }

  async handleMemoryBatchWrite(args: Record<string, unknown>): Promise<MemoryToolResponse> {
    try {
      assertInjectionEnabled();
      const pid = await this.resolvePid(args.pid);
      const patches = this.requirePatches(args.patches);
      // An empty batch performs no OS write, so it must not require elevated
      // memory access just to report success with zero results.
      if (patches.length === 0) {
        return this.jsonResponse({ success: true, results: [] });
      }

      const availability = await this.memoryManager.checkAvailability();
      if (!availability.available) {
        return this.unavailableResponse(pid, availability.reason);
      }

      const result = await this.memoryManager.batchMemoryWrite(pid, patches);
      return this.jsonResponse(result);
    } catch (error) {
      logger.error('Memory batch write failed:', error);
      return this.errorResponse(error);
    }
  }

  async handleMemoryDumpRegion(args: Record<string, unknown>): Promise<MemoryToolResponse> {
    try {
      const pid = await this.resolvePid(args.pid);
      const address = requireString(args.address, 'address');
      const size = requirePositiveNumber(args.size, 'size');
      const outputPath = requireString(args.outputPath, 'outputPath');

      this.ensureRelativeOutputPath(outputPath);

      const result = await this.memoryManager.dumpMemoryRegion(pid, address, size, outputPath);
      return this.jsonResponse(result);
    } catch (error) {
      logger.error('Memory dump region failed:', error);
      return this.errorResponse(error);
    }
  }

  /**
   * Address map for a process. A 64-bit Chromium renderer has ~7k raw regions
   * of which most are multi-gigabyte FREE holes, so returning the raw list is
   * thousands of lines that drown the answer. Defaults to committed memory,
   * reports the true totals in `summary`, and caps the list.
   */
  async handleMemoryListRegions(args: Record<string, unknown>): Promise<MemoryToolResponse> {
    try {
      const pid = await this.resolvePid(args.pid);
      const result = await this.memoryManager.enumerateRegions(pid);
      if (!result.success) {
        return this.jsonResponse(result);
      }

      const regions = (Array.isArray(result.regions) ? result.regions : []) as RegionRecord[];
      const stateFilter = this.parseRegionStateFilter(args.state);
      const includeFree = args.includeFree === true;
      const executableOnly = args.executableOnly === true;
      const requestedLimit = getOptionalPositiveNumber(args.maxRegions);
      const maxRegions =
        requestedLimit !== undefined
          ? Math.min(Math.floor(requestedLimit), MEMORY_ENUM_REGIONS_RETURN_LIMIT)
          : LIST_REGIONS_DEFAULT_LIMIT;

      const selected = regions.filter((region) => {
        if (executableOnly && !isExecutableRegion(region)) return false;
        const state = regionState(region);
        if (stateFilter !== undefined) return state === stateFilter;
        // FREE holes are the bulk of the list and never useful as an address
        // map; UNKNOWN (fixtures without a state) is kept rather than guessed.
        return includeFree || state !== 'FREE';
      });

      // Two independent caps can cut the list: the enumerator (the PowerShell
      // walker stops at MEMORY_ENUM_REGIONS_RETURN_LIMIT / MEMORY_SCAN_MAX_REGIONS)
      // and the handler's own maxRegions slice. Reporting only the second one
      // makes a source-capped enumeration look like the complete address map.
      const sourceTruncated = result.truncated === true;
      const truncated = selected.length > maxRegions || sourceTruncated;
      const listed = truncated ? selected.slice(0, maxRegions) : selected;

      return this.jsonResponse({
        ...result,
        // Echo the resolved pid: on the auto-discovery path the caller omitted
        // it, and without this the address map cannot be tied back to a process.
        pid,
        regions: listed,
        count: listed.length,
        truncation: {
          truncated,
          matchedRegions: selected.length,
          maxRegions,
          sourceTruncated,
          hint: sourceTruncated
            ? 'The region enumerator hit its own source limit, so summary totals cover only the regions it returned. Narrow with state / executableOnly.'
            : truncated
              ? 'Narrow with state / executableOnly, or raise maxRegions.'
              : undefined,
        },
        summary: summarizeRegions(regions, listed.length, truncated),
        filters: {
          state: stateFilter ?? 'committed-and-reserved',
          includeFree,
          executableOnly,
          maxRegions,
        },
      });
    } catch (error) {
      logger.error('Memory list regions failed:', error);
      return this.errorResponse(error);
    }
  }

  /** `state` accepts both native (COMMITTED) and PowerShell (COMMIT) spellings. */
  private parseRegionStateFilter(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') return undefined;
    const normalized = regionState({ state: value.trim() });
    return normalized === '' || normalized === 'ALL' ? undefined : normalized;
  }

  private jsonResponse(payload: unknown): MemoryToolResponse {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  }

  private errorResponse(error: unknown): MemoryToolResponse {
    return this.jsonResponse({
      success: false,
      error: this.errorMessage(error),
    });
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private async resolvePid(value: unknown): Promise<number> {
    return await resolvePidOrAttachedRenderer(value, this.processManager, this.ctx);
  }

  private async auditedUnavailableResponse(params: {
    operation: AuditedMemoryOperation;
    pid: number;
    address: string | null;
    size: number | null;
    startedAt: number;
    reason?: string;
    extra?: Record<string, unknown>;
  }): Promise<MemoryToolResponse> {
    const errorMessage = params.reason ?? 'Memory operations not available';
    const diagnostics = await this.host.safeBuildMemoryDiagnostics({
      pid: params.pid,
      address: params.address ?? undefined,
      size: params.size ?? undefined,
      operation: params.operation,
      error: errorMessage,
    });

    this.host.recordMemoryAudit({
      operation: params.operation,
      pid: params.pid,
      address: params.address,
      size: params.size,
      result: 'failure',
      error: errorMessage,
      durationMs: Date.now() - params.startedAt,
    });

    return this.jsonResponse({
      success: false,
      message: 'Memory operations not available',
      reason: params.reason,
      platform: this.platform,
      pid: params.pid,
      ...(params.address !== null ? { address: params.address } : {}),
      ...(params.size !== null ? { size: params.size } : {}),
      ...params.extra,
      diagnostics,
    });
  }

  private async auditedResultResponse(params: {
    operation: AuditedMemoryOperation;
    pid: number;
    address: string | null;
    size: number | null;
    startedAt: number;
    result: {
      success: boolean;
      error?: string;
    };
    payload: Record<string, unknown>;
  }): Promise<MemoryToolResponse> {
    const diagnostics = !params.result.success
      ? await this.host.safeBuildMemoryDiagnostics({
          pid: params.pid,
          address: params.address ?? undefined,
          size: params.size ?? undefined,
          operation: params.operation,
          error: params.result.error,
        })
      : undefined;

    this.host.recordMemoryAudit({
      operation: params.operation,
      pid: params.pid,
      address: params.address,
      size: params.size,
      result: params.result.success ? 'success' : 'failure',
      error: params.result.error,
      durationMs: Date.now() - params.startedAt,
    });

    if (!params.result.success) {
      params.payload.diagnostics = diagnostics;
    }

    return this.jsonResponse(params.payload);
  }

  private async auditedExceptionResponse(params: {
    operation: AuditedMemoryOperation;
    pid: number | null;
    address: string | null;
    size: number | null;
    startedAt: number;
    error: unknown;
  }): Promise<MemoryToolResponse> {
    const errorMessage = this.errorMessage(params.error);
    const diagnostics = await this.host.safeBuildMemoryDiagnostics({
      pid: params.pid ?? undefined,
      address: params.address ?? undefined,
      size: params.size ?? undefined,
      operation: params.operation,
      error: errorMessage,
    });

    this.host.recordMemoryAudit({
      operation: params.operation,
      pid: params.pid,
      address: params.address,
      size: params.size,
      result: 'failure',
      error: errorMessage,
      durationMs: Date.now() - params.startedAt,
    });

    return this.jsonResponse({
      success: false,
      error: errorMessage,
      diagnostics,
    });
  }

  private unavailableResponse(pid: number, reason?: string): MemoryToolResponse {
    return this.jsonResponse({
      success: false,
      message: 'Memory operations not available',
      reason,
      platform: this.platform,
      pid,
    });
  }

  private requireStringArray(value: unknown, fieldName: string): string[] {
    if (!Array.isArray(value)) {
      throw new Error(`${fieldName} must be an array of strings`);
    }

    return value.map((entry, index) => requireString(entry, `${fieldName}[${index}]`));
  }

  private requirePatches(value: unknown): MemoryPatch[] {
    if (!Array.isArray(value)) {
      throw new Error('patches must be an array');
    }

    return value.map((entry, index) => {
      if (entry === null || typeof entry !== 'object') {
        throw new Error(`patches[${index}] must be an object`);
      }

      const patch = entry as Record<string, unknown>;
      const encoding = normalizeBinaryEncoding(patch.encoding, `patches[${index}].encoding`);
      return {
        address: requireString(patch.address, `patches[${index}].address`),
        data: requireString(patch.data, `patches[${index}].data`),
        ...(encoding ? { encoding } : {}),
      };
    });
  }

  private ensureRelativeOutputPath(outputPath: string): void {
    if (/^[/\\]/.test(outputPath) || /\.\./.test(outputPath) || /^[A-Za-z]:/.test(outputPath)) {
      throw new Error(
        'outputPath must be a relative path without parent directory traversal or drive letters',
      );
    }
  }
}
