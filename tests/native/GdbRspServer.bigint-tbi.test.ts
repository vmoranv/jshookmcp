import { describe, expect, it, vi } from 'vitest';
import { encodeRspPacket } from '@native/GdbRspProtocol';
import { GdbRspServer, applyGdbMemoryWrite } from '@native/GdbRspServer';
import type { GdbEmulatorEngine } from '@native/GdbRspServer.types';

describe('GdbRspServer 64-bit BigInt memory writes and AArch64 TBI0 tag stripping', () => {
  it('passes full 64-bit bigint addresses to writeMemory64 without 53-bit precision loss', () => {
    const writeMemory64 = vi.fn();
    const engine = { writeMemory64 } as unknown as GdbEmulatorEngine;
    const addr = 0xb400_0070_1234_5679n;

    expect(applyGdbMemoryWrite(engine, addr, 4, 'deadbeef')).toBe(true);
    expect(writeMemory64).toHaveBeenCalledWith(addr, new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  });

  it('strips AArch64 EL0 TBI0 top byte when falling back to 53-bit writeMemory and caps oversized lengths', () => {
    const writeMemory = vi.fn();
    const engine = { writeMemory } as unknown as GdbEmulatorEngine;
    const taggedAddr = 0xb400_0000_1234_5678n;

    expect(applyGdbMemoryWrite(engine, taggedAddr, 2, 'aabb')).toBe(true);
    expect(writeMemory).toHaveBeenCalledWith(0x1234_5678, new Uint8Array([0xaa, 0xbb]));
    expect(applyGdbMemoryWrite(engine, 0x1000n, 10_000, '00'.repeat(10_000))).toBe(false);
  });

  it.each([-1n, 1n << 64n])('rejects out-of-range input %s before dispatch', (value) => {
    const writeMemory64 = vi.fn();
    const engine = { writeMemory64 } as unknown as GdbEmulatorEngine;
    expect(applyGdbMemoryWrite(engine, value, 1, '00')).toBe(false);
    expect(writeMemory64).not.toHaveBeenCalled();
  });

  it('preserves wide program counters for both forms of simulated single-step', () => {
    const pc = (1n << 56n) + 4n;
    const writeRegister = vi.fn();
    const engine = {
      readRegister: () => Number(pc),
      readRegisterValue: () => pc,
      writeRegister,
      readMemory: () => new Uint8Array(),
    };
    const server = new GdbRspServer({
      host: '127.0.0.1',
      port: 0,
      sessionId: 'test',
      getSession: (id) => ({ id, emulator: { engine }, createdAt: 0, lastUsedAt: 0 }),
    });
    const transport = server as unknown as { processPacket(packet: string, id: number): string };
    for (const command of ['s', 'vCont;s']) {
      transport.processPacket(encodeRspPacket(command), 1);
    }
    expect(writeRegister.mock.calls).toEqual([
      ['pc', pc + 4n],
      ['pc', pc + 4n],
    ]);
  });
});
