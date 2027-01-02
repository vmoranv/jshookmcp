import { describe, expect, it, vi } from 'vitest';

const win32State = vi.hoisted(() => ({
  sectionBytes: Buffer.alloc(32, 0x90),
}));

vi.mock('@native/Win32API', () => ({
  openProcessForMemory: vi.fn(() => 0x10n),
  CloseHandle: vi.fn(() => true),
  ReadProcessMemory: vi.fn(() => win32State.sectionBytes),
  VirtualQueryEx: vi.fn(() => ({ success: false, info: {} })),
  PAGE: { GUARD: 0x100 },
  EnumProcessModules: vi.fn(() => ({ modules: [0x140000000n], count: 1 })),
  GetModuleBaseName: vi.fn(() => 'target.exe'),
  GetModuleFileNameEx: vi.fn(() => 'C:\\App\\target.exe'),
  GetModuleInformation: vi.fn(() => ({
    success: true,
    info: { lpBaseOfDll: 0x140000000n, SizeOfImage: 0x4000, EntryPoint: 0x1000n },
  })),
}));

vi.mock('@native/PEAnalyzer', () => ({
  PEAnalyzer: class {
    async parseImports() {
      return [];
    }
    async listSections() {
      return [
        {
          name: '.text',
          virtualAddress: '0x1000',
          virtualSize: win32State.sectionBytes.length,
          rawSize: win32State.sectionBytes.length,
          characteristics: 0x60000020,
          isExecutable: true,
          isWritable: false,
          isReadable: true,
        },
      ];
    }
    rvaToFileOffset(): number {
      return -1;
    }
  },
}));

import { AntiCheatDetector } from '@native/AntiCheatDetector';

describe('AntiCheatDetector 3-byte RDTSCP (0F 01 F9) vs 2-byte PSUBW (0F F9)', () => {
  it('detects 2-byte RDTSC (0F 31) and 3-byte RDTSCP (0F 01 F9) while ignoring SSE2/MMX PSUBW (0F F9)', async () => {
    const code = Buffer.alloc(32, 0x90);
    // SSE2 PSUBW xmm0, xmm1: 66 0F F9 C1 (must NOT match RDTSCP)
    Buffer.from([0x66, 0x0f, 0xf9, 0xc1]).copy(code, 2);
    // Bare MMX PSUBW: 0F F9 C0 (must NOT match RDTSCP)
    Buffer.from([0x0f, 0xf9, 0xc0]).copy(code, 8);
    // True RDTSC: 0F 31 at offset 0x10
    Buffer.from([0x0f, 0x31]).copy(code, 0x10);
    // True RDTSCP: 0F 01 F9 at offset 0x16
    Buffer.from([0x0f, 0x01, 0xf9]).copy(code, 0x16);
    // Trailing incomplete 0F 01 at end of buffer (offset 30..31)
    Buffer.from([0x0f, 0x01]).copy(code, 30);

    win32State.sectionBytes = code;
    const detector = new AntiCheatDetector();
    const hits = await detector.scanTimingInstructions(1234);

    expect(hits).toHaveLength(2);
    expect(hits.at(0)?.location).toBe('0x140001010');
    expect(hits.at(0)?.details).toContain('RDTSC instruction');
    expect(hits.at(1)?.location).toBe('0x140001016');
    expect(hits.at(1)?.details).toContain('RDTSCP instruction');
  });
});
