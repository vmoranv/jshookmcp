import { describe, expect, it, vi } from 'vitest';
import { BrowserDiscovery } from '@modules/browser/BrowserDiscovery';

describe('BrowserDiscovery batched PowerShell discovery', () => {
  it('discovers multiple browser types and debug ports in a single PowerShell invocation', async () => {
    const discovery = new BrowserDiscovery();
    const execPowerShellMock = vi.fn(async () =>
      JSON.stringify({
        processes: [
          {
            Id: 1001,
            ProcessName: 'chrome',
            MainWindowTitle: 'Chrome Dev',
            MainWindowHandle: 111,
          },
          {
            Id: 2002,
            ProcessName: 'msedge',
            MainWindowTitle: 'Edge Main',
            MainWindowHandle: 222,
          },
        ],
        commandLines: [
          {
            ProcessId: 1001,
            CommandLine: 'chrome.exe --remote-debugging-port=9225',
          },
        ],
        listeners: [
          {
            OwningProcess: 2002,
            LocalPort: 9222,
          },
        ],
      }),
    );

    Reflect.set(discovery, 'execPowerShell', execPowerShellMock);

    const browsers = await discovery.discoverBrowsers();
    expect(execPowerShellMock).toHaveBeenCalledTimes(1);

    const chrome = browsers.find((b) => b.pid === 1001);
    const edge = browsers.find((b) => b.pid === 2002);
    expect(chrome?.type).toBe('chrome');
    expect(chrome?.debugPort).toBe(9225);
    expect(edge?.type).toBe('edge');
    expect(edge?.debugPort).toBe(9222);
  });

  it('keeps class-only results while deduplicating process matches', async () => {
    const discovery = new BrowserDiscovery();
    const run = vi.fn(async (_command: string) =>
      JSON.stringify({
        processes: [{ Id: 101, ProcessName: 'chrome', MainWindowTitle: 'Browser' }],
        windows: [
          { ProcessId: 101, ClassName: 'Chrome_WidgetWin_1', Title: 'Browser', Handle: 'abc' },
          { ProcessId: 9001, ClassName: 'Chrome_WidgetWin_1', Title: 'Demo', Handle: 'def' },
        ],
      }),
    );
    Reflect.set(discovery, 'execPowerShell', run);
    const result = await discovery.discoverBrowsers();
    expect(result.map((item) => item.pid)).toEqual([101, 9001]);
    expect(result[1]).toMatchObject({ type: 'chrome', title: 'Demo' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toContain('enum-windows-by-class.ps1');
  });
});
