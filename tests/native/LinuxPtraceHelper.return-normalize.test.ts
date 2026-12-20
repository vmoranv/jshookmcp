import { beforeEach, describe, expect, it, vi } from 'vitest';

const { ptraceCalls, ptraceStub, waitpidStub } = vi.hoisted(() => ({
  ptraceCalls: [] as bigint[],
  ptraceStub: vi.fn(),
  waitpidStub: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const mockFs = {
    ...actual,
    readFileSync: vi.fn(() => '7fff00001000-7fff00002000 r-xp 00000000 00:00 0 [vdso]\n'),
    openSync: vi.fn(() => 42),
    readSync: vi.fn((_fd: number, buf: Buffer) => {
      buf.writeUInt8(0x0f, 0);
      buf.writeUInt8(0x05, 1);
      return 2;
    }),
    closeSync: vi.fn(),
  };
  return { ...mockFs, default: mockFs };
});

vi.mock('@native/koffi-loader', () => ({
  requireKoffi: () => ({
    load: () => ({
      func: (name: string) => {
        if (name.includes('ptrace')) return ptraceStub;
        if (name.includes('waitpid')) return waitpidStub;
        throw new Error(`Unexpected symbol: ${name}`);
      },
    }),
    address: (buf: Buffer) => buf,
  }),
}));

import { normalizePtraceResult, remoteSyscall } from '@native/platform/linux/LinuxPtraceHelper';

describe('LinuxPtraceHelper koffi long return normalization', () => {
  beforeEach(() => {
    ptraceCalls.length = 0;
    ptraceStub.mockReset();
    waitpidStub.mockReset();
  });

  it('normalizes number and bigint ptrace return values consistently', () => {
    expect(normalizePtraceResult(0)).toBe(0n);
    expect(normalizePtraceResult(-1)).toBe(-1n);
    expect(normalizePtraceResult(0n)).toBe(0n);
    expect(() => normalizePtraceResult(Number.NaN)).toThrow(/unexpected ptrace return value/);
  });

  it('attaches, executes remote syscall, and detaches cleanly when koffi returns number 0', () => {
    let getRegsCount = 0;
    ptraceStub.mockImplementation((req: bigint, _pid: number, _addr: unknown, data: unknown) => {
      ptraceCalls.push(req);
      if (req === 12n && Buffer.isBuffer(data)) {
        getRegsCount += 1;
        data.writeBigUInt64LE(getRegsCount === 1 ? 0x1111n : 0x7f0000100000n, 80);
      }
      return 0;
    });

    waitpidStub.mockImplementation((pid: number, statusBuf: Buffer) => {
      statusBuf.writeInt32LE(0x057f, 0);
      return pid;
    });

    const res = remoteSyscall(1234, 9, 0n, 4096n);
    expect(res.error).toBe(false);
    expect(res.rax).toBe(0x7f0000100000n);
    expect(ptraceCalls.at(0)).toBe(16n);
    expect(ptraceCalls.at(-1)).toBe(17n);
  });
});
