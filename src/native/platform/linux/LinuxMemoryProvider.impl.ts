import fs from 'node:fs';
import { parseProcMaps } from './mapsParser.js';
import type { LinuxMemoryRegion } from './mapsParser.js';
import type { PlatformMemoryAPI } from '../PlatformMemoryAPI.js';
import {
  MemoryProtection,
  type AllocationResult,
  type MemoryReadResult,
  type MemoryRegionInfo,
  type MemoryWriteResult,
  type ModuleInfo,
  type PlatformAvailability,
  type ProcessHandle,
  type ProtectionChangeResult,
} from '../types.js';
import { remoteMmap, remoteMprotect, remoteMunmap } from './LinuxPtraceHelper.js';

export interface MemoryRegion {
  start: bigint;
  end: bigint;
  perms: string;
  path?: string;
}

function isLinuxRuntime(): boolean {
  return process.platform === 'linux';
}

function toProtection(perms: string): MemoryProtection {
  let protection = MemoryProtection.NoAccess;

  if (perms.includes('r')) {
    protection |= MemoryProtection.Read;
  }
  if (perms.includes('w')) {
    protection |= MemoryProtection.Write;
  }
  if (perms.includes('x')) {
    protection |= MemoryProtection.Execute;
  }

  return protection;
}

function toRegionInfo(region: MemoryRegion): MemoryRegionInfo {
  const protection = toProtection(region.perms);
  return {
    baseAddress: region.start,
    size: Number(region.end - region.start),
    protection,
    state: 'committed',
    type: region.path ? 'mapped' : 'private',
    isReadable: (protection & MemoryProtection.Read) !== 0,
    isWritable: (protection & MemoryProtection.Write) !== 0,
    isExecutable: (protection & MemoryProtection.Execute) !== 0,
  };
}

function normalizePattern(pattern: Buffer | string): Buffer {
  if (Buffer.isBuffer(pattern)) {
    return pattern;
  }

  if (pattern.startsWith('0x') && pattern.length % 2 === 0) {
    return Buffer.from(pattern.slice(2), 'hex');
  }

  return Buffer.from(pattern, 'utf8');
}

class LinuxMemoryProviderImpl implements PlatformMemoryAPI {
  private readonly pid: number;
  readonly platform = 'linux';

  /**
   * Parsed /proc/<pid>/maps for the handle that produced it, or null.
   *
   * A region walk calls queryRegion once per region (MemoryScanner.getFilteredRegions),
   * and each call used to re-read and re-parse the whole maps file. The snapshot is
   * keyed by the ProcessHandle object identity, and openProcess returns a fresh
   * object per scan, so the snapshot lives exactly as long as one scan and is
   * replaced on the next one — it cannot outlive its scan and serve stale regions.
   */
  private mapsSnapshot: { handle: ProcessHandle; regions: LinuxMemoryRegion[] } | null = null;

  constructor(pid: number = process.pid) {
    this.pid = pid;
  }

  isAvailable(): boolean {
    return isLinuxRuntime();
  }

  async read(address: bigint, size: number): Promise<Buffer> {
    const handle = this.openProcess(this.pid, false);
    return (await this.readMemory(handle, address, size)).data;
  }

  async write(address: bigint, data: Buffer): Promise<boolean> {
    const handle = this.openProcess(this.pid, true);
    const result = await this.writeMemory(handle, address, data);
    return result.bytesWritten === data.length;
  }

  async scan(pattern: Buffer | string): Promise<bigint[]> {
    const patternBuffer = normalizePattern(pattern);
    const handle = this.openProcess(this.pid, false);
    const regions = await this.queryRegions();
    const matches: bigint[] = [];

    for (const region of regions) {
      if (!region.perms.includes('r')) {
        continue;
      }

      const size = Number(region.end - region.start);
      if (size <= 0) {
        continue;
      }

      try {
        const buffer = (await this.readMemory(handle, region.start, size)).data;
        let offset = buffer.indexOf(patternBuffer);
        while (offset >= 0) {
          matches.push(region.start + BigInt(offset));
          offset = buffer.indexOf(patternBuffer, offset + 1);
        }
      } catch {
        continue;
      }
    }

    return matches;
  }

  async queryRegions(): Promise<MemoryRegion[]> {
    const mapsPath = `/proc/${this.pid}/maps`;
    const content = await fs.promises.readFile(mapsPath, 'utf8');
    const parsed = parseProcMaps(content);

    return parsed.map((region) => ({
      start: region.start,
      end: region.end,
      perms:
        `${region.permissions.read ? 'r' : '-'}${region.permissions.write ? 'w' : '-'}` +
        `${region.permissions.exec ? 'x' : '-'}${region.permissions.private ? 'p' : 's'}`,
      path: region.pathname || undefined,
    }));
  }

  async checkAvailability(): Promise<PlatformAvailability> {
    if (!this.isAvailable()) {
      return {
        available: false,
        platform: 'linux',
        reason: 'Not running on Linux',
      };
    }

    return {
      available: true,
      platform: 'linux',
    };
  }

  openProcess(pid: number, writeAccess: boolean): ProcessHandle {
    return {
      pid,
      writeAccess,
    };
  }

  closeProcess(_handle: ProcessHandle): void {
    this.mapsSnapshot = null;
  }

  async readMemory(
    handle: ProcessHandle,
    address: bigint,
    size: number,
  ): Promise<MemoryReadResult> {
    const memPath = `/proc/${handle.pid}/mem`;
    const fileDescriptor = await fs.promises.open(memPath, handle.writeAccess ? 'r+' : 'r');
    const buffer = Buffer.alloc(size);

    try {
      const { bytesRead } = await fileDescriptor.read(buffer, 0, size, Number(address));
      return {
        data: buffer.subarray(0, bytesRead),
        bytesRead,
      };
    } finally {
      await fileDescriptor.close();
    }
  }

