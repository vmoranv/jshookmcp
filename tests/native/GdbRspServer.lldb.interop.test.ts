import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { GdbRspServer } from '@native/GdbRspServer';
import type { GdbEmulatorEngine } from '@native/GdbRspServer.types';

// Supply an installed LLDB executable to exercise an independent RSP implementation.
const lldbPath = process.env.LLDB_PATH;

async function runLldb(executable: string, commands: string[]): Promise<string> {
  const child = spawn(
    executable,
    ['--no-lldbinit', '--batch', ...commands.flatMap((c) => ['-o', c])],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const timeout = setTimeout(() => child.kill(), 15_000);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    expect(code, `LLDB output:\n${stdout}\n${stderr}`).toBe(0);
    expect(stderr).toBe('');
    return stdout;
  } finally {
    clearTimeout(timeout);
    child.kill();
  }
}

describe.skipIf(!lldbPath)('GdbRspServer real LLDB interoperability', () => {
  it('connects, reads thread/register/memory state, writes memory, and detaches', async () => {
    const memory = Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 1, 2, 3, 4]);
    const engine: GdbEmulatorEngine = {
      readRegister: () => 0,
      writeRegister: () => {},
      readMemory: (address, length) => memory.slice(address, address + length),
      writeMemory: (address, bytes) => memory.set(bytes, address),
    };
    const session = {
      id: 'lldb-interop',
      emulator: { engine },
      createdAt: 0,
      lastUsedAt: 0,
    };
    const server = new GdbRspServer({
      host: '127.0.0.1',
      port: 0,
      sessionId: session.id,
      getSession: () => session,
    });
    await server.start();
    try {
      const output = await runLldb(lldbPath!, [
        `gdb-remote 127.0.0.1:${server.status.port}`,
        'process status',
        'thread list',
        'register read pc',
        'memory read --format x --size 1 --count 4 0x0',
        'memory write 0x4 0xaa 0xbb 0xcc 0xdd',
        'memory read --format x --size 1 --count 4 0x4',
        'detach',
        'quit',
      ]);
      expect(output).toContain('Process 1 stopped');
      expect(output).toMatch(/thread #1: tid = 0x0*1/);
      expect(output).toContain('pc = 0x0000000000000000');
      expect(output).toContain('0xde 0xad 0xbe 0xef');
      expect(output).toContain('0xaa 0xbb 0xcc 0xdd');
      expect([...memory]).toEqual([0xde, 0xad, 0xbe, 0xef, 0xaa, 0xbb, 0xcc, 0xdd]);
      expect(output).toContain('Process 1 detached');
      expect(server.status.totalConnections).toBe(1);
      await expect.poll(() => server.status.clients.length).toBe(0);
      expect(server.status.noAckMode).toBe(false);
    } finally {
      await server.stop();
    }
  });
});
