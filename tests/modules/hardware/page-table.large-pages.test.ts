import { describe, expect, it, vi } from 'vitest';
import { walkPageTable } from '@modules/hardware/parsers/page-table';
import { createByovdKernelInterface } from '@native/byovd/KernelCallbackManager';
import { resolveVirtualToPhysical } from '@native/byovd/Hypervisor';
import type { ByovdManager } from '@native/byovd/ByovdManager';

// Stub Windows-only NtModuleEnumerator so readKernelMemory runs cleanly on Linux/macOS CI.
vi.mock('@native/syscall/NtModuleEnumerator', () => ({
  findKernelModule: vi.fn(() => ({
    imageBase: 0xfffff80000000000n,
    imageSize: 0x01000000,
    fullPath: '\\SystemRoot\\system32\\ntoskrnl.exe',
    shortName: 'ntoskrnl.exe',
  })),
}));

describe('x86-64 1GB and 2MB large page PFN masks & offsets', () => {
  const PAT_BIT = 1n << 12n;
  const PS_BIT = 1n << 7n;
  const NX_BIT = 1n << 63n;

  it('walkPageTable excludes PAT bit 12 and preserves high bits 51:48 on 1GB and 2MB pages', async () => {
    const pages = new Map<bigint, bigint>();
    const pml4 = 0x1000n;
    const pdpt = 0x2000n;
    const pd = 0x3000n;

    const physBase1Gb = 0x0005_0000_4000_0000n;
    const intra1GbOffset = 0x2abc_def0n; // bit 29 set (0x2000_0000)
    const va1Gb = (2n << 39n) | (3n << 30n) | intra1GbOffset;

    pages.set(pml4 + 2n * 8n, pdpt | 0x3n);
    pages.set(pdpt + 3n * 8n, physBase1Gb | PS_BIT | PAT_BIT | NX_BIT | 0x3n);

    const physBase2Mb = 0x0003_0000_0240_0000n;
    const intra2MbOffset = 0x15_6789n; // bit 20 set (0x10_0000)
    const va2Mb = (1n << 39n) | (2n << 30n) | (4n << 21n) | intra2MbOffset;

    pages.set(pml4 + 1n * 8n, pdpt | 0x3n);
    pages.set(pdpt + 2n * 8n, pd | 0x3n);
    pages.set(pd + 4n * 8n, physBase2Mb | PS_BIT | PAT_BIT | 0x3n);

    const read = async (address: bigint) => {
      const value = pages.get(address);
      if (value === undefined) return null;
      const buf = Buffer.alloc(8);
      buf.writeBigUInt64LE(value);
      return buf;
    };

    const walk1Gb = await walkPageTable(va1Gb, pml4, read);
    expect(walk1Gb.error).toBeUndefined();
    expect(walk1Gb.pageSize).toBe(1073741824);
    expect(walk1Gb.physicalAddress).toBe(`0x${(physBase1Gb + intra1GbOffset).toString(16)}`);

    const walk2Mb = await walkPageTable(va2Mb, pml4, read);
    expect(walk2Mb.error).toBeUndefined();
    expect(walk2Mb.pageSize).toBe(2097152);
    expect(walk2Mb.physicalAddress).toBe(`0x${(physBase2Mb + intra2MbOffset).toString(16)}`);
  });

  it('KernelCallbackManager translates 1GB and 2MB kernel VAs with PAT=1 and full 30-bit / 21-bit offsets', async () => {
    const physMem = new Map<bigint, bigint>();
    const pml4 = 0x4000n;
    const pdpt = 0x5000n;
    const pd = 0x6000n;

    // Self-referencing PML4 entry at index 0x1ed
    physMem.set(pml4 + BigInt(0x1ed * 8), pml4 | 0x3n);

    const physBase1Gb = 0x0002_0000_8000_0000n;
    // Bit 29 (0x2000_0000) is set so a broken 29-bit mask (0x1fff_ffff) cannot match.
    const offset1Gb = 0x3234_5678n;
    const va1Gb = (0x100n << 39n) | (1n << 30n) | offset1Gb;
    physMem.set(pml4 + BigInt(0x100 * 8), pdpt | 0x3n);
    physMem.set(pdpt + BigInt(1 * 8), physBase1Gb | PS_BIT | PAT_BIT | 0x3n);

    const physBase2Mb = 0x0001_0000_0400_0000n;
    const offset2Mb = 0x001a_bcden & 0x1fffffn; // bit 20 set
    const va2Mb = (0x100n << 39n) | (2n << 30n) | (5n << 21n) | offset2Mb;
    physMem.set(pdpt + BigInt(2 * 8), pd | 0x3n);
    physMem.set(pd + BigInt(5 * 8), physBase2Mb | PS_BIT | PAT_BIT | 0x3n);

    const targetPayload1Gb = 0xdeadbeefcafebaben;
    const targetPayload2Mb = 0x0123456789abcdefn;
    physMem.set(physBase1Gb + offset1Gb, targetPayload1Gb);
    physMem.set(physBase2Mb + offset2Mb, targetPayload2Mb);

    const fakeByovd = {
      readPhysicalMemory: async (physAddr: bigint, size: number) => {
        const val = physMem.get(physAddr);
        if (val === undefined) {
          return { success: false, bytesRead: 0 };
        }
        const buf = Buffer.alloc(size);
        buf.writeBigUInt64LE(val);
        return { success: true, data: buf, bytesRead: size };
      },
    } as unknown as ByovdManager;

    const iface = createByovdKernelInterface(fakeByovd);
    const read1Gb = await iface.readKernelMemory(va1Gb, 8);
    expect(read1Gb.readBigUInt64LE(0)).toBe(targetPayload1Gb);

    const read2Mb = await iface.readKernelMemory(va2Mb, 8);
    expect(read2Mb.readBigUInt64LE(0)).toBe(targetPayload2Mb);
  });

  it('Hypervisor.resolveVirtualToPhysical preserves bits 51:48 and applies 1GB/2MB/4KB masks & offsets', async () => {
    const physMem = new Map<bigint, bigint>();
    const pml4 = 0x8000n;
    const pdpt = 0x9000n;
    const pd = 0xa000n;
    const pt = 0xb000n;

    physMem.set(pml4 + BigInt(0x1ed * 8), pml4 | 0x3n);
    physMem.set(pml4 + BigInt(0x101 * 8), pdpt | 0x3n);

    // 1GB page: PAT=1, high bits 51:48 set, bit 29 set in intra-page offset
    const physBase1Gb = 0x0006_0000_c000_0000n;
    const offset1Gb = 0x3abc_def0n;
    const va1Gb = (0x101n << 39n) | (1n << 30n) | offset1Gb;
    physMem.set(pdpt + BigInt(1 * 8), physBase1Gb | PS_BIT | PAT_BIT | NX_BIT | 0x3n);

    // 2MB page: PAT=1, high bits 51:48 set, bit 20 set in intra-page offset
    const physBase2Mb = 0x0004_0000_0600_0000n;
    const offset2Mb = 0x0015_4320n;
    const va2Mb = (0x101n << 39n) | (2n << 30n) | (3n << 21n) | offset2Mb;
    physMem.set(pdpt + BigInt(2 * 8), pd | 0x3n);
    physMem.set(pd + BigInt(3 * 8), physBase2Mb | PS_BIT | PAT_BIT | 0x3n);

    // 4KB page: high bits 51:48 set
    const physBase4Kb = 0x0007_0000_0001_2000n;
    const offset4Kb = 0xabcn;
    const va4Kb = (0x101n << 39n) | (2n << 30n) | (4n << 21n) | (7n << 12n) | offset4Kb;
    physMem.set(pd + BigInt(4 * 8), pt | 0x3n);
    physMem.set(pt + BigInt(7 * 8), physBase4Kb | NX_BIT | 0x3n);

    const fakeByovd = {
      isActive: () => true,
      getActiveDriver: () =>
        ({
          driver: { physicalMemory: true },
        }) as ReturnType<ByovdManager['getActiveDriver']>,
      readPhysicalMemory: async (physAddr: bigint, size: number) => {
        const val = physMem.get(physAddr);
        if (val === undefined) {
          return { success: false, bytesRead: 0 };
        }
        const buf = Buffer.alloc(size);
        buf.writeBigUInt64LE(val);
        return { success: true, data: buf, bytesRead: size };
      },
    };

    expect(await resolveVirtualToPhysical(va1Gb, fakeByovd)).toBe(physBase1Gb + offset1Gb);
    expect(await resolveVirtualToPhysical(va2Mb, fakeByovd)).toBe(physBase2Mb + offset2Mb);
    expect(await resolveVirtualToPhysical(va4Kb, fakeByovd)).toBe(physBase4Kb + offset4Kb);
  });
});
