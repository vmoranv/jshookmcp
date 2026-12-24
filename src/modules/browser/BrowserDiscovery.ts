import { ScriptLoader } from '@native/ScriptLoader';
import { DEBUG_PORT_CANDIDATES } from '@src/constants/server';

const DEFAULT_POWERSHELL_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const SINGLE_QUERY_MAX_BUFFER_BYTES = 1024 * 1024;
const BATCH_CIM_OPERATION_TIMEOUT_SEC = 5;
const BATCH_COMMAND_LINE_MAX_CHARS = 4096;
const REMOTE_DEBUGGING_PORT_PATTERN = /--remote-debugging-port=(\d+)/;

export interface BrowserInfo {
  type: 'chrome' | 'edge' | 'firefox' | 'unknown';
  pid: number;
  hwnd?: string;
  title?: string;
  debugPort?: number;
}

export interface BrowserSignature {
  windowClasses: string[];
  processNames: string[];
  mainWindowTitle?: RegExp;
  debugPorts: number[];
}

interface BatchProcessRow {
  Id?: unknown;
  ProcessName?: unknown;
  MainWindowTitle?: unknown;
  MainWindowHandle?: unknown;
}

interface BatchCommandLineRow {
  ProcessId?: unknown;
  CommandLine?: unknown;
}

interface BatchListenerRow {
  OwningProcess?: unknown;
  LocalPort?: unknown;
}

interface BatchPowerShellPayload {
  windows?: unknown;
  processes?: BatchProcessRow | BatchProcessRow[] | null;
  commandLines?: BatchCommandLineRow | BatchCommandLineRow[] | null;
  listeners?: BatchListenerRow | BatchListenerRow[] | null;
}

interface NormalizedProcessRecord {
  pid: number;
  processName: string;
  hwnd?: string;
  title?: string;
}

interface BatchDiscoverySnapshot {
  windows: BrowserInfo[];
  processes: NormalizedProcessRecord[];
  commandLines: Map<number, string>;
  listeningPorts: Map<number, Set<number>>;
}

/**
 * Parse a positive integer PID from untrusted JSON output.
 *
 * @param value - Raw PID field from PowerShell JSON output.
 * @returns Validated positive integer PID, or `null` if invalid.
 */
