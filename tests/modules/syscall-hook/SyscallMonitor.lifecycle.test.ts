import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SYSCALL_TRACE_SPAWN_TIMEOUT_MS } from '@src/constants';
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
      ['stop', expect.stringMatching(/^JSHookETW_4321_/), '-ets'],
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

  it('releases the old ETW session on replacement, including an exited creator', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const monitor = new SyscallMonitor();
    const first = createFakeProc();
    Object.defineProperty(first, 'exitCode', { value: 0 });
    vi.spyOn(monitor, 'captureWithETW')
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(createFakeProc());
    const cleanup = vi.fn(async (_name: string) => {});
    Reflect.set(monitor, 'stopEtwKernelSession', cleanup);
    await monitor.start({ backend: 'etw', pid: 1001, simulate: false });
    await monitor.start({ backend: 'etw', pid: 1002, simulate: false });
    expect(cleanup).toHaveBeenCalledTimes(1);
    await monitor.stop();
    await monitor.stop();
    expect(cleanup.mock.calls).toEqual([
      [expect.stringMatching(/^JSHookETW_1001_/)],
      [expect.stringMatching(/^JSHookETW_1002_/)],
    ]);
  });

  it('still releases ETW when killing a late child throws', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const monitor = new SyscallMonitor();
    const waiting = Promise.withResolvers<ChildProcess>();
    const child = createFakeProc();
    vi.spyOn(child, 'kill').mockImplementation(() => {
      throw new Error('cleanup failed');
    });
    vi.spyOn(monitor, 'captureWithETW').mockReturnValue(waiting.promise);
    const cleanup = vi.fn(async () => {});
    Reflect.set(monitor, 'stopEtwKernelSession', cleanup);
    const start = monitor.start({ backend: 'etw', pid: 1001, simulate: false });
    await monitor.stop();
    waiting.resolve(child);
    await expect(start).rejects.toThrow('cleanup failed');
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(monitor.isRunning()).toBe(false);
  });

  it('does not stop an unowned session after the create command spawns but fails', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const monitor = new SyscallMonitor();
    const child = createFakeProc();
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.emit('spawn');
        child.emit('exit', 1);
      });
      return child;
    });
    await monitor.start({ backend: 'etw', pid: 1001, simulate: false });
    const stats = monitor.getStats();
    await monitor.stop();
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(stats.simulate).toBe(true);
    expect(stats.subprocessError).toMatch(/code 1/);
  });

  it('stops only the matching successful creation when the same PID starts twice', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const monitor = new SyscallMonitor();
    const first = createFakeProc();
    const second = createFakeProc();
    const created: string[] = [];
    const stopped: string[] = [];
    spawnMock.mockImplementation((_file: string, args: string[]) => {
      if (args[0] === 'create') {
        created.push(String(args[2]));
        const proc = created.length === 1 ? first : second;
        queueMicrotask(() => proc.emit('spawn'));
        return proc;
      }
      stopped.push(String(args[1]));
      const stopper = createFakeProc();
      queueMicrotask(() => stopper.emit('exit', 0));
      return stopper;
    });
    const options = { backend: 'etw' as const, pid: 1001, simulate: false };
    const oldStart = monitor.start(options);
    const newStart = monitor.start(options);
    await vi.waitFor(() => expect(created).toHaveLength(2));
    second.emit('exit', 0);
    await newStart;
    first.emit('exit', 0);
    await oldStart;
    expect(stopped).toEqual([created[0]]);
    expect(monitor.isRunning()).toBe(true);
    await monitor.stop();
    expect(created[0]).not.toBe(created[1]);
    expect(stopped).toEqual(created);
  });

  it('does not resurrect a replacement after stop during teardown', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const monitor = new SyscallMonitor();
    const end = Promise.withResolvers<void>();
    Reflect.set(monitor, 'stopEtwKernelSession', () => end.promise);
    const capture = vi.spyOn(monitor, 'captureWithETW').mockResolvedValue(createFakeProc());
    const options = { backend: 'etw' as const, pid: 1001, simulate: false };
    await monitor.start(options);
    const restart = monitor.start(options);
    const stopping = monitor.stop();
    end.resolve();
    await Promise.all([restart, stopping]);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(monitor.isRunning()).toBe(false);
  });
  it('releases a successful create that reports completion only after the readiness timeout', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.useFakeTimers();
    try {
      const monitor = new SyscallMonitor();
      const child = createFakeProc();
      const cleanup = vi.fn(async (_name: string) => {});
      Reflect.set(monitor, 'stopEtwKernelSession', cleanup);
      spawnMock.mockReturnValueOnce(child);
      const start = monitor.start({ backend: 'etw', pid: 1001, simulate: false });
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(SYSCALL_TRACE_SPAWN_TIMEOUT_MS + 1);
      await start;
      expect(monitor.getStats().simulate).toBe(true);
      expect(cleanup).not.toHaveBeenCalled();
      child.emit('exit', 0);
      await monitor.stop();
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(spawnMock.mock.calls[0]?.[1][2]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases an ETW session when an external collector replaces it', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const monitor = new SyscallMonitor();
    vi.spyOn(monitor, 'captureWithETW').mockResolvedValueOnce(createFakeProc());
    const cleanup = vi.fn(async () => {});
    Reflect.set(monitor, 'stopEtwKernelSession', cleanup);
    await monitor.start({ backend: 'etw', pid: 1001, simulate: false });
    monitor.ingestExternal('adb', [], 1002);
    expect(monitor.getStats().backend).toBe('adb');
    await monitor.stop();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});
