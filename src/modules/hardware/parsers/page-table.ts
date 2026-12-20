import type { PageTableLevel, PageTableWalk } from '../types';

export type PhysicalReader = (address: bigint, size: number) => Promise<Buffer | null>;

const ENTRY_SIZE = 8n;
const PTE_PRESENT = 1n;
const PTE_WRITABLE = 1n << 1n;
const PTE_USER = 1n << 2n;
const PTE_LARGE = 1n << 7n;
const PTE_NX = 1n << 63n;
const PFN_MASK = 0x000f_ffff_ffff_f000n;
const PFN_MASK_2MB = 0x000f_ffff_ffe0_0000n;
const PFN_MASK_1GB = 0x000f_ffff_c000_0000n;
const PAGE_OFFSET_2MB_MASK = 0x1f_ffffn;
const PAGE_OFFSET_1GB_MASK = 0x3fff_ffffn;
const PAGE_SIZE_4KB = 4096;
const PAGE_SIZE_2MB = 2097152;
const PAGE_SIZE_1GB = 1073741824;
const PML4_SELF_REF_INDEX = 0x1edn;
const PML4_SCAN_START = 0x1000n;
const PML4_SCAN_END = 0x0100_0000n;

interface Entry {
  value: bigint;
  address: bigint;
}

async function readEntry(read: PhysicalReader, address: bigint): Promise<Entry | null> {
  const data = await read(address, 8);
  if (!data || data.length < 8) return null;
  return { value: data.readBigUInt64LE(0), address };
}

function level(
  name: PageTableLevel['name'],
  index: number,
  entry: Entry,
  physicalBase: bigint | null,
): PageTableLevel {
  return {
    name,
    index,
    entryAddress: `0x${entry.address.toString(16)}`,
    entry: `0x${entry.value.toString(16)}`,
    present: (entry.value & PTE_PRESENT) !== 0n,
    largePage: (entry.value & PTE_LARGE) !== 0n,
    writable: (entry.value & PTE_WRITABLE) !== 0n,
    user: (entry.value & PTE_USER) !== 0n,
    nx: (entry.value & PTE_NX) !== 0n,
    ...(physicalBase === null ? {} : { physicalBase: `0x${physicalBase.toString(16)}` }),
  };
}

/**
 * Walk a 4-level x64 page table for one virtual address.
 *
 * `dirBase` is the physical address of the PML4 (CR3 with the low control
 * bits masked). The function records every level it read so callers can
 * distinguish a non-present page from an unreadable physical address.
 */
