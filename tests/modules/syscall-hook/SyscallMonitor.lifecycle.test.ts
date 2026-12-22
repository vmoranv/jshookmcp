import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SyscallMonitor } from '@modules/syscall-hook/SyscallMonitor';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: spawnMock,
  };
});

function createFakeProc(): ChildProcess {
  const proc = new EventEmitter() as ChildProcess & {
    kill: ReturnType<typeof vi.fn>;
    unref: ReturnType<typeof vi.fn>;
  };
  proc.kill = vi.fn(() => true);
  proc.unref = vi.fn(() => proc);
  return proc;
}

describe('SyscallMonitor startup ordering and ETW session teardown', () => {
  afterEach(() => {
    spawnMock.mockReset();
    vi.restoreAllMocks();
  });

  it('initializes activeState before spawning so etwProviders and startup events are preserved', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const monitor = new SyscallMonitor();
    const fakeProc = createFakeProc();
    let observedProviders: readonly string[] | undefined;

    vi.spyOn(monitor, 'captureWithETW').mockImplementation(async () => {
      const state = Reflect.get(monitor, 'activeState') as
        | { etwProviders?: readonly string[] }
        | undefined;
      observedProviders = state?.etwProviders;
      const pushFn = Reflect.get(monitor, 'pushCapturedEvent') as (evt: unknown) => void;
      pushFn.call(monitor, {
        timestamp: Date.now(),
        syscall: 'NtCreateFile',
        category: 'file',
        pid: 4321,
        tid: 1,
        args: [],
        returnValue: '0',
        duration: 5,
      });
      return fakeProc;
    });

    await monitor.start({
      backend: 'etw',
      pid: 4321,
      etwProviders: ['Microsoft-Windows-Kernel-File'],
      simulate: false,
    });

    expect(observedProviders).toEqual(['Microsoft-Windows-Kernel-File']);
    const captured = await monitor.captureEvents();
    expect(captured.some((e) => e.syscall === 'NtCreateFile')).toBe(true);

    const stopper = createFakeProc();
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => stopper.emit('exit', 0, null));
      return stopper;
    });

    await monitor.stop();
    expect(fakeProc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(spawnMock).toHaveBeenCalledWith(
      'logman',
      ['stop', 'JSHookETW_4321', '-ets'],
      expect.objectContaining({ windowsHide: true }),
    );
  });

  it('releases a child returned after stop', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const monitor = new SyscallMonitor();
    const child = createFakeProc();
    const waiting = Promise.withResolvers<ChildProcess>();
    vi.spyOn(monitor, 'captureWithStrace').mockReturnValue(waiting.promise);
    const starting = monitor.start({ backend: 'strace', simulate: false });
    await monitor.stop();
    waiting.resolve(child);
    await starting;
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(monitor.isRunning()).toBe(false);
  });
  it('clears the running state when child cleanup throws', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const monitor = new SyscallMonitor();
    const child = createFakeProc();
    vi.spyOn(child, 'kill').mockImplementation(() => {
      throw new Error('cleanup failed');
    });
    vi.spyOn(monitor, 'captureWithStrace').mockResolvedValue(child);
    await monitor.start({ backend: 'strace', simulate: false });
    await expect(monitor.stop()).rejects.toThrow('cleanup failed');
    expect(monitor.isRunning()).toBe(false);
  });
});
