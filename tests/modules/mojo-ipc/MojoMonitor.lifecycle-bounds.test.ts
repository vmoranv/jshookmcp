import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
}));

import { MojoMonitor } from '@modules/mojo-ipc/MojoMonitor';

interface MockFridaChild extends EventEmitter {
  kill: ReturnType<typeof vi.fn>;
  stdout: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  stderr: EventEmitter;
  stdin: EventEmitter & { end: ReturnType<typeof vi.fn> };
}

function makeMockChild(): MockFridaChild {
  const child = new EventEmitter() as MockFridaChild;
  child.kill = vi.fn(() => true);
  child.stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  return child;
}

describe('MojoMonitor chunked JSON reassembly, subprocess cleanup, and interface cap', () => {
  afterEach(() => {
    spawnMock.mockReset();
    vi.useRealTimers();
  });

  it('reassembles Frida JSON lines split across stdout chunks and stops prior child on restart', async () => {
    vi.useFakeTimers();
    const firstChild = makeMockChild();
    const secondChild = makeMockChild();
    spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);

    const monitor = new MojoMonitor({ maxInterfaces: 5 });
    Reflect.set(monitor, 'active', true);

    const p1 = monitor.captureWithFrida('chrome');
    const jsonLine = JSON.stringify({
      type: 'mojo-message',
      iface: 'blink.mojom.CustomTest',
      method: 'Ping',
      hex: 'deadbeef',
      size: 4,
    });
    const splitAt = Math.floor(jsonLine.length / 2);
    firstChild.stdout.emit('data', jsonLine.slice(0, splitAt));
    firstChild.stdout.emit('data', `${jsonLine.slice(splitAt)}\n`);
    await vi.advanceTimersByTimeAsync(15_000);
    await p1;

    const msgs = await monitor.getMessages();
    expect(msgs.messages.some((m) => m.interfaceName === 'blink.mojom.CustomTest')).toBe(true);

    const p2 = monitor.captureWithFrida('chrome');
    expect(firstChild.kill).toHaveBeenCalledTimes(1);
    secondChild.emit('close', 0, null);
    await p2;
  });

  it('bounds tracked interfaces to maxInterfaces', async () => {
    const monitor = new MojoMonitor({ maxInterfaces: 4 });
    Reflect.set(monitor, 'active', true);

    for (let i = 0; i < 12; i += 1) {
      monitor.recordMessage({
        timestamp: 1000 + i,
        sourcePid: 1,
        targetPid: 2,
        interfaceName: `custom.mojom.Iface${i}`,
        messageType: 'Op',
        payload: '00',
        size: 1,
      });
    }

    const interfaces = await monitor.listInterfaces();
    expect(interfaces.length).toBeLessThanOrEqual(4);
  });

  it('drops late lines and a buffered tail after the owning child is replaced', async () => {
    vi.useFakeTimers();
    const first = makeMockChild();
    const second = makeMockChild();
    spawnMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const monitor = new MojoMonitor();
    Reflect.set(monitor, 'active', true);
    const line = JSON.stringify({
      type: 'mojo-message',
      iface: 'old.Test',
      method: 'stale',
      hex: '00',
      size: 1,
    });
    const old = monitor.captureWithFrida('fake');
    first.stdout.emit('data', line);
    const next = monitor.captureWithFrida('fake');
    first.emit('close', 0, null);
    first.stdout.emit('data', line + '\n');
    second.emit('close', 0, null);
    await Promise.all([old, next]);
    const messages = await monitor.getMessages();
    expect(messages.messages.some((m) => m.interfaceName === 'old.Test')).toBe(false);
  });

  it('counts all buffered messages when an evicted interface returns', async () => {
    const monitor = new MojoMonitor({ maxInterfaces: 4 });
    Reflect.set(monitor, 'active', true);
    for (const interfaceName of ['A', 'B', 'C', 'D', 'E', 'A']) {
      monitor.recordMessage({
        timestamp: 1,
        sourcePid: 1,
        targetPid: 2,
        interfaceName,
        messageType: 'Op',
        payload: '00',
        size: 1,
      });
    }
    const interfaces = await monitor.listInterfaces();
    expect(interfaces).toHaveLength(4);
    expect(interfaces.find((item) => item.name === 'A')?.pendingMessages).toBe(2);
  });
});
