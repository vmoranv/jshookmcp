import { describe, expect, it } from 'vitest';
import { walkPageTable } from '@modules/hardware/parsers/page-table';
import { createByovdKernelInterface } from '@native/byovd/KernelCallbackManager';
import type { ByovdManager } from '@native/byovd/ByovdManager';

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
    const intra1GbOffset = 0x2abc_def0n;
    const va1Gb = (2n << 39n) | (3n << 30n) | intra1GbOffset;

    pages.set(pml4 + 2n * 8n, pdpt | 0x3n);
    pages.set(pdpt + 3n * 8n, physBase1Gb | PS_BIT | PAT_BIT | NX_BIT | 0x3n);

    const physBase2Mb = 0x0003_0000_0240_0000n;
    const intra2MbOffset = 0x15_6789n;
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
    const offset1Gb = 0x1234_5678n;
    const va1Gb = (0x100n << 39n) | (1n << 30n) | offset1Gb;
    physMem.set(pml4 + BigInt(0x100 * 8), pdpt | 0x3n);
    physMem.set(pdpt + BigInt(1 * 8), physBase1Gb | PS_BIT | PAT_BIT | 0x3n);

    const physBase2Mb = 0x0001_0000_0400_0000n;
    const offset2Mb = 0x001a_bcden & 0x1fffffn;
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
});