  async writeMemory(
    handle: ProcessHandle,
    address: bigint,
    data: Buffer,
  ): Promise<MemoryWriteResult> {
    if (!handle.writeAccess) {
      throw new Error('LinuxMemoryProvider: write requires a writeAccess handle');
    }
    const memPath = `/proc/${handle.pid}/mem`;
    const fileDescriptor = await fs.promises.open(memPath, 'r+');

    try {
      const { bytesWritten } = await fileDescriptor.write(data, 0, data.length, Number(address));
      return {
        bytesWritten,
      };
    } finally {
      await fileDescriptor.close();
    }
  }

  queryRegion(handle: ProcessHandle, address: bigint): MemoryRegionInfo | null {
    const parsed = this.readMaps(handle);

    for (const region of parsed) {
      if (address >= region.start && address < region.end) {
        return toRegionInfo({
          start: region.start,
          end: region.end,
          perms:
            `${region.permissions.read ? 'r' : '-'}${region.permissions.write ? 'w' : '-'}` +
            `${region.permissions.exec ? 'x' : '-'}${region.permissions.private ? 'p' : 's'}`,
          path: region.pathname || undefined,
        });
      }
    }

    return null;
  }

  /**
   * Parsed /proc/<pid>/maps for a handle. A region walk calls queryRegion once per
   * region, so re-reading and re-parsing the file per call is O(regions x maps).
   * The snapshot is tied to the ProcessHandle object identity, which openProcess
   * mints fresh per scan, so it is bounded to a single scan: a new handle always
   * re-reads, and closeProcess drops it. No time-based TTL — a stale region list
   * would cause reads of unmapped memory.
   */
  private readMaps(handle: ProcessHandle): LinuxMemoryRegion[] {
    const snapshot = this.mapsSnapshot;
    if (snapshot && snapshot.handle === handle) {
      return snapshot.regions;
    }

    const mapsPath = `/proc/${handle.pid}/maps`;
    const regions = parseProcMaps(fs.readFileSync(mapsPath, 'utf8'));
    this.mapsSnapshot = { handle, regions };
    return regions;
  }

  /**
   * Bulk region listing from /proc/<pid>/maps. Unlike queryRegion, this does
   * not stop at the first unmapped gap (address 0 is never mapped).
   */
  enumerateRegions(handle: ProcessHandle): MemoryRegionInfo[] {
    // pid must be a positive integer: /proc/<pid>/maps is constructed from it,
    // and a non-integer or negative value would be a path-injection vector.
    if (!Number.isInteger(handle.pid) || handle.pid <= 0) {
      throw new Error(`Invalid process pid: ${handle.pid}`);
    }
    const parsed = parseProcMaps(fs.readFileSync(`/proc/${handle.pid}/maps`, 'utf8'));
    return parsed.map((region) =>
      toRegionInfo({
        start: region.start,
        end: region.end,
        perms:
          `${region.permissions.read ? 'r' : '-'}${region.permissions.write ? 'w' : '-'}` +
          `${region.permissions.exec ? 'x' : '-'}${region.permissions.private ? 'p' : 's'}`,
        path: region.pathname || undefined,
      }),
    );
  }

  changeProtection(
    handle: ProcessHandle,
    address: bigint,
    size: number,
    newProtection: MemoryProtection,
  ): ProtectionChangeResult {
    const oldRegion = this.queryRegion(handle, address);
    const oldProt = oldRegion?.protection ?? MemoryProtection.NoAccess;

    let linuxProt = 0;
    if (newProtection & MemoryProtection.Read) linuxProt |= 0x1;
    if (newProtection & MemoryProtection.Write) linuxProt |= 0x2;
    if (newProtection & MemoryProtection.Execute) linuxProt |= 0x4;

    remoteMprotect(handle.pid, address, size, linuxProt);
    this.mapsSnapshot = null;
    return { oldProtection: oldProt };
  }

  allocateMemory(
    handle: ProcessHandle,
    size: number,
    protection: MemoryProtection,
  ): AllocationResult {
    let linuxProt = 0;
    if (protection & MemoryProtection.Read) linuxProt |= 0x1;
    if (protection & MemoryProtection.Write) linuxProt |= 0x2;
    if (protection & MemoryProtection.Execute) linuxProt |= 0x4;

    const addr = remoteMmap(handle.pid, size, linuxProt);
    this.mapsSnapshot = null;
    return { address: addr };
  }

  freeMemory(handle: ProcessHandle, address: bigint, size: number): void {
    remoteMunmap(handle.pid, address, size);
    this.mapsSnapshot = null;
  }

  enumerateModules(handle: ProcessHandle): ModuleInfo[] {
    const mapsPath = `/proc/${handle.pid}/maps`;
    const content = fs.readFileSync(mapsPath, 'utf8');
    const parsed = parseProcMaps(content);
    const modules = new Map<string, ModuleInfo>();

    for (const region of parsed) {
      if (!region.pathname || region.pathname.startsWith('[')) {
        continue;
      }
      const existing = modules.get(region.pathname);
      if (existing) {
        const newSize = Number(region.end - existing.baseAddress);
        modules.set(region.pathname, {
          ...existing,
          size: newSize > existing.size ? newSize : existing.size,
        });
        continue;
      }

      modules.set(region.pathname, {
        name: region.pathname.split('/').pop() ?? region.pathname,
        baseAddress: region.start,
        size: Number(region.end - region.start),
      });
    }

    return [...modules.values()];
  }
}

export class LinuxMemoryProvider extends LinuxMemoryProviderImpl {}
