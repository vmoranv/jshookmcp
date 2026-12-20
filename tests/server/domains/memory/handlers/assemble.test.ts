import { describe, it, expect, vi, beforeEach } from 'vitest';
import { assembleAsm } from '../../../../../src/server/domains/memory/handlers/assemble';

beforeEach(() => {
  // memory_assemble(action=assemble_at) writes to the target process: opt in.
  process.env.JSHOOK_INJECTION_ENABLE = '1';
});

const factoryState = vi.hoisted(() => ({
  openProcess: vi.fn(),
  writeMemory: vi.fn(),
  closeProcess: vi.fn(),
}));

// Lock the assemble_at write path onto a fake provider so the b3-09/a4-01
// createPlatformProvider() migration is exercised (not the real FFI provider).
// Mirrors tests/modules/process/memory/reader.test.ts:35.
vi.mock('@native/platform/factory.js', () => ({
  createPlatformProvider: vi.fn(() => ({
    openProcess: factoryState.openProcess,
    writeMemory: factoryState.writeMemory,
    closeProcess: factoryState.closeProcess,
  })),
}));

function parseResponse(response: unknown): Record<string, unknown> {
  const r = response as { content: Array<{ type: string; text: string }> };
  return JSON.parse(r.content[0]!.text);
}

describe('assembleAsm (fallback engine)', () => {
  describe('basic instructions', () => {
    it('assembles NOP', async () => {
      const result = await assembleAsm('nop');
      expect(result.bytes).toEqual([0x90]);
      expect(result.hex).toBe('90');
      expect(result.instructionCount).toBe(1);
      expect(result.byteLength).toBe(1);
    });

    it('assembles RET', async () => {
      const result = await assembleAsm('ret');
      expect(result.bytes).toEqual([0xc3]);
      expect(result.hex).toBe('C3');
    });

    it('assembles INT3', async () => {
      const result = await assembleAsm('int3');
      expect(result.bytes).toEqual([0xcc]);
    });

    it('assembles NOP; RET; INT3 as multi-instruction', async () => {
      const result = await assembleAsm('nop; ret; int3');
      expect(result.bytes).toEqual([0x90, 0xc3, 0xcc]);
      expect(result.instructionCount).toBe(3);
      expect(result.byteLength).toBe(3);
      expect(result.hex).toBe('90 C3 CC');
    });

    it('assembles multi-line input', async () => {
      const result = await assembleAsm('nop\nret\nint3');
      expect(result.bytes).toEqual([0x90, 0xc3, 0xcc]);
      expect(result.instructionCount).toBe(3);
    });
  });

  describe('register instructions', () => {
    it('assembles MOV rax, 0x1234', async () => {
      const result = await assembleAsm('mov rax, 0x1234');
      expect(result.bytes[0]).toBe(0x48); // REX.W
      expect(result.bytes[1]).toBe(0xb8); // MOV r64, imm64 (rax)
      // Bytes 2-9: 0x34, 0x12, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00
      expect(result.bytes[2]).toBe(0x34);
      expect(result.bytes[3]).toBe(0x12);
      expect(result.byteLength).toBe(10);
    });

    it('assembles MOV r8..r15, imm64 with REX.WB (0x49) and preserves full 64-bit precision', async () => {
      const r8Result = await assembleAsm('mov r8, 0x1122334455667788');
      expect(r8Result.bytes).toEqual([0x49, 0xb8, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11]);
      expect(r8Result.byteLength).toBe(10);

      const r15Result = await assembleAsm('mov r15, 0xfedcba9876543210');
      expect(r15Result.bytes).toEqual([0x49, 0xbf, 0x10, 0x32, 0x54, 0x76, 0x98, 0xba, 0xdc, 0xfe]);
    });

    it('assembles PUSH rax', async () => {
      const result = await assembleAsm('push rax');
      expect(result.bytes).toEqual([0x50]);
    });

    it('assembles PUSH rbx', async () => {
      const result = await assembleAsm('push rbx');
      expect(result.bytes).toEqual([0x53]); // 0x50 + 3
    });

    it('assembles POP rax', async () => {
      const result = await assembleAsm('pop rax');
      expect(result.bytes).toEqual([0x58]);
    });

    it('assembles XOR rax, rax (zeroing idiom)', async () => {
      const result = await assembleAsm('xor rax, rax');
      expect(result.bytes[0]).toBe(0x48); // REX.W
      expect(result.bytes[1]).toBe(0x31); // XOR r/m64, r64
      expect(result.bytes[2]).toBe(0xc0); // ModRM: rax, rax
    });

    it('assembles INC rax', async () => {
      const result = await assembleAsm('inc rax');
      expect(result.bytes[0]).toBe(0x48); // REX.W
      expect(result.bytes[1]).toBe(0xff); // INC r/m64
      expect(result.bytes[2]).toBe(0xc0); // ModRM: /0
    });

    it('assembles DEC rcx', async () => {
      const result = await assembleAsm('dec rcx');
      expect(result.bytes[0]).toBe(0x48);
      expect(result.bytes[1]).toBe(0xff);
      expect(result.bytes[2]).toBe(0xc9); // ModRM: rcx, /1
    });
  });

  describe('errors and edge cases', () => {
    it('throws on empty input', async () => {
      await expect(assembleAsm('')).rejects.toThrow('no instructions');
    });

    it('returns fallback engine flag', async () => {
      const result = await assembleAsm('nop');
      expect(result.engine).toBe('fallback');
    });

    it('produces warnings for unsupported instructions with fallback placeholder', async () => {
      const result = await assembleAsm('vaddps ymm0, ymm1, ymm2');
      expect(result.engine).toBe('fallback');
      expect(result.warnings).toBeDefined();
      expect(result.warnings!.length).toBe(1);
      expect(result.warnings![0]).toContain('fallback');
      // Placeholder INT3 for unsupported
      expect(result.bytes).toEqual([0xcc]);
    });

    it('assembles RET with immediate', async () => {
      const result = await assembleAsm('ret 0x10');
      expect(result.bytes).toEqual([0xc2, 0x10, 0x00]);
    });
  });

  describe('forced fallback engine', () => {
    it('uses the fallback table when koffi/keystone is unavailable', async () => {
      vi.resetModules();
      vi.doMock('koffi', () => {
        throw new Error('keystone unavailable for test');
      });
      try {
        const { assembleAsm: freshAssemble } =
          await import('../../../../../src/server/domains/memory/handlers/assemble');
        const result = await freshAssemble('mov r12, 0x1122334455667788');
        expect(result.engine).toBe('fallback');
        expect(result.bytes).toEqual([0x49, 0xbc, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11]);
      } finally {
        vi.doUnmock('koffi');
        vi.resetModules();
      }
    });
  });
});

