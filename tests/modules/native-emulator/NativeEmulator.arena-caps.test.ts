import { describe, expect, it } from 'vitest';
import { BIONIC_HEAP_BASE, BIONIC_HEAP_MAX_SPAN } from '@modules/native-emulator/bionic';
import { MAX_ELF_GAP_ZERO_FILL_BYTES } from '@modules/native-emulator/CpuEngine';
import { MemoryManager } from '@modules/native-emulator/cpu/MemoryManager';
import { MAX_TOTAL_ELF_PT_LOAD_BYTES } from '@modules/native-emulator/ElfLoader';
import { NativeEmulator } from '@modules/native-emulator/NativeEmulator';
import {
  MAX_GETRANDOM_CALL_BYTES,
  MMAP_ARENA_BASE,
  MMAP_ARENA_CEIL,
} from '@modules/native-emulator/syscalls';

describe('NativeEmulator non-overlapping memory arenas and resource caps', () => {
  it('isolates guest heap, Bionic heap, and mmap arenas without virtual overlap', () => {
    expect(NativeEmulator.GUEST_HEAP_BASE).toBeLessThan(NativeEmulator.HEAP_CEIL);
    expect(NativeEmulator.HEAP_CEIL).toBeLessThanOrEqual(BIONIC_HEAP_BASE);
    expect(BIONIC_HEAP_BASE + BIONIC_HEAP_MAX_SPAN).toBeLessThanOrEqual(MMAP_ARENA_BASE);
    expect(MMAP_ARENA_BASE).toBeLessThan(MMAP_ARENA_CEIL);

    expect(MAX_ELF_GAP_ZERO_FILL_BYTES).toBe(4 * 1024 * 1024);
    expect(MAX_TOTAL_ELF_PT_LOAD_BYTES).toBe(128 * 1024 * 1024);
    expect(MAX_GETRANDOM_CALL_BYTES).toBe(1024 * 1024);
  });

  it('enforces MemoryManager budget cap and resets mapped regions cleanly on dispose()', () => {
    const mem = new MemoryManager(0x2000);
    mem.mapMemory(0x1000, 0x1000);
    expect(() => mem.mapMemory(0x2000, 0x2000)).toThrow(/budget exceeded/i);
    mem.reset();
    expect(() => mem.mapMemory(0x2000, 0x2000)).not.toThrow();

    const emu = new NativeEmulator();
    emu.engine.mapMemory(0x4000_0000, 0x1000);
    emu.engine.dispose();
    expect(() => emu.engine.readMemory(0x4000_0000, 4)).toThrow();
  });
});
