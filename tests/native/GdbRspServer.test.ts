/**
 * GdbRspServer — lifecycle + registry tests.
 *
 * Full protocol correctness is covered by GdbRspProtocol.test.ts (40 tests).
 * TCP smoke tests are unreliable on Windows due to ephemeral port exhaustion
 * in the Vitest fork-pool test runner.
 */

import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GdbRspServer,
  applyGdbMemoryWrite,
  getOrCreateGdbServer,
  removeGdbServer,
  listGdbServers,
} from '@native/GdbRspServer';
import type { GdbEmulatorEngine } from '@native/GdbRspServer.types';
import { decodeRspPacket, encodeRspPacket, rleDecode } from '@native/GdbRspProtocol';
import type { EmulatorSession } from '@modules/native-emulator/SessionManager';

function createMockSession(): EmulatorSession {
  return {
    id: 'test-session',
    emulator: {} as unknown as EmulatorSession['emulator'],
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
  };
}

let mockSession: EmulatorSession;

beforeEach(() => {
  mockSession = createMockSession();
});
afterEach(async () => {
  removeGdbServer('test-session');
  removeGdbServer('test-key');
  removeGdbServer('test-remove');
  await new Promise((r) => setTimeout(r, 50));
});

describe('GdbRspServer lifecycle', () => {
  it('starts and stops a TCP server', async () => {
    const srv = new GdbRspServer({
      host: '127.0.0.1',
      port: 0,
      sessionId: 'test-session',
      getSession: () => mockSession,
    });
    expect(srv.running).toBe(false);
    await srv.start();
    expect(srv.running).toBe(true);
    expect(srv.status.running).toBe(true);
    expect(srv.status.clients).toHaveLength(0);
    await srv.stop();
    expect(srv.running).toBe(false);
  });

  it('does not double-start', async () => {
    const srv = new GdbRspServer({
      host: '127.0.0.1',
      port: 0,
      sessionId: 'test-session',
      getSession: () => mockSession,
    });
    await srv.start();
    await srv.start();
    expect(srv.running).toBe(true);
    await srv.stop();
  });

  it('status reports server info when running', async () => {
    const srv = new GdbRspServer({
      host: '127.0.0.1',
      port: 0,
      sessionId: 'test-session',
      getSession: () => mockSession,
    });
    await srv.start();
    const s = srv.status;
    expect(s.running).toBe(true);
    expect(s.host).toBe('127.0.0.1');
    expect(s.sessionId).toBe('test-session');
    expect(s.totalConnections).toBeGreaterThanOrEqual(0);
    await srv.stop();
  });

  it('reports bound port (not 0) when started on port 0', async () => {
    const srv = new GdbRspServer({
      host: '127.0.0.1',
      port: 0,
      sessionId: 'test-session',
      getSession: () => mockSession,
    });
    await srv.start();
    expect(srv.status.port).toBeGreaterThan(0);
    await srv.stop();
  });
});

describe('GdbRspServer packet handling', () => {
  const engine: GdbEmulatorEngine = {
    readRegister: (name) => (name === 'pc' ? -2 : 0),
    writeRegister: () => {},
    readMemory: () => new Uint8Array(0),
  };
  const session = {
    id: 'pkt-session',
    emulator: { engine },
    createdAt: 0,
    lastUsedAt: 0,
  } as unknown as EmulatorSession;
  const srv = new GdbRspServer({
    host: '127.0.0.1',
    port: 0,
    sessionId: 'pkt-session',
    getSession: () => session,
  });

  it('formats a negative register as unsigned 64-bit hex (no minus sign)', () => {
    const packet = (
      srv as unknown as { processPacket: (p: string, id: number) => string }
    ).processPacket(encodeRspPacket('g'), 1);
    const { data, valid } = decodeRspPacket(packet);
    expect(valid).toBe(true);

    const registers = rleDecode(data);
    // x0..x30 + sp + pc = 33 registers, 16 hex chars each.
    expect(registers).toHaveLength(33 * 16);
    expect(registers).not.toContain('-');
    expect(registers.slice(32 * 16)).toBe('feffffffffffffff');
  });

  it('answers Z0/z0 with an unsupported-packet empty response, not OK', () => {
    const proc = (p: string) =>
      decodeRspPacket(
        (srv as unknown as { processPacket: (p: string, id: number) => string }).processPacket(
          encodeRspPacket(p),
          1,
        ),
      ).data;

    expect(proc('Z0,1000,1')).toBe('');
    expect(proc('z0,1000,1')).toBe('');
  });
});

