/**
 * MemoryManager — Encapsulates guest memory management extracted from CpuEngine.
 *
 * Manages:
 * - Mapped memory regions (base, size, data)
 * - Fast-path region lookup cache
 * - Symbol table (name → vaddr mapping)
 * - Load/store operations with automatic region lookup
 */

interface MappedRegion {
  base: number;
  size: number;
  data: Uint8Array;
}

export type ReadHook = (address: number, length: number) => Uint8Array | null;

/** Default per-emulator guest physical memory allocation budget (256 MiB). */
const DEFAULT_MAX_MAPPED_MEMORY_BYTES = 256 * 1024 * 1024;

export class MemoryManager {
  private readonly regions: MappedRegion[] = [];
  private readonly regionsByBase: MappedRegion[] = [];
  private lastRegion: MappedRegion | undefined;
  private regionFastPathSafe = true;
  private totalMappedBytes = 0;
  private readonly maxMappedBytes: number;
  /** Exported dynamic symbols (name → vaddr), populated by loadElf. */
  private readonly symbols = new Map<string, number>();
  /** Optional read hook for shadow memory. If returns non-null, use shadow data. */
  readHook: ReadHook | null = null;

  /**
   * Write-protected address ranges. Any store/STR to these ranges is silently dropped.
   * Each entry: { base: number, size: number }
   */
  private readonly writeProtectRegions: { base: number; size: number }[] = [];

  constructor(maxMappedBytes = DEFAULT_MAX_MAPPED_MEMORY_BYTES) {
    this.maxMappedBytes = maxMappedBytes;
  }

  // ── Memory region management ──

  /**
   * Release all mapped regions, symbols, hooks, and write protections and restore initial allocator state.
   */
  reset(): void {
    this.regions.length = 0;
    this.regionsByBase.length = 0;
    this.lastRegion = undefined;
    this.regionFastPathSafe = true;
    this.totalMappedBytes = 0;
    this.readHook = null;
    this.clearWriteProtect();
    this.clearSymbols();
  }

  /**
   * Map a zero-filled region of guest memory.
   * @param address - Base address of the region
   * @param size - Size in bytes
   */
  mapMemory(address: number, size: number): void {
    this.ensureBudget(size);
    this.addRegion({ base: address, size, data: new Uint8Array(size) });
  }

  /**
   * Write bytes (machine code or data) into a mapped region.
   * @param address - Starting address
   * @param bytes - Data to write
   */
  writeCode(address: number, bytes: Uint8Array): void {
    if (this.isWriteProtected(address, bytes.length)) return;
    const region = this.findRegion(address, bytes.length, true);
    region.data.set(bytes, address - region.base);
  }

  private ensureBudget(additionalBytes: number): void {
    if (!Number.isFinite(additionalBytes) || additionalBytes < 0) {
      throw new RangeError(`Invalid guest memory mapping size: ${additionalBytes}`);
    }
    if (this.totalMappedBytes + additionalBytes > this.maxMappedBytes) {
      throw new Error(
        `Emulator memory budget exceeded: cannot map ${additionalBytes} bytes ` +
          `(mapped=${this.totalMappedBytes}, limit=${this.maxMappedBytes})`,
      );
    }
  }

  /**
   * Add a pre-allocated region to the memory map.
   * @param region - Region to add
   */
  addRegion(region: MappedRegion): void {
    this.ensureBudget(region.size);
    if (
      this.regionFastPathSafe &&
      this.regions.some((existing) => regionsOverlap(existing, region.base, region.size))
    ) {
      this.regionFastPathSafe = false;
      this.lastRegion = undefined;
      this.regionsByBase.length = 0;
    }
    this.regions.push(region);
    this.totalMappedBytes += region.size;
    if (this.regionFastPathSafe) insertRegionByBase(this.regionsByBase, region);
  }

  /**
   * Find a region containing [address, address+length).
   *
   * Read callers consult the shadow-memory `readHook`; write callers must pass
   * `forWrite` so stores land in real mapped memory instead of mutating the
   * synthesized shadow overlay.
   * @throws Error if no region contains the range
   */
  findRegion(address: number, length: number, forWrite = false): MappedRegion {
    // Check read hook (shadow memory) first — reads only.
    if (!forWrite && this.readHook) {
      const shadow = this.readHook(address, length);
      if (shadow) return { base: address, size: shadow.length, data: shadow };
    }
    return this.findMappedRegion(address, length);
  }

  /**
   * Region lookup for the instruction fetch in the run loop. Shadows are a
   * data-read overlay, so fetching through them would cost a full shadow-map
   * scan per emulated instruction; this skips the read hook entirely.
   */
  findRegionForFetch(address: number, length: number): MappedRegion {
    return this.findMappedRegion(address, length);
  }

  private findMappedRegion(address: number, length: number): MappedRegion {
    const cached = this.lastRegion;
    if (
      this.regionFastPathSafe &&
      cached &&
      address >= cached.base &&
      address + length <= cached.base + cached.size
    ) {
      return cached;
    }
    if (this.regionFastPathSafe) {
      const indexed = findRegionByBase(this.regionsByBase, address, length);
      if (indexed) {
        this.lastRegion = indexed;
        return indexed;
      }
    }
    for (const region of this.regions) {
      if (address >= region.base && address + length <= region.base + region.size) {
        if (this.regionFastPathSafe) this.lastRegion = region;
        return region;
      }
    }
    throw new Error(`Unmapped memory access at 0x${address.toString(16)} (len ${length})`);
  }

  // ── Load/Store operations ──