export async function walkPageTable(
  virtualAddress: bigint,
  dirBase: bigint,
  read: PhysicalReader,
): Promise<PageTableWalk> {
  const levels: PageTableLevel[] = [];
  const limitations: string[] = [];
  const base = dirBase & ~0xfffn;
  const pml4Index = Number((virtualAddress >> 39n) & 0x1ffn);
  const pdptIndex = Number((virtualAddress >> 30n) & 0x1ffn);
  const pdIndex = Number((virtualAddress >> 21n) & 0x1ffn);
  const ptIndex = Number((virtualAddress >> 12n) & 0x1ffn);
  const pageOffset = virtualAddress & 0xfffn;

  const pml4 = await readEntry(read, base + BigInt(pml4Index) * ENTRY_SIZE);
  if (!pml4) {
    return {
      virtualAddress: `0x${virtualAddress.toString(16)}`,
      dirBase: `0x${base.toString(16)}`,
      physicalAddress: null,
      pageSize: null,
      levels,
      error: `Could not read PML4 entry at 0x${(base + BigInt(pml4Index) * ENTRY_SIZE).toString(16)}`,
      limitations,
    };
  }
  levels.push(level('PML4', pml4Index, pml4, null));
  if ((pml4.value & PTE_PRESENT) === 0n) {
    return {
      virtualAddress: `0x${virtualAddress.toString(16)}`,
      dirBase: `0x${base.toString(16)}`,
      physicalAddress: null,
      pageSize: null,
      levels,
      error: `PML4E[${pml4Index}] is not present`,
      limitations,
    };
  }

  const pdptBase = pml4.value & PFN_MASK;
  const pdpt = await readEntry(read, pdptBase + BigInt(pdptIndex) * ENTRY_SIZE);
  if (!pdpt) {
    return {
      virtualAddress: `0x${virtualAddress.toString(16)}`,
      dirBase: `0x${base.toString(16)}`,
      physicalAddress: null,
      pageSize: null,
      levels,
      error: `Could not read PDPTE at 0x${(pdptBase + BigInt(pdptIndex) * ENTRY_SIZE).toString(16)}`,
      limitations,
    };
  }
  levels.push(level('PDPT', pdptIndex, pdpt, pdptBase));
  if ((pdpt.value & PTE_PRESENT) === 0n) {
    return {
      virtualAddress: `0x${virtualAddress.toString(16)}`,
      dirBase: `0x${base.toString(16)}`,
      physicalAddress: null,
      pageSize: null,
      levels,
      error: `PDPTE[${pdptIndex}] is not present`,
      limitations,
    };
  }
  if ((pdpt.value & PTE_LARGE) !== 0n) {
    const physical = (pdpt.value & PFN_MASK_1GB) + (virtualAddress & PAGE_OFFSET_1GB_MASK);
    return {
      virtualAddress: `0x${virtualAddress.toString(16)}`,
      dirBase: `0x${base.toString(16)}`,
      physicalAddress: `0x${physical.toString(16)}`,
      pageSize: PAGE_SIZE_1GB,
      levels,
      limitations,
    };
  }

  const pdBase = pdpt.value & PFN_MASK;
  const pd = await readEntry(read, pdBase + BigInt(pdIndex) * ENTRY_SIZE);
  if (!pd) {
    return {
      virtualAddress: `0x${virtualAddress.toString(16)}`,
      dirBase: `0x${base.toString(16)}`,
      physicalAddress: null,
      pageSize: null,
      levels,
      error: `Could not read PDE at 0x${(pdBase + BigInt(pdIndex) * ENTRY_SIZE).toString(16)}`,
      limitations,
    };
  }
  levels.push(level('PD', pdIndex, pd, pdBase));
  if ((pd.value & PTE_PRESENT) === 0n) {
    return {
      virtualAddress: `0x${virtualAddress.toString(16)}`,
      dirBase: `0x${base.toString(16)}`,
      physicalAddress: null,
      pageSize: null,
      levels,
      error: `PDE[${pdIndex}] is not present`,
      limitations,
    };
  }
  if ((pd.value & PTE_LARGE) !== 0n) {
    const physical = (pd.value & PFN_MASK_2MB) + (virtualAddress & PAGE_OFFSET_2MB_MASK);
    return {
      virtualAddress: `0x${virtualAddress.toString(16)}`,
      dirBase: `0x${base.toString(16)}`,
      physicalAddress: `0x${physical.toString(16)}`,
      pageSize: PAGE_SIZE_2MB,
      levels,
      limitations,
    };
  }

  const ptBase = pd.value & PFN_MASK;
  const pt = await readEntry(read, ptBase + BigInt(ptIndex) * ENTRY_SIZE);
  if (!pt) {
    return {
      virtualAddress: `0x${virtualAddress.toString(16)}`,
      dirBase: `0x${base.toString(16)}`,
      physicalAddress: null,
      pageSize: null,
      levels,
      error: `Could not read PTE at 0x${(ptBase + BigInt(ptIndex) * ENTRY_SIZE).toString(16)}`,
      limitations,
    };
  }
  levels.push(level('PT', ptIndex, pt, ptBase));
  if ((pt.value & PTE_PRESENT) === 0n) {
    return {
      virtualAddress: `0x${virtualAddress.toString(16)}`,
      dirBase: `0x${base.toString(16)}`,
      physicalAddress: null,
      pageSize: null,
      levels,
      error: `PTE[${ptIndex}] is not present`,
      limitations,
    };
  }

  const physical = (pt.value & PFN_MASK) + pageOffset;
  return {
    virtualAddress: `0x${virtualAddress.toString(16)}`,
    dirBase: `0x${base.toString(16)}`,
    physicalAddress: `0x${physical.toString(16)}`,
    pageSize: PAGE_SIZE_4KB,
    levels,
    limitations,
  };
}

/**
 * Find the kernel PML4 physical base by scanning low physical memory for the
 * Windows x64 PML4 self-reference entry. Mirrors the walk used by the BYOVD
 * kernel-callback manager; reads one 8-byte entry per 4 KiB page.
 */
export async function resolveKernelPml4(read: PhysicalReader): Promise<bigint | null> {
  for (let address = PML4_SCAN_START; address < PML4_SCAN_END; address += 0x1000n) {
    const entry = await readEntry(read, address + PML4_SELF_REF_INDEX * ENTRY_SIZE);
    if (!entry) continue;
    if ((entry.value & PTE_PRESENT) === 0n) continue;
    if ((entry.value & PFN_MASK) === (address & PFN_MASK)) return address;
  }
  return null;
}
