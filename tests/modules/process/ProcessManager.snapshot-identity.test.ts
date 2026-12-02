import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Snapshot correlation: the `Get-Process` half and the `Win32_Process` half are
 * joined by PID *and* creation ticks. A recycled PID (the two timestamps
 * disagree) must not inherit the previous occupant's command line/parent PID.
 */

const state = vi.hoisted(() => {
  const execAsync = vi.fn();
  return { execAsync };
});

vi.mock('child_process', () => ({
  exec: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock('util', () => ({
  promisify: vi.fn(() => state.execAsync),
}));

vi.mock('@src/native/ScriptLoader', () => ({
  ScriptLoader: class {
    getScriptPath = vi.fn(() => 'C:/scripts/enum-windows.ps1');
  },
}));

vi.mock('@src/modules/browser/BrowserDiscovery', () => ({
  BrowserDiscovery: class {
    discoverBrowsers = vi.fn();
    findByWindowClass = vi.fn();
    findByProcessName = vi.fn();
    detectDebugPort = vi.fn();
  },
}));

vi.mock('@src/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { ProcessManager } from '@modules/process/ProcessManager';
import { PROCESS_IDENTITY_TICKS_TOLERANCE } from '@src/constants';

const START_TICKS = 133_000_000_000_000_000;

function snapshot(processes: unknown[], commandLines: unknown[]) {
  return { stdout: JSON.stringify({ processes, commandLines }), stderr: '' };
}

function findProcess(manager: ProcessManager, pattern = 'app') {
  return manager.findProcesses(pattern);
}

describe('ProcessManager snapshot identity matching', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('attaches command line and parent PID when the creation timestamps agree', async () => {
    state.execAsync.mockResolvedValue(
      snapshot(
        [{ Id: 42, ProcessName: 'app', Path: 'C:/app.exe', StartTicks: START_TICKS }],
        [
          {
            ProcessId: 42,
            ParentProcessId: 4,
            CommandLine: 'app.exe --flag',
            CreationTicks: START_TICKS,
          },
        ],
      ),
    );

    const [proc] = await findProcess(new ProcessManager());

    expect(proc?.commandLine).toBe('app.exe --flag');
    expect(proc?.parentPid).toBe(4);
  });

  it('accepts drift inside the tolerance (independently sampled timestamps)', async () => {
    state.execAsync.mockResolvedValue(
      snapshot(
        [{ Id: 42, ProcessName: 'app', StartTicks: START_TICKS }],
        [
          {
            ProcessId: 42,
            ParentProcessId: 4,
            CommandLine: 'app.exe',
            CreationTicks: START_TICKS + PROCESS_IDENTITY_TICKS_TOLERANCE,
          },
        ],
      ),
    );

    const [proc] = await findProcess(new ProcessManager());

    expect(proc?.commandLine).toBe('app.exe');
    expect(proc?.parentPid).toBe(4);
  });

  it('refuses the join when the PID was recycled (timestamps disagree)', async () => {
    state.execAsync.mockResolvedValue(
      snapshot(
        [{ Id: 42, ProcessName: 'app', StartTicks: START_TICKS }],
        [
          {
            ProcessId: 42,
            ParentProcessId: 4,
            CommandLine: 'dead-predecessor.exe --secret',
            CreationTicks: START_TICKS - 60_000_000, // 6 seconds earlier
          },
        ],
      ),
    );

    const [proc] = await findProcess(new ProcessManager());

    // Missing beats wrong: the row still describes the live process.
    expect(proc?.pid).toBe(42);
    expect(proc?.name).toBe('app');
    expect(proc?.commandLine).toBeUndefined();
    expect(proc?.parentPid).toBeUndefined();
  });

  it('refuses the join when either half lacks a timestamp', async () => {
    state.execAsync.mockResolvedValue(
      snapshot(
        [{ Id: 42, ProcessName: 'app', StartTicks: null }],
        [{ ProcessId: 42, ParentProcessId: 4, CommandLine: 'app.exe', CreationTicks: START_TICKS }],
      ),
    );

    const [proc] = await findProcess(new ProcessManager());

    expect(proc?.commandLine).toBeUndefined();
    expect(proc?.parentPid).toBeUndefined();
  });

  it('keeps rows whose PID is absent from the CIM half (e.g. Idle has no StartTime)', async () => {
    state.execAsync.mockResolvedValue(
      snapshot([{ Id: 0, ProcessName: 'Idle', StartTicks: null }], []),
    );

    const [proc] = await findProcess(new ProcessManager(), 'idle');

    expect(proc).toMatchObject({ pid: 0, name: 'Idle' });
    expect(proc?.commandLine).toBeUndefined();
  });

  it('bounds the CIM query and truncates command lines inside the snapshot script', async () => {
    state.execAsync.mockResolvedValue(snapshot([], []));

    await findProcess(new ProcessManager());

    const command = state.execAsync.mock.calls[0]?.[0] as string;
    // A stalled WMI call must not take the whole enumeration down with it.
    expect(command).toContain('-OperationTimeoutSec');
    // Unbounded renderer command lines overflow the exec maxBuffer.
    expect(command).toContain('.Substring(0,');
    expect(command).toContain('StartTicks');
    expect(command).toContain('CreationTicks');
    // The script lives inside a double-quoted -Command argument.
    const script = command.slice(command.indexOf('-Command "') + '-Command "'.length, -1);
    expect(script).not.toContain('"');
  });
});
