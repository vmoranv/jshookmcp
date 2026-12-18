import * as net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeRspPacket, encodeRspPacket } from '@native/GdbRspProtocol';
import { GdbRspServer } from '@native/GdbRspServer';
import type { GdbEmulatorEngine } from '@native/GdbRspServer.types';

class RspWireReader {
  private buffer = '';
  private readonly pending: Array<(token: string) => void> = [];

  push(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    this.flush();
  }

  async next(): Promise<string> {
    const token = this.take();
    // take() yields only non-empty protocol tokens.
    if (token) return token;
    return new Promise((resolve) => this.pending.push(resolve));
  }

  private flush(): void {
    let token: string | undefined;
    while (this.pending.length > 0 && (token = this.take()) !== undefined) {
      this.pending.shift()!(token);
    }
  }

  private take(): string | undefined {
    if (this.buffer.length === 0) return undefined;
    const first = this.buffer[0];
    if (first === '+' || first === '-') {
      this.buffer = this.buffer.slice(1);
      return first;
    }
    const start = this.buffer.indexOf('$');
    if (start < 0) {
      this.buffer = '';
      return undefined;
    }
    if (start > 0) this.buffer = this.buffer.slice(start);
    const hash = this.buffer.indexOf('#', 1);
    if (hash < 0 || this.buffer.length < hash + 3) return undefined;
    const frame = this.buffer.slice(0, hash + 3);
    this.buffer = this.buffer.slice(hash + 3);
    return frame;
  }
}

function createSession() {
  const writes: Array<{ address: number; bytes: Uint8Array }> = [];
  const engine: GdbEmulatorEngine = {
    readRegister: () => 0,
    writeRegister: () => {},
    readMemory: (_address, length) => Uint8Array.from([0xde, 0xad, 0xbe, 0xef].slice(0, length)),
    writeMemory: (address, bytes) => writes.push({ address, bytes }),
  };
  return {
    writes,
    session: { id: 'tcp-interop', emulator: { engine }, createdAt: 0, lastUsedAt: 0 },
  };
}

describe('GdbRspServer TCP interoperability', () => {
  let server: GdbRspServer | undefined;
  let socket: net.Socket | undefined;

  afterEach(async () => {
    socket?.destroy();
    socket = undefined;
    await server?.stop();
    server = undefined;
  });

  it('speaks RSP with a real TCP client, recovers from a bad packet, and enters no-ack mode', async () => {
    const { session, writes } = createSession();
    server = new GdbRspServer({
      host: '127.0.0.1',
      port: 0,
      sessionId: 'tcp-interop',
      getSession: () => session,
    });
    await server.start();

    const reader = new RspWireReader();
    socket = net.createConnection({ host: '127.0.0.1', port: server.status.port });
    socket.on('data', (chunk: Buffer | string) =>
      reader.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
    );
    await new Promise<void>((resolve, reject) => {
      socket!.once('connect', resolve);
      socket!.once('error', reject);
    });

    const request = async (data: string, expectAck = true): Promise<string> => {
      socket!.write(encodeRspPacket(data));
      if (expectAck) expect(await reader.next()).toBe('+');
      const response = await reader.next();
      const decoded = decodeRspPacket(response);
      expect(decoded.valid).toBe(true);
      return decoded.data;
    };

    expect(await request('qSupported:multiprocess+')).toContain('PacketSize=3fff');
    expect(await request('qfThreadInfo')).toBe('m1');
    expect(await request('qsThreadInfo')).toBe('l');
    expect(await request('m1000,4')).toBe('deadbeef');
    expect(await request('M1000,2:cafe')).toBe('OK');
    expect(writes).toHaveLength(1);
    expect(writes[0]!.address).toBe(0x1000);
    expect([...writes[0]!.bytes]).toEqual([0xca, 0xfe]);

    socket.write('$qC#00');
    expect(await reader.next()).toBe('-');
    expect(await request('qC')).toBe('QC1');

    expect(await request('QStartNoAckMode')).toBe('OK');
    expect(await request('qC', false)).toBe('QC1');

    const disconnected = new Promise<void>((resolve) =>
      server!.once('client-disconnected', resolve),
    );
    socket.end();
    await disconnected;
    expect(server.status.clients).toHaveLength(0);
    expect(server.status.noAckMode).toBe(false);
  });
});
