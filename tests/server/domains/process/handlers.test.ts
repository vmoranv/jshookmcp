// @ts-expect-error — auto-suppressed [TS1484]
import { parseJson, ProcessFindResponse } from '@tests/server/domains/shared/mock-factories';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ResponseBuilder } from '@server/domains/shared/ResponseBuilder';

const pm = {
  getPlatform: vi.fn(() => 'win32'),
  findProcesses: vi.fn(),
  getProcessByPid: vi.fn(),
  getProcessCommandLine: vi.fn(),
  checkDebugPort: vi.fn(),
  getProcessWindows: vi.fn(),
  launchWithDebug: vi.fn(),
  killProcess: vi.fn(),
};
const mm = {
  checkDebugPort: vi.fn(),
  enumerateModules: vi.fn(),
};

const unifiedPmCtor = vi.fn(() => pm);
const memoryCtor = vi.fn(() => mm);

vi.mock('@src/modules/process/index', () => ({
  UnifiedProcessManager: function UnifiedProcessManagerMock() {
    return unifiedPmCtor();
  },
  MemoryManager: function MemoryManagerMock() {
    return memoryCtor();
  },
}));

import { ProcessToolHandlers } from '@server/domains/process/handlers';

describe('ProcessToolHandlers', () => {
  let handlers: ProcessToolHandlers;

  beforeEach(() => {
    vi.clearAllMocks();
    handlers = new ProcessToolHandlers();
  });

  it('returns process_check_debug_port results through the facade', async () => {
    pm.checkDebugPort.mockResolvedValue(9333);

    const body = parseJson<ProcessFindResponse>(
      await handlers.handleProcessCheckDebugPort({ pid: 77 }),
    );
    expect(body.success).toBe(true);
    expect(body.debugPort).toBe(9333);
    expect(body.canAttach).toBe(true);
    expect(body.attachUrl).toBe('http://localhost:9333');
  });

  it('keeps process wrapper responses un-nested', async () => {
    pm.checkDebugPort.mockResolvedValue(9333);

    const body = parseJson<ProcessFindResponse & { content?: unknown }>(
      await handlers.handleProcessCheckDebugPortTool({ pid: 77 }),
    );
    expect(body.success).toBe(true);
    expect(body.debugPort).toBe(9333);
    expect(body.content).toBeUndefined();
  });

  it('turns process wrapper failures into structured errors', async () => {
    (handlers as any).handleProcessFind = vi.fn().mockRejectedValue(new Error('find failed'));
    const result = await handlers.handleProcessFindTool({});
    const body = ResponseBuilder.parse<Record<string, unknown>>(result);
    expect(body).toMatchObject({
      success: false,
      error: 'find failed',
      message: 'find failed',
    });
  });

  it('treats a missing pattern as match-all so process_list {} works', async () => {
    pm.findProcesses.mockResolvedValue([
      { pid: 1, name: 'a.exe', executablePath: 'C:/a.exe' },
      { pid: 2, name: 'b.exe', executablePath: 'C:/b.exe' },
    ]);

    const body = parseJson<ProcessFindResponse>(await handlers.handleProcessFindTool({}));

    expect(pm.findProcesses).toHaveBeenCalledWith('');
    expect(body.success).toBe(true);
    expect(body.pattern).toBe('');
    expect(body.count).toBe(2);
    expect(body.processes).toHaveLength(2);
  });

  it('surfaces the command line and parent pid so renderers can be classified', async () => {
    const commandLine = 'C:/chrome.exe --type=renderer --remote-debugging-port=9222 --lang=zh-CN';
    pm.findProcesses.mockResolvedValue([
      {
        pid: 10,
        name: 'chrome.exe',
        execPath: 'C:/chrome.exe',
        executablePath: 'C:/chrome.exe',
        commandLine,
        parentPid: 3,
      },
      { pid: 11, name: 'chrome.exe', executablePath: 'C:/chrome.exe' },
    ]);

    const body = parseJson<ProcessFindResponse>(await handlers.handleProcessFindTool({}));

    expect(body.processes?.[0]).toMatchObject({
      pid: 10,
      commandLine,
      parentPid: 3,
    });
    expect(body.processes?.[1]?.commandLine).toBeUndefined();
  });

  it('head-truncates an over-long command line and says so', async () => {
    const longSwitch = `--feature-flags=${'x'.repeat(900)}`;
    pm.findProcesses.mockResolvedValue([
      {
        pid: 20,
        name: 'chrome.exe',
        executablePath: 'C:/chrome.exe',
        commandLine: `C:/chrome.exe --type=renderer ${longSwitch}`,
      },
    ]);

    const body = parseJson<ProcessFindResponse>(await handlers.handleProcessFindTool({}));
    const commandLine = String(body.processes?.[0]?.commandLine ?? '');

    // The `--type=` discriminator must survive the cut.
    expect(commandLine.startsWith('C:/chrome.exe --type=renderer ')).toBe(true);
    expect(commandLine).toContain('more chars; use process_get');
    expect(commandLine.length).toBeLessThan(650);
  });

  it('redacts credential switches before returning a command line', async () => {
    pm.findProcesses.mockResolvedValue([
      {
        pid: 30,
        name: 'svc.exe',
        executablePath: 'C:/svc.exe',
        commandLine: 'C:/svc.exe --type=renderer --password=hunter2 --token abcd1234',
      },
    ]);

    const body = parseJson<ProcessFindResponse>(await handlers.handleProcessFindTool({}));
    const commandLine = String(body.processes?.[0]?.commandLine ?? '');

    expect(commandLine).toContain('--type=renderer');
    expect(commandLine).toContain('--password=[REDACTED]');
    expect(commandLine).toContain('--token [REDACTED]');
    expect(commandLine).not.toContain('hunter2');
    expect(commandLine).not.toContain('abcd1234');
  });

  it('still validates a non-string pattern', async () => {
    const body = parseJson<Record<string, unknown>>(
      await handlers.handleProcessFindTool({ pattern: 42 }),
    );

    expect(body.success).toBe(false);
    expect(pm.findProcesses).not.toHaveBeenCalled();
  });

  it('returns check_debug_port results through the injection facade', async () => {
    mm.checkDebugPort.mockResolvedValue({ success: true, isDebugged: false });

    const body = parseJson<ProcessFindResponse>(await handlers.handleCheckDebugPort({ pid: 77 }));
    expect(body.success).toBe(true);
    expect(body.pid).toBe(77);
    expect(body.isDebugged).toBe(false);
  });

  it('returns enumerate_modules results through the injection facade', async () => {
    mm.enumerateModules.mockResolvedValue({
      success: true,
      modules: [{ name: 'app.dll', baseAddress: '0x1000', size: 4096 }],
    });

    const body = parseJson<ProcessFindResponse>(await handlers.handleEnumerateModules({ pid: 77 }));
    expect(body.success).toBe(true);
    expect(body.pid).toBe(77);
    expect(body.moduleCount).toBe(1);
    expect(body.modules[0]!.name).toBe('app.dll');
  });

  it('returns a stable failure message when process_launch_debug cannot resolve a process', async () => {
    pm.launchWithDebug.mockResolvedValue(null);

    const body = parseJson<ProcessFindResponse>(
      await handlers.handleProcessLaunchDebug({
        executablePath: 'C:/browser.exe',
        debugPort: 9222,
        args: ['--headless'],
      }),
    );

    expect(body.success).toBe(false);
    expect(body.message).toBe('Failed to launch process');
    expect(body.error).toBeUndefined();
  });

  it('refuses to merge details when the PID was reused between lookups', async () => {
    pm.getProcessByPid.mockResolvedValue({
      pid: 77,
      name: 'chrome',
      executablePath: 'C:/chrome.exe',
    });
    // Command-line snapshot sees a DIFFERENT process at the reused PID.
    pm.getProcessCommandLine.mockResolvedValue({
      commandLine: 'C:/malware.exe --x',
      parentPid: 1,
      name: 'malware.exe',
    });

    const body = parseJson<{ success: boolean; message: string; process?: unknown }>(
      await handlers.handleProcessGet({ pid: 77 }),
    );
    expect(body.success).toBe(false);
    expect(body.message).toContain('changed during lookup');
    expect(body.process).toBeUndefined();
    // Must not proceed to debug-port probing on a mismatched identity.
    expect(pm.checkDebugPort).not.toHaveBeenCalled();
  });

  it('awaits the command-line lookup before returning the not-found response', async () => {
    pm.getProcessByPid.mockResolvedValue(null);
    // Gate the command-line lookup: Promise.all must wait for it even on the
    // not-found path, so the response must stay pending until we release it.
    const { promise, resolve } = Promise.withResolvers<{ commandLine?: string }>();
    pm.getProcessCommandLine.mockReturnValue(promise);

    let settled = false;
    const responsePromise = handlers.handleProcessGet({ pid: 77 }).then((r) => {
      settled = true;
      return r;
    });
    // Flush microtasks: a non-awaiting implementation would settle here.
    await Promise.resolve();
    expect(settled).toBe(false);

    resolve({});
    const body = parseJson<{ success: boolean; message: string }>(await responsePromise);
    expect(body.success).toBe(false);
    expect(body.message).toContain('not found');
  });
});