describe('AssembleHandlers (handler-level)', () => {
  let handlers: import('../../../../../src/server/domains/memory/handlers/assemble').AssembleHandlers;

  it('instantiates correctly', async () => {
    const { AssembleHandlers } =
      await import('../../../../../src/server/domains/memory/handlers/assemble');
    handlers = new AssembleHandlers();
    expect(handlers).toBeInstanceOf(AssembleHandlers);
  });

  it('handleAssemble dispatches assemble action', async () => {
    const { AssembleHandlers } =
      await import('../../../../../src/server/domains/memory/handlers/assemble');
    handlers = new AssembleHandlers();
    const response = await handlers.handleAssemble({
      action: 'assemble',
      code: 'nop; ret',
    });
    const parsed = parseResponse(response);
    expect(parsed.success).toBe(true);
    expect(parsed.bytes).toEqual([0x90, 0xc3]);
    expect(parsed.instructionCount).toBe(2);
    expect(parsed.engine).toBe('fallback');
  });

  it('handleAssemble rejects unknown action', async () => {
    const { AssembleHandlers } =
      await import('../../../../../src/server/domains/memory/handlers/assemble');
    handlers = new AssembleHandlers();
    const response = await handlers.handleAssemble({
      action: 'bogus',
    });
    const parsed = parseResponse(response);
    expect(parsed.success).toBe(false);
    expect(parsed.error).toContain('unknown action');
  });

  it('handleAssemble assemble_at dryRun returns preview without writing', async () => {
    const { AssembleHandlers } =
      await import('../../../../../src/server/domains/memory/handlers/assemble');
    handlers = new AssembleHandlers();
    const response = await handlers.handleAssemble({
      action: 'assemble_at',
      code: 'nop; nop; nop',
      targetAddress: '0x7FF612340000',
      pid: 1234,
      dryRun: true,
    });
    const parsed = parseResponse(response);
    expect(parsed.success).toBe(true);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.byteLength).toBe(3);
  });

  it('handleAssemble assemble_at rejects when JSHOOK_INJECTION_ENABLE is not set', async () => {
    const { AssembleHandlers } =
      await import('../../../../../src/server/domains/memory/handlers/assemble');
    handlers = new AssembleHandlers();
    delete process.env.JSHOOK_INJECTION_ENABLE;
    factoryState.writeMemory.mockClear();

    const response = await handlers.handleAssemble({
      action: 'assemble_at',
      code: 'nop',
      targetAddress: '0x7FF612340000',
      pid: 1234,
    });
    const parsed = parseResponse(response);

    expect(parsed.success).toBe(false);
    expect(String(parsed.error)).toContain('JSHOOK_INJECTION_ENABLE');
    expect(factoryState.writeMemory).not.toHaveBeenCalled();
  });

  it('handleAssemble assemble_at dryRun stays available without the gate', async () => {
    const { AssembleHandlers } =
      await import('../../../../../src/server/domains/memory/handlers/assemble');
    handlers = new AssembleHandlers();
    delete process.env.JSHOOK_INJECTION_ENABLE;

    const response = await handlers.handleAssemble({
      action: 'assemble_at',
      code: 'nop',
      targetAddress: '0x7FF612340000',
      pid: 1234,
      dryRun: true,
    });
    const parsed = parseResponse(response);

    expect(parsed.success).toBe(true);
    expect(parsed.dryRun).toBe(true);
    expect(factoryState.writeMemory).not.toHaveBeenCalled();
  });

  it('handleAssemble requires code for assemble', async () => {
    const { AssembleHandlers } =
      await import('../../../../../src/server/domains/memory/handlers/assemble');
    handlers = new AssembleHandlers();
    const response = await handlers.handleAssemble({
      action: 'assemble',
    });
    const parsed = parseResponse(response);
    expect(parsed.success).toBe(false);
    expect(parsed.error).toContain('code');
  });

  it('handleAssemble assemble_at writes via platform provider and records audit', async () => {
    const handle = { pid: 1234, writeAccess: true };
    factoryState.openProcess.mockReturnValue(handle);
    factoryState.writeMemory.mockResolvedValue({ bytesWritten: 1 });

    const record = vi.fn();
    const { AssembleHandlers } =
      await import('../../../../../src/server/domains/memory/handlers/assemble');
    handlers = new AssembleHandlers(undefined, undefined, { record } as any);

    const response = await handlers.handleAssemble({
      action: 'assemble_at',
      code: 'nop',
      targetAddress: '0x7FF612340000',
      pid: 1234,
    });
    const parsed = parseResponse(response);

    expect(parsed.success).toBe(true);
    // Lock: the write path must route through the platform provider
    // (b3-09/a4-01 async migration), not a synchronous MemoryController call.
    expect(factoryState.openProcess).toHaveBeenCalledWith(1234, true);
    expect(factoryState.writeMemory).toHaveBeenCalledTimes(1);
    expect(factoryState.writeMemory.mock.calls[0]![0]).toEqual(handle);
    expect(factoryState.writeMemory.mock.calls[0]![1]).toBe(BigInt('0x7FF612340000'));
    expect(factoryState.writeMemory.mock.calls[0]![2]).toEqual(Buffer.from([0x90]));
    expect(factoryState.closeProcess).toHaveBeenCalledWith(handle);
    // Audit call preserved through the provider migration.
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'assemble_at', result: 'success', pid: 1234 }),
    );
  });

  it('passes normalized 64-bit base addresses to Keystone and parses unprefixed strings as decimal', async () => {
    vi.resetModules();
    const addresses: Array<number | bigint> = [];
    vi.doMock('koffi', () => ({
      default: {
        load: () => ({
          ks_open: () => 1,
          ks_asm: (_ks: number, _code: string, address: number | bigint) => {
            addresses.push(address);
            return { encoding: Uint8Array.from([0x90]), count: 1, size: 1 };
          },
          ks_close: () => {},
          ks_errno: () => 0,
          ks_strerror: () => '',
          ks_free: () => {},
        }),
      },
    }));
    try {
      const { AssembleHandlers: FreshHandlers } =
        await import('../../../../../src/server/domains/memory/handlers/assemble');
      handlers = new FreshHandlers();
      const assemble = (args: Record<string, unknown>) =>
        handlers.handleAssemble({ action: 'assemble', code: 'nop', ...args });

      const decimal = parseResponse(await assemble({ code: 'nop; nop', address: '4096' }));
      expect(decimal.engine).toBe('keystone');
      expect(addresses).toEqual([4096n, 4097n]);

      addresses.length = 0;
      await assemble({ code: 'nop; nop', address: '0x1000' });
      expect(addresses).toEqual([0x1000n, 0x1001n]);

      addresses.length = 0;
      await assemble({ address: '0x7FFFFFFFFFFF1234' });
      expect(addresses).toEqual([0x7fffffffffff1234n]);

      expect(parseResponse(await assemble({ address: '0x10000000000000000' })).success).toBe(false);
      expect(parseResponse(await assemble({ address: '-1' })).success).toBe(false);
      expect(parseResponse(await assemble({ address: 'not-an-address' })).success).toBe(false);
      expect(parseResponse(await assemble({ address: -1 })).success).toBe(false);
      expect(parseResponse(await assemble({ address: Number.MAX_SAFE_INTEGER + 2 })).success).toBe(
        false,
      );

      const { assembleAsm: freshAssemble } =
        await import('../../../../../src/server/domains/memory/handlers/assemble');
      await expect(freshAssemble('nop', -1n)).rejects.toThrow('out of 64-bit range');
    } finally {
      vi.doUnmock('koffi');
      vi.resetModules();
    }
  });

  it('preserves >53-bit targetAddress and immediate precision in assemble_at', async () => {
    const handle = { pid: 1234, writeAccess: true };
    factoryState.openProcess.mockReturnValue(handle);
    factoryState.writeMemory.mockClear();
    factoryState.writeMemory.mockResolvedValue({ bytesWritten: 10 });

    const { AssembleHandlers } =
      await import('../../../../../src/server/domains/memory/handlers/assemble');
    handlers = new AssembleHandlers();

    const response = await handlers.handleAssemble({
      action: 'assemble_at',
      code: 'mov r8, 0x1122334455667788',
      targetAddress: '0x7FFFFFFFFFFF1234',
      pid: 1234,
    });
    const parsed = parseResponse(response);

    expect(parsed.success).toBe(true);
    expect(factoryState.writeMemory).toHaveBeenCalledTimes(1);
    expect(factoryState.writeMemory.mock.calls[0]![1]).toBe(0x7fffffffffff1234n);
    expect(factoryState.writeMemory.mock.calls[0]![2]).toEqual(
      Buffer.from([0x49, 0xb8, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11]),
    );
  });
});
