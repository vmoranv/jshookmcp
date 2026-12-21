import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.fn((_file: string, _args: string[], _opts: unknown, cb?: () => void) => {
  cb?.();
});

vi.mock('node:child_process', () => ({
  execFile: (...args: [string, string[], unknown, (() => void)?]) => execFileMock(...args),
}));

import { ProcessRegistry } from '@utils/ProcessRegistry';

describe('ProcessRegistry defensive error listener and Windows tree kill', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    execFileMock.mockClear();
  });

  it('attaches a defensive error listener on register and detaches it on unregister', () => {
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 4321,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(),
    }) as unknown as ChildProcess;

    ProcessRegistry.register(fakeChild);
    ProcessRegistry.register(fakeChild);
    expect(fakeChild.listenerCount('close')).toBe(1);
    expect(fakeChild.listenerCount('error')).toBe(1);
    expect(() => fakeChild.emit('error', new Error('ENOENT'))).not.toThrow();

    ProcessRegistry.unregister(fakeChild);
    expect(fakeChild.listenerCount('error')).toBe(0);
  });

  it('uses taskkill /F /T /PID on win32 when a child ignores SIGTERM', async () => {
    vi.useFakeTimers();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

    const killSpy = vi.fn();
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 9876,
      exitCode: null,
      signalCode: null,
      kill: killSpy,
    }) as unknown as ChildProcess;

    ProcessRegistry.register(fakeChild);
    const shutdownPromise = ProcessRegistry.terminateAll();

    await vi.advanceTimersByTimeAsync(10_000);
    await shutdownPromise;

    expect(execFileMock).toHaveBeenCalledWith(
      'taskkill',
      ['/F', '/T', '/PID', '9876'],
      { windowsHide: true },
      expect.any(Function),
    );
    expect(killSpy).not.toHaveBeenCalledWith('SIGKILL');
  });
});