function readPositivePid(value: unknown): number | null {
  const pid = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Normalize a PowerShell `ConvertTo-Json` field into a homogeneous array.
 *
 * @param value - Parsed JSON field that may be null, a single object, or an array.
 * @returns Normalized array of items.
 */
function normalizeJsonCollection<T>(value: T | T[] | null | undefined): T[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (value === null || value === undefined) {
    return [];
  }
  return [value];
}

/**
 * Extract `--remote-debugging-port=<port>` from a browser command line string.
 *
 * @param commandLine - Raw process command line text.
 * @returns Parsed debug port number, or `null` when absent.
 */
function extractDebugPortFromCommandLine(commandLine: string | undefined): number | null {
  if (!commandLine) {
    return null;
  }
  const match = REMOTE_DEBUGGING_PORT_PATTERN.exec(commandLine);
  const rawPort = match?.at(1);
  if (!rawPort) {
    return null;
  }
  const port = Number.parseInt(rawPort, 10);
  return Number.isInteger(port) && port > 0 ? port : null;
}

export class BrowserDiscovery {
  protected scriptLoader: ScriptLoader;
  private batchDiscoveryDepth = 0;
  private batchSnapshotPromise: Promise<BatchDiscoverySnapshot> | null = null;

  protected browserSignatures: Map<string, BrowserSignature> = new Map([
    [
      'chrome',
      {
        windowClasses: ['Chrome_WidgetWin_0', 'Chrome_WidgetWin_1', 'Chrome_WidgetWin_*'],
        processNames: ['chrome.exe', 'chrome'],
        mainWindowTitle: /.*- Google Chrome$/,
        debugPorts: [...DEBUG_PORT_CANDIDATES],
      },
    ],
    [
      'edge',
      {
        windowClasses: ['Edge_WidgetWin_0', 'Edge_WidgetWin_1', 'Edge_WidgetWin_*'],
        processNames: ['msedge.exe', 'msedge'],
        mainWindowTitle: /.*- Microsoft Edge$/,
        debugPorts: [9222, 9229],
      },
    ],
    [
      'firefox',
      {
        windowClasses: ['MozillaWindowClass'],
        processNames: ['firefox.exe', 'firefox'],
        mainWindowTitle: /.*- Mozilla Firefox$/,
        debugPorts: [9222],
      },
    ],
  ]);

  constructor() {
    this.scriptLoader = new ScriptLoader();
  }

  /** Strip all characters that are dangerous in PowerShell contexts. */
  protected sanitizePsInput(value: string): string {
    return value.replace(/[`$"'{}();|<>@#%!\\\n\r]/g, '');
  }

  private escapePowerShellSingleQuoted(value: string): string {
    return this.sanitizePsInput(value).replace(/'/g, "''");
  }

  /** Upper bound for a single discovery PowerShell invocation. */
  private static readonly POWERSHELL_TIMEOUT_MS = 15_000;

  /**
   * Run a PowerShell `-Command` and return its stdout. The `powershell.exe`
   * invocation shape (promisified execFile + fixed flags) is shared by all
   * discovery queries; callers keep their own try/catch and output parsing.
   *
   * @param command - PowerShell script text passed to `-Command`.
   * @param maxBuffer - Maximum stdout buffer size in bytes.
   * @returns Raw stdout returned by PowerShell.
   */
  private async execPowerShell(
    command: string,
    maxBuffer = DEFAULT_POWERSHELL_MAX_BUFFER_BYTES,
  ): Promise<string> {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', command], {
      maxBuffer,
      windowsHide: true,
      timeout: BrowserDiscovery.POWERSHELL_TIMEOUT_MS,
    });
    return stdout;
  }

  /**
   * Discover all running browsers across configured signatures.
   * Uses a single batched PowerShell query on Windows so process enumeration,
   * command-line extraction, and listening TCP ports are joined in memory
   * instead of spawning dozens of sequential `powershell.exe` processes.
   *
   * @returns Discovered browser instances with detected debug ports.
   */
  async discoverBrowsers(): Promise<BrowserInfo[]> {
    const results = new Map<number, BrowserInfo>();
    this.batchDiscoveryDepth += 1;
    try {
      for (const [type, signature] of this.browserSignatures) {
        const browsers = await this.findBySignature(type, signature);
        for (const browser of browsers) {
          if (!results.has(browser.pid)) results.set(browser.pid, browser);
        }
      }
      return Array.from(results.values());
    } finally {
      this.batchDiscoveryDepth -= 1;
      if (this.batchDiscoveryDepth <= 0) {
        this.batchDiscoveryDepth = 0;
        this.batchSnapshotPromise = null;
      }
    }
  }

  /**
   * Return or lazily execute the active single-flight PowerShell snapshot for
   * an ongoing `discoverBrowsers()` call.
   *
   * @returns Parsed process, command-line, and listening-port tables.
   */
  private getOrLoadBatchSnapshot(): Promise<BatchDiscoverySnapshot> {
    this.batchSnapshotPromise ??= this.collectBatchSnapshot();
    return this.batchSnapshotPromise;
  }

  /**
   * Collect target browser processes, command lines, and listening TCP ports
   * in a single PowerShell invocation.
   *
   * @returns In-memory discovery snapshot ready for signature correlation.
   */
  private async collectBatchSnapshot(): Promise<BatchDiscoverySnapshot> {
    const emptySnapshot: BatchDiscoverySnapshot = {
      processes: [],
      windows: [],
      commandLines: new Map(),
      listeningPorts: new Map(),
    };

    const normalizedPatterns = this.collectTargetProcessPatterns();
    const classes = Array.from(this.browserSignatures.values())
      .flatMap((signature) => signature.windowClasses)
      .filter((pattern) => /^[a-zA-Z0-9_.*-]+$/.test(pattern));
    if (normalizedPatterns.length === 0 && classes.length === 0) {
      return emptySnapshot;
    }

    const windowScript = this.scriptLoader
      .getScriptPath('enum-windows-by-class.ps1')
      .replaceAll("'", "''");
    const classList = classes.map((name) => "'" + name + "'").join(', ');
    const psPatternsLiteral = normalizedPatterns.map((pat) => `'${pat}'`).join(', ');
    const psCommand =
      `$windows = (& '${windowScript}' -ClassPattern @(${classList}) | ConvertFrom-Json); ` +
      `$patterns = @(${psPatternsLiteral}); ` +
      `$procs = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { ` +
      `$pn = [string]$_.ProcessName; ` +
      `foreach ($pat in $patterns) { if ($pn -like "*$pat*") { return $true } } ` +
      `return $false ` +
      `} | Select-Object Id, ProcessName, MainWindowTitle, MainWindowHandle); ` +
      `$pidMap = @{}; ` +
      `foreach ($p in $procs) { if ($null -ne $p.Id) { $pidMap[[int]$p.Id] = $true } }; ` +
      `foreach ($w in $windows) { if ($null -ne $w.ProcessId) { $pidMap[[int]$w.ProcessId] = $true } }; ` +
      `$cmdlines = if ($pidMap.Count -gt 0) { ` +
      `@(Get-CimInstance Win32_Process -OperationTimeoutSec ${BATCH_CIM_OPERATION_TIMEOUT_SEC} ` +
      `-ErrorAction SilentlyContinue | Where-Object { $pidMap.ContainsKey([int]$_.ProcessId) } | ` +
      `Select-Object ProcessId, @{ n = 'CommandLine'; e = { ` +
      `if ($_.CommandLine -and $_.CommandLine.Length -gt ${BATCH_COMMAND_LINE_MAX_CHARS}) { ` +
      `$_.CommandLine.Substring(0, ${BATCH_COMMAND_LINE_MAX_CHARS}) } else { $_.CommandLine } } }) ` +
      `} else { @() }; ` +
      `$listeners = if ($pidMap.Count -gt 0) { ` +
      `@(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ` +
      `Where-Object { $pidMap.ContainsKey([int]$_.OwningProcess) } | ` +
      `Select-Object OwningProcess, LocalPort) ` +
      `} else { @() }; ` +
      `@{ windows = $windows; processes = $procs; commandLines = $cmdlines; listeners = $listeners } | ` +
      `ConvertTo-Json -Compress -Depth 4`;

    try {
      const stdout = await this.execPowerShell(psCommand);
      return this.parseBatchSnapshot(stdout);
    } catch (error) {
      console.error('Failed to collect batched browser discovery snapshot:', error);
      return emptySnapshot;
    }
  }

  /**
   * Build deduplicated, sanitized base process-name patterns across all configured browser signatures.
   *
   * @returns Sanitized lowercase process-name stems suitable for PowerShell `-like` filtering.
   */
  private collectTargetProcessPatterns(): string[] {
    const patterns = new Set<string>();
    for (const signature of this.browserSignatures.values()) {
      for (const rawName of signature.processNames) {
        const stem = this.escapePowerShellSingleQuoted(rawName)
          .replace(/\.exe$/i, '')
          .trim()
          .toLowerCase();
        if (stem.length > 0) {
          patterns.add(stem);
        }
      }
    }
    return Array.from(patterns);
  }

  /**
   * Parse the batched PowerShell JSON output into indexed in-memory lookup tables.
   *
   * @param stdout - Raw JSON stdout from `collectBatchSnapshot`.
   * @returns Normalized process list, PID-to-command-line map, and PID-to-listening-ports map.
   */
  private parseBatchSnapshot(stdout: string): BatchDiscoverySnapshot {
    const snapshot: BatchDiscoverySnapshot = {
      processes: [],
      windows: [],
      commandLines: new Map(),
      listeningPorts: new Map(),
    };

    const trimmed = stdout.trim();
    if (!trimmed || trimmed === 'null') {
      return snapshot;
    }

    try {
      const payload = JSON.parse(trimmed) as BatchPowerShellPayload | null;
      if (!payload || typeof payload !== 'object') {
        return snapshot;
      }

      if (payload.windows)
        snapshot.windows = this.parseWindowsResult(JSON.stringify(payload.windows), '');
      for (const rawProc of normalizeJsonCollection(payload.processes)) {
        const pid = readPositivePid(rawProc.Id);
        if (pid === null) {
          continue;
        }
        const processName = typeof rawProc.ProcessName === 'string' ? rawProc.ProcessName : '';
        const hwnd =
          rawProc.MainWindowHandle !== undefined && rawProc.MainWindowHandle !== null
            ? String(rawProc.MainWindowHandle)
            : undefined;
        const title =
          typeof rawProc.MainWindowTitle === 'string' ? rawProc.MainWindowTitle : undefined;
        snapshot.processes.push({ pid, processName, hwnd, title });
      }

      // Shared window classes can label Edge as Chrome. Use a window only
      // when the batch has no matching process name for that PID.
      const patterns = this.collectTargetProcessPatterns();
      const matchedPids = new Set<number>();
      for (const proc of snapshot.processes) {
        const name = proc.processName.toLowerCase();
        if (patterns.some((stem) => name.includes(stem))) matchedPids.add(proc.pid);
      }
      snapshot.windows = snapshot.windows.filter((win) => !matchedPids.has(win.pid));

      for (const rawCmd of normalizeJsonCollection(payload.commandLines)) {
        const pid = readPositivePid(rawCmd.ProcessId);
        if (
          pid !== null &&
          typeof rawCmd.CommandLine === 'string' &&
          rawCmd.CommandLine.length > 0
        ) {
          snapshot.commandLines.set(pid, rawCmd.CommandLine);
        }
      }

      for (const rawListener of normalizeJsonCollection(payload.listeners)) {
        const pid = readPositivePid(rawListener.OwningProcess);
        const port = readPositivePid(rawListener.LocalPort);
        if (pid === null || port === null) {
          continue;
        }
        let ports = snapshot.listeningPorts.get(pid);
        if (!ports) {
          ports = new Set<number>();
          snapshot.listeningPorts.set(pid, ports);
        }
        ports.add(port);
      }
    } catch (error) {
      console.error('Failed to parse batched browser discovery snapshot:', error);
    }

    return snapshot;
  }

  /**
   * Match one browser signature and correlate debug ports against an in-memory batch snapshot.
   *
   * @param type - Browser type identifier (`chrome`, `edge`, `firefox`).
   * @param signature - Signature configuration for the browser type.
   * @param snapshot - Batched discovery snapshot.
   * @returns Deduplicated `BrowserInfo` entries for the signature.
   */
  private matchSignatureFromSnapshot(
    type: string,
    signature: BrowserSignature,
    snapshot: BatchDiscoverySnapshot,
  ): BrowserInfo[] {
    const results: BrowserInfo[] = [];
    const seenPids = new Set<number>();
    const stems = signature.processNames
      .map((name) =>
        this.sanitizePsInput(name)
          .replace(/\.exe$/i, '')
          .trim()
          .toLowerCase(),
      )
      .filter((stem) => stem.length > 0);

    for (const proc of snapshot.processes) {
      if (seenPids.has(proc.pid)) {
        continue;
      }
      const lowerName = proc.processName.toLowerCase();
      const matchesName = stems.some((stem) => lowerName.includes(stem));
      if (!matchesName) {
        continue;
      }

      seenPids.add(proc.pid);
      results.push({
        type: type as BrowserInfo['type'],
        pid: proc.pid,
        hwnd: proc.hwnd,
        title: proc.title,
      });
    }

    for (const win of snapshot.windows) {
      if (win.type !== type || seenPids.has(win.pid)) continue;
      seenPids.add(win.pid);
      results.push({ ...win });
    }

    for (const entry of results) {
      const listening = snapshot.listeningPorts.get(entry.pid);
      const port =
        extractDebugPortFromCommandLine(snapshot.commandLines.get(entry.pid)) ??
        signature.debugPorts.find((candidate) => listening?.has(candidate));
      if (port !== undefined) entry.debugPort = port;
    }
    return results;
  }

  /**
   * Discover browsers by signature.
   *
   * @param type - Browser type identifier.
   * @param signature - Browser signature rules.
   * @returns Discovered browser instances matching `signature`.
   */
  protected async findBySignature(
    type: string,
    signature: BrowserSignature,
  ): Promise<BrowserInfo[]> {
    if (this.batchDiscoveryDepth > 0) {
      const snapshot = await this.getOrLoadBatchSnapshot();
      return this.matchSignatureFromSnapshot(type, signature, snapshot);
    }

    const results: BrowserInfo[] = [];
    const seenPids = new Set<number>();

    for (const processName of signature.processNames) {
      const processes = await this.findByProcessName(processName);
      for (const proc of processes) {
        if (!seenPids.has(proc.pid)) {
          seenPids.add(proc.pid);
          results.push({
            type: type as BrowserInfo['type'],
            pid: proc.pid,
            hwnd: proc.hwnd,
            title: proc.title,
          });
        }
      }
    }

    for (const windowClass of signature.windowClasses) {
      const windows = await this.findByWindowClass(windowClass);
      for (const win of windows) {
        if (!seenPids.has(win.pid)) {
          seenPids.add(win.pid);
          results.push({
            type: type as BrowserInfo['type'],
            pid: win.pid,
            hwnd: win.hwnd,
            title: win.title,
          });
        }
      }
    }

    for (const browser of results) {
      const debugPort = await this.detectDebugPort(browser.pid, signature.debugPorts);
      if (debugPort) {
        browser.debugPort = debugPort;
      }
    }

    return results;
  }

  /**
   * Discover browser by window handle
   */
  async findByWindowClass(classNamePattern: string): Promise<BrowserInfo[]> {
    const scriptPath = this.scriptLoader.getScriptPath('enum-windows-by-class.ps1');

    try {
      const escapedPattern = this.escapePowerShellSingleQuoted(classNamePattern);
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const execFileAsync = promisify(execFile);
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          scriptPath,
          '-ClassPattern',
          escapedPattern,
        ],
        {
          maxBuffer: 1024 * 1024 * 10,
          windowsHide: true,
          timeout: BrowserDiscovery.POWERSHELL_TIMEOUT_MS,
        },
      );

      return this.parseWindowsResult(stdout, classNamePattern);
    } catch (error) {
      console.error(`Failed to find windows by class '${classNamePattern}':`, error);
      return [];
    }
  }

  /**
   * Discover browser by process name
   */
  async findByProcessName(name: string): Promise<BrowserInfo[]> {
    try {
      const escapedPattern = this.escapePowerShellSingleQuoted(name);
      const psCommand =
        `$Pattern='${escapedPattern}'; Get-Process -Name "*$Pattern*" -ErrorAction SilentlyContinue | ` +
        'Select-Object Id, ProcessName, Path, MainWindowTitle, MainWindowHandle, CPU, WorkingSet64 | ' +
        'ConvertTo-Json -Compress';
      const stdout = await this.execPowerShell(psCommand);

      return this.parseProcessResult(stdout, name);
    } catch (error) {
      console.error(`Failed to find process by name '${name}':`, error);
      return [];
    }
  }

  /**
   * Parse Windows window results
   */
  protected parseWindowsResult(stdout: string, _classNamePattern: string): BrowserInfo[] {
    const results: BrowserInfo[] = [];

    if (!stdout.trim() || stdout.trim() === 'null') {
      return results;
    }

    try {
      const data = JSON.parse(stdout.trim());
      const windows = Array.isArray(data) ? data : [data];

      for (const win of windows) {
        let type: BrowserInfo['type'] = 'unknown';
        const title = win.Title || '';

        for (const [browserType, signature] of this.browserSignatures) {
          if (signature.mainWindowTitle?.test(title)) {
            type = browserType as BrowserInfo['type'];
            break;
          }
        }

        if (type === 'unknown') {
          for (const [browserType, signature] of this.browserSignatures) {
            for (const pattern of signature.windowClasses) {
              const regexPattern = pattern.replace(/\*/g, '.*');
              if (new RegExp(regexPattern).test(win.ClassName || '')) {
                type = browserType as BrowserInfo['type'];
                break;
              }
            }
            if (type !== 'unknown') break;
          }
        }

        const pid = readPositivePid(win.ProcessId);
        if (pid === null) {
          continue;
        }

        results.push({
          type,
          pid,
          hwnd: win.Handle,
          title: win.Title,
        });
      }
    } catch (error) {
      console.error('Failed to parse windows result:', error);
    }

    return results;
  }

  /**
   * Parse process results
   */
  private parseProcessResult(stdout: string, _name: string): BrowserInfo[] {
    const results: BrowserInfo[] = [];

    if (!stdout.trim() || stdout.trim() === 'null') {
      return results;
    }

    try {
      const data = JSON.parse(stdout.trim());
      const processes = Array.isArray(data) ? data : [data];

      for (const proc of processes) {
        let type: BrowserInfo['type'] = 'unknown';
        const procName = (proc.ProcessName || '').toLowerCase();

        if (procName.includes('chrome')) {
          type = 'chrome';
        } else if (procName.includes('msedge') || procName.includes('edge')) {
          type = 'edge';
        } else if (procName.includes('firefox')) {
          type = 'firefox';
        }

        const pid = readPositivePid(proc.Id);
        if (pid === null) {
          continue;
        }

        results.push({
          type,
          pid,
          hwnd: proc.MainWindowHandle?.toString(),
          title: proc.MainWindowTitle,
        });
      }
    } catch (error) {
      console.error('Failed to parse process result:', error);
    }

    return results;
  }

  /**
   * Detect debug port
   */
  async detectDebugPort(pid: number, ports: number[]): Promise<number | null> {
    const debugPortFromCmdline = await this.checkDebugPortFromCommandLine(pid);
    if (debugPortFromCmdline) {
      return debugPortFromCmdline;
    }

    for (const port of ports) {
      if (await this.checkPort(pid, port)) {
        return port;
      }
    }

    return null;
  }

  /**
   * Check debug port from command line arguments
   */
  private async checkDebugPortFromCommandLine(pid: number): Promise<number | null> {
    try {
      if (!Number.isFinite(pid) || pid <= 0) {
        return null;
      }

      const psCommand =
        `Get-CimInstance Win32_Process -Filter "ProcessId = ${Math.trunc(pid)}" | ` +
        'Select-Object CommandLine, ParentProcessId | ConvertTo-Json -Compress';
      const stdout = await this.execPowerShell(psCommand, SINGLE_QUERY_MAX_BUFFER_BYTES);

      if (!stdout.trim() || stdout.trim() === 'null') {
        return null;
      }

      const data = JSON.parse(stdout.trim());
      const commandLine = data.CommandLine || '';

      const match = commandLine.match(/--remote-debugging-port=(\d+)/);
      if (match?.[1]) {
        return parseInt(match[1], 10);
      }

      return null;
    } catch {
      return null;
    }
  }

  /**
   * Check if specified port is being listened by process
   */
  private async checkPort(pid: number, port: number): Promise<boolean> {
    try {
      if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(port) || port <= 0) {
        return false;
      }

      const psCommand =
        `Get-NetTCPConnection -OwningProcess ${Math.trunc(pid)} -State Listen -ErrorAction ` +
        `SilentlyContinue | ` +
        'Select-Object LocalPort | ConvertTo-Json -Compress';
      const stdout = await this.execPowerShell(psCommand, SINGLE_QUERY_MAX_BUFFER_BYTES);

      if (!stdout.trim() || stdout.trim() === 'null') {
        return false;
      }

      const data = JSON.parse(stdout.trim());
      const connections = Array.isArray(data) ? data : [data];

      for (const conn of connections) {
        if (conn.LocalPort === port) {
          return true;
        }
      }

      return false;
    } catch {
      return false;
    }
  }
}