describe('GdbRspServer register validation', () => {
  let engine: GdbEmulatorEngine;
  let srv: GdbRspServer;

  beforeEach(() => {
    engine = {
      readRegister: vi.fn(() => 0),
      writeRegister: vi.fn(),
      readMemory: () => new Uint8Array(0),
    };
    srv = new GdbRspServer({
      host: '127.0.0.1',
      port: 0,
      sessionId: 'register-session',
      getSession: () => ({
        id: 'register-session',
        emulator: { engine },
        createdAt: 0,
        lastUsedAt: 0,
      }),
    });
  });

  function process(data: string): string {
    return decodeRspPacket(
      (srv as unknown as { processPacket: (packet: string, id: number) => string }).processPacket(
        encodeRspPacket(data),
        1,
      ),
    ).data;
  }

  it.each(['', '0'.repeat(33 * 16 - 1), '0'.repeat(33 * 16 + 1), '0'.repeat(33 * 16 - 1) + 'z'])(
    'rejects malformed register data before writing any register',
    (payload) => {
      expect(process('G' + payload)).toBe('E01');
      expect(engine.writeRegister).not.toHaveBeenCalled();
    },
  );

  it('writes all registers with exact 64-bit values', () => {
    const values = [
      'ffffffffffffffff',
      'f0debc9a78563412',
      ...Array<string>(31).fill('0000000000000000'),
    ];

    expect(process('G' + values.join(''))).toBe('OK');
    expect(engine.writeRegister).toHaveBeenCalledTimes(33);
    expect(engine.writeRegister).toHaveBeenNthCalledWith(1, 'x0', 0xffffffffffffffffn);
    expect(engine.writeRegister).toHaveBeenNthCalledWith(2, 'x1', 0x123456789abcdef0n);
    expect(engine.writeRegister).toHaveBeenLastCalledWith('pc', 0n);
  });

  it('reports a register write failure', () => {
    engine.writeRegister = vi.fn(() => {
      throw new Error('Register is unavailable');
    });

    expect(process('G' + '0'.repeat(33 * 16))).toBe('E01');
  });

  it('uses exact integer reads when available', () => {
    engine.readRegisterValue = vi.fn((name) =>
      name === 'pc' ? 0x123456789abcdef0n : 0xffffffffffffffffn,
    );

    const registers = rleDecode(process('g'));
    expect(registers).toHaveLength(33 * 16);
    expect(registers.slice(0, 16)).toBe('ffffffffffffffff');
    expect(registers.slice(32 * 16)).toBe('f0debc9a78563412');
    expect(engine.readRegister).not.toHaveBeenCalled();
  });

  it.each([Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects number reads that cannot represent an exact integer',
    (value) => {
      engine.readRegister = vi.fn(() => value);
      expect(process('g')).toBe('E01');
    },
  );

  it('reports a register read failure', () => {
    engine.readRegister = vi.fn(() => {
      throw new Error('Register is unavailable');
    });

    expect(process('g')).toBe('E01');
  });
});

describe('GdbRspServer stream validation', () => {
  let srv: GdbRspServer;
  let socket: EventEmitter;
  let writes: string[];
  let internal: {
    handleConnection(socket: Socket): void;
    processPacket(packet: string, clientId: number): string;
  };

  beforeEach(() => {
    srv = new GdbRspServer({
      host: '127.0.0.1',
      port: 0,
      sessionId: 'stream-session',
      getSession: () => mockSession,
    });
    writes = [];
    socket = Object.assign(new EventEmitter(), {
      remoteAddress: '127.0.0.1',
      remotePort: 12345,
      write: vi.fn((chunk: Buffer | string) => {
        writes.push(chunk.toString());
        return true;
      }),
    });
    internal = srv as unknown as typeof internal;
    internal.handleConnection(socket as unknown as Socket);
  });

  afterEach(() => {
    socket.emit('close');
  });

  it('NAKs checksum failures without dispatching and accepts the next valid packet', () => {
    const dispatch = vi.spyOn(internal, 'processPacket');

    socket.emit('data', Buffer.from('$?#00' + encodeRspPacket('?')));

    expect(writes).toEqual(['-', '+', encodeRspPacket('S05')]);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(encodeRspPacket('?'), 1);
  });

  it('rejects a complete oversized packet before dispatch and processes the following packet', () => {
    const dispatch = vi.spyOn(internal, 'processPacket');
    const oversized = encodeRspPacket('q'.repeat(0x4000));

    socket.emit('data', Buffer.from(oversized + encodeRspPacket('?')));

    expect(writes).toEqual(['-', '+', encodeRspPacket('S05')]);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('drops an oversized incomplete packet and recovers at the next packet start', () => {
    const dispatch = vi.spyOn(internal, 'processPacket');

    socket.emit('data', Buffer.from('$' + 'q'.repeat(0x4004)));
    expect(writes).toEqual(['-']);
    expect(dispatch).not.toHaveBeenCalled();

    socket.emit('data', Buffer.from('#00' + encodeRspPacket('?')));

    expect(writes).toEqual(['-', '+', encodeRspPacket('S05')]);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('accepts the advertised maximum payload split across checksum bytes', () => {
    const dispatch = vi.spyOn(internal, 'processPacket');
    const packet = encodeRspPacket('q'.repeat(0x3fff));

    socket.emit('data', Buffer.from(packet.slice(0, -1)));
    expect(writes).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();

    socket.emit('data', Buffer.from(packet.slice(-1)));

    expect(writes).toEqual(['+', encodeRspPacket('')]);
    expect(dispatch).toHaveBeenCalledWith(packet, 1);
  });

  it('suppresses ACKs and NAKs after no-ack negotiation', () => {
    socket.emit('data', Buffer.from(encodeRspPacket('QStartNoAckMode')));
    expect(writes).toEqual(['+', encodeRspPacket('OK')]);
    writes.length = 0;
    const dispatch = vi.spyOn(internal, 'processPacket');

    socket.emit(
      'data',
      Buffer.from('$?#00' + encodeRspPacket('q'.repeat(0x4000)) + encodeRspPacket('?')),
    );

    expect(writes).toEqual([encodeRspPacket('S05')]);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('also rejects oversized packets at the direct dispatch boundary', () => {
    expect(
      decodeRspPacket(internal.processPacket(encodeRspPacket('q'.repeat(0x4000)), 1)).data,
    ).toBe('E01');
  });
});

describe('getOrCreateGdbServer / removeGdbServer / listGdbServers', () => {
  it('getOrCreate returns same instance', () => {
    const a = getOrCreateGdbServer('test-key', {
      host: '127.0.0.1',
      port: 0,
      sessionId: 'test-key',
      getSession: () => mockSession,
    });
    const b = getOrCreateGdbServer('test-key', {
      host: '127.0.0.1',
      port: 9999,
      sessionId: 'test-key',
      getSession: () => mockSession,
    });
    expect(a).toBe(b);
  });

  it('listGdbServers returns array', () => {
    expect(Array.isArray(listGdbServers())).toBe(true);
  });

  it('removeGdbServer returns true for known key, false for unknown', () => {
    getOrCreateGdbServer('test-remove', {
      host: '127.0.0.1',
      port: 0,
      sessionId: 'test-remove',
      getSession: () => mockSession,
    });
    expect(removeGdbServer('test-remove')).toBe(true);
    expect(removeGdbServer('test-remove')).toBe(false);
  });
});

describe('applyGdbMemoryWrite (RSP M packet)', () => {
  const baseEngine: GdbEmulatorEngine = {
    readRegister: () => 0,
    writeRegister: () => {},
    readMemory: () => new Uint8Array(0),
  };

  it('applies validated hex through an engine that supports writes', () => {
    const writes: Array<{ address: number; bytes: Uint8Array }> = [];
    const engine: GdbEmulatorEngine = {
      ...baseEngine,
      writeMemory(address, bytes) {
        writes.push({ address, bytes });
      },
    };

    expect(applyGdbMemoryWrite(engine, 0x1000, 2, 'cafe')).toBe(true);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.address).toBe(0x1000);
    expect([...writes[0]!.bytes]).toEqual([0xca, 0xfe]);
  });

  it('rejects writes when the engine has no writeMemory surface', () => {
    // The old handler answered OK after a read-only probe and silently
    // discarded hexData.
    expect(applyGdbMemoryWrite(baseEngine, 0x1000, 1, 'cc')).toBe(false);
  });

  it('rejects length mismatches and non-hex payloads', () => {
    const engine: GdbEmulatorEngine = { ...baseEngine, writeMemory: () => {} };
    expect(applyGdbMemoryWrite(engine, 0x1000, 2, 'cc')).toBe(false); // short
    expect(applyGdbMemoryWrite(engine, 0x1000, 1, 'zz')).toBe(false); // non-hex
  });
});