  /**
   * Read a little-endian unsigned integer of `bytes` width from guest memory.
   * @param address - Starting address
   * @param bytes - Number of bytes (1, 2, 4, or 8)
   * @returns The loaded value as BigInt
   */
  loadValue(address: number, bytes: number): bigint {
    const region = this.findRegion(address, bytes);
    const data = region.data;
    const offset = address - region.base;
    // Wide reads go through a cached DataView: one getBigUint64/getUint32
    // instead of `bytes` BigInt shifts and heap BigInts on every LDR/LDP.
    if (bytes === 8) return viewOf(data).getBigUint64(offset, true);
    if (bytes === 4) return BigInt(viewOf(data).getUint32(offset, true));
    let value = 0n;
    let cursor = offset;
    for (let i = 0; i < bytes; i++) {
      value |= BigInt(data[cursor++]!) << BigInt(i * 8);
    }
    return value;
  }

  /**
   * Write the low `bytes` of `value` to guest memory, little-endian.
   * @param address - Starting address
   * @param bytes - Number of bytes (1, 2, 4, or 8)
   * @param value - Value to write
   */
  storeValue(address: number, bytes: number, value: bigint): void {
    if (this.isWriteProtected(address, bytes)) return;
    const region = this.findRegion(address, bytes, true);
    const data = region.data;
    const offset = address - region.base;
    // Same single-op write as loadValue; asUintN reproduces the old loop's
    // truncation of over-wide and negative values byte-for-byte.
    if (bytes === 8) {
      viewOf(data).setBigUint64(offset, BigInt.asUintN(64, value), true);
      return;
    }
    if (bytes === 4) {
      viewOf(data).setUint32(offset, Number(BigInt.asUintN(32, value)), true);
      return;
    }
    let v = value;
    let cursor = offset;
    for (let i = 0; i < bytes; i++) {
      data[cursor++] = Number(v & 0xffn);
      v >>= 8n;
    }
  }

  /**
   * Read bytes from guest memory.
   * @param address - Starting address
   * @param length - Number of bytes to read
   * @returns A copy of the bytes
   */
  readMemory(address: number, length: number): Uint8Array {
    const region = this.findRegion(address, length);
    const offset = address - region.base;
    return region.data.slice(offset, offset + length);
  }

  /**
   * Write bytes to guest memory.
   * @param address - Starting address
   * @param bytes - Data to write
   */
  writeMemory(address: number, bytes: Uint8Array): void {
    if (this.isWriteProtected(address, bytes.length)) return;
    const region = this.findRegion(address, bytes.length, true);
    const offset = address - region.base;
    region.data.set(bytes, offset);
  }

  // ── Write-protect API ──

  /**
   * Add a write-protected address range. Any store/STR to this range is silently dropped.
   * Useful for preventing runtime self-modifying code from corrupting patches.
   * @param base - Start address of protected range
   * @param size - Size in bytes
   */
  addWriteProtect(base: number, size: number): void {
    this.writeProtectRegions.push({ base, size });
  }

  /**
   * Clear all write-protected ranges.
   */
  clearWriteProtect(): void {
    this.writeProtectRegions.length = 0;
  }

  /**
   * Check if an address range overlaps any write-protected region.
   */
  private isWriteProtected(address: number, length: number): boolean {
    for (const wp of this.writeProtectRegions) {
      if (address < wp.base + wp.size && wp.base < address + length) {
        return true;
      }
    }
    return false;
  }

  // ── Symbol table ──

  /**
   * Add a symbol to the symbol table.
   * @param name - Symbol name
   * @param vaddr - Virtual address
   */
  addSymbol(name: string, vaddr: number): void {
    this.symbols.set(name, vaddr);
  }

  /**
   * Lookup a symbol by name.
   * @param name - Symbol name
   * @returns Virtual address or undefined if not found
   */
  findSymbol(name: string): number | undefined {
    return this.symbols.get(name);
  }

  /**
   * Check if a symbol exists.
   * @param name - Symbol name
   */
  hasSymbol(name: string): boolean {
    return this.symbols.has(name);
  }

  /**
   * Get all symbol names.
   */
  getSymbolNames(): string[] {
    return [...this.symbols.keys()];
  }

  /**
   * Clear the symbol table.
   */
  clearSymbols(): void {
    this.symbols.clear();
  }

  // ── Diagnostic/Debug ──

  /**
   * Dump a region of memory as a hex string.
   * @param address - Starting address
   * @param length - Number of bytes
   * @returns Hex string (no 0x prefix)
   */
  dumpMemory(address: number, length: number): string {
    const bytes = this.readMemory(address, length);
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
}

// ── Helper functions ──

/**
 * DataView cache keyed by the backing Uint8Array. Region data is stable, so a
 * view is created once and reused by every wide load/store; a WeakMap keeps
 * shadow-overlay and short-lived buffers collectable.
 */
const dataViews = new WeakMap<Uint8Array, DataView>();

function viewOf(data: Uint8Array): DataView {
  let view = dataViews.get(data);
  if (view === undefined) {
    view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    dataViews.set(data, view);
  }
  return view;
}

function regionsOverlap(region: MappedRegion, base: number, size: number): boolean {
  return base < region.base + region.size && region.base < base + size;
}

function insertRegionByBase(sorted: MappedRegion[], region: MappedRegion): void {
  const idx = sorted.findIndex((r) => r.base > region.base);
  if (idx === -1) sorted.push(region);
  else sorted.splice(idx, 0, region);
}

function findRegionByBase(
  sorted: MappedRegion[],
  address: number,
  length: number,
): MappedRegion | undefined {
  let left = 0;
  let right = sorted.length - 1;
  while (left <= right) {
    const mid = (left + right) >>> 1;
    const region = sorted[mid]!;
    if (address >= region.base && address + length <= region.base + region.size) {
      return region;
    }
    if (address < region.base) {
      right = mid - 1;
    } else {
      left = mid + 1;
    }
  }
  return undefined;
}
