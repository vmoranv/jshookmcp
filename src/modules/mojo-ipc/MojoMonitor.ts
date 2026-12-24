import { spawn, type ChildProcess } from 'node:child_process';
import { MOJO_MONITOR_TIMEOUT_MS, MOJO_FRIDA_PROBE_TIMEOUT_MS } from '@src/constants';
import { readEnvBoolean, readEnvInteger } from '@src/config/environment';
import { ProcessRegistry } from '@utils/ProcessRegistry';

/**
 * Hard cap on buffered Mojo messages. The monitor is a domain-level singleton
 * shared across every MCP session, so an unbounded buffer OOMs the process over
 * hours of live capture. When the ring is full the oldest message is evicted
 * and counted in `droppedMessages` (surfaced via `getMessages().dropped` and
 * `getDroppedMessageCount()`) (b6-01).
 */
export const MOJO_MAX_MESSAGES = readEnvInteger('JSHOOK_MOJO_MAX_MESSAGES', 10_000, { min: 1 });

/** Hard cap on tracked Mojo interface entries to prevent unbounded Map growth. */
export const MOJO_MAX_INTERFACES = readEnvInteger('JSHOOK_MOJO_MAX_INTERFACES', 1_024, { min: 8 });

/** Maximum buffered characters for an unterminated Frida stdout line chunk. */
const MOJO_MAX_STDOUT_LINE_CHARS = 1024 * 1024;

interface OptionalStreamLike {
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  setEncoding?: (encoding: BufferEncoding) => unknown;
  end?: (data?: string) => unknown;
}

/**
 * Best-effort message direction inferred from the header flags byte
 * (offset 1 of a Mojo message header). The wire layout is build-specific;
 * this helper only fires when the payload looks like a header and otherwise
 * stays undefined — no hollow classification (lesson #51).
 */
export type MojoMessageDirection = 'request' | 'response' | 'sync';

export interface MojoMessage {
  timestamp: number;
  sourcePid: number;
  targetPid: number;
  interfaceName: string;
  messageType: string;
  payload: string;
  size: number;
  /**
   * Optional direction (request/response/sync). When omitted at record time
   * the monitor best-effort derives it from `payload` header flags.
   */
  direction?: MojoMessageDirection;
}

export interface MojoMessageFilter {
  interfaceName?: string;
  messageType?: string | number;
  pid?: number;
  sinceTimestamp?: number;
  hexSearch?: string;
  direction?: MojoMessageDirection;
}

export interface MojoMessageDirectionBreakdown {
  request: number;
  response: number;
  sync: number;
  unknown: number;
}

export interface MojoInterfaceSummary {
  interface: string;
  count: number;
  bytes: number;
  distinctMethods: number;
  directionBreakdown: MojoMessageDirectionBreakdown;
}

export interface MojoMethodSummary {
  interface: string;
  method: string;
  count: number;
  bytes: number;
}

export interface MojoMessageSummary {
  total: number;
  totalBytes: number;
  byDirection: MojoMessageDirectionBreakdown;
  byInterface: MojoInterfaceSummary[];
  byMethod: MojoMethodSummary[];
  topInterfaces: MojoInterfaceSummary[];
  topMethods: MojoMethodSummary[];
  timeWindow: { earliest: number | null; latest: number | null; durationMs: number };
  filtered: boolean;
  simulation: boolean;
}

export function deriveDirectionFromPayload(
  payload: string | undefined | null,
): MojoMessageDirection | undefined {
  if (typeof payload !== 'string') return undefined;
  const hex = payload.replace(/\s+/g, '').toLowerCase();
  // Need at least the version(1) + flags(1) bytes; verify a clean hex alphabet.
  if (hex.length < 4 || !/^[0-9a-f]+$/.test(hex)) return undefined;
  const flagsByte = Number.parseInt(hex.slice(2, 4), 16);
  if (!Number.isFinite(flagsByte)) return undefined;
  const isResponse = (flagsByte & 0x02) !== 0;
  const isSync = (flagsByte & 0x04) !== 0;
  if (isResponse) return 'response';
  if (isSync) return 'sync';
  return 'request';
}

/** Sort descending by `.count` (module scope — does not capture outer state). */
function byCountDesc<T extends { count: number }>(left: T, right: T): number {
  return right.count - left.count;
}

interface MojoInterfaceState {
  name: string;
  version: number;
  pendingMessages: number;
}

export type MojoInterfaceCatalogSource = 'seeded-defaults' | 'observed' | 'mixed';

export interface MojoMonitorAvailability {
  available: boolean;
  reason?: string;
  fridaAvailable: boolean;
  fridaCliAvailable: boolean;
}

function getDefaultInterfaces(): MojoInterfaceState[] {
  return [
    { name: 'blink.mojom.WidgetHost', version: 1, pendingMessages: 0 },
    { name: 'content.mojom.FrameHost', version: 2, pendingMessages: 0 },
    { name: 'network.mojom.URLLoaderFactory', version: 3, pendingMessages: 0 },
  ];
}

function detectFridaNpmPackage(): boolean {
  try {
    require.resolve('frida');
    return true;
  } catch {
    return false;
  }
}

async function probeFridaCli(): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const child = spawn('frida', ['--version'], {
      timeout: MOJO_FRIDA_PROBE_TIMEOUT_MS,
      windowsHide: true,
    });

    let stdout = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    const probeStderr = child.stderr as OptionalStreamLike | null | undefined;
    probeStderr?.on?.('data', () => {
      // Drain stderr to avoid pipe backpressure deadlock during probe.
    });

    child.on('close', (code) => {
      if (code === 0 && stdout.trim().length > 0) {
        resolve('frida');
        return;
      }

      resolve(null);
    });

    child.on('error', () => {
      resolve(null);
    });
  });
}

async function detectAvailability(): Promise<MojoMonitorAvailability> {
  const enabled = readEnvBoolean('JSHOOK_ENABLE_MOJO_IPC', true);
  const fridaNpm = detectFridaNpmPackage();
  const fridaCli = await probeFridaCli();
  const fridaAvailable = fridaNpm || fridaCli !== null;

  if (!enabled) {
    return {
      available: false,
      fridaAvailable,
      fridaCliAvailable: fridaCli !== null,
      reason: 'Mojo IPC disabled by JSHOOK_ENABLE_MOJO_IPC=0.',
    };
  }

  return {
    available: fridaAvailable,
    fridaAvailable,
    fridaCliAvailable: fridaCli !== null,
    reason: fridaAvailable
      ? undefined
      : 'Mojo IPC backend is not connected. Install Frida for real IPC monitoring: https://frida.re/docs/installation/',
  };
}

function matchesFilter(message: MojoMessage, filter: MojoMessageFilter): boolean {
  if (filter.interfaceName && message.interfaceName !== filter.interfaceName) {
    return false;
  }

  if (filter.messageType !== undefined && message.messageType !== String(filter.messageType)) {
    return false;
  }

  if (
    typeof filter.pid === 'number' &&
    message.sourcePid !== filter.pid &&
    message.targetPid !== filter.pid
  ) {
    return false;
  }

  if (typeof filter.sinceTimestamp === 'number' && message.timestamp < filter.sinceTimestamp) {
    return false;
  }

  if (filter.hexSearch) {
    const needle = filter.hexSearch.replace(/\s+/g, '').toLowerCase();
    if (needle.length > 0 && !message.payload.toLowerCase().includes(needle)) {
      return false;
    }
  }

  if (filter.direction) {
    // A direction filter matches when the recorded direction equals the
    // requested one; messages whose direction could not be derived are
    // excluded (honest: never silently match an unknown).
    if (message.direction !== filter.direction) return false;
  }

  return true;
}

/** Messages posted from the Frida script back to the Node host. */
export interface FridaHostMessage {
  type: 'mojo-message' | 'mojo-hook-attached' | 'mojo-hook-warning' | 'mojo-hook-error';
  hex?: string;
  iface?: string | null;
  method?: string | null;
  size?: number;
  module?: string;
  symbol?: string;
  reason?: string;
  tried?: string[];
  error?: string;
}

/**
 * Parse one stdout line emitted by the Frida CLI. The CLI wraps script
 * `send()` calls as `{"type":"send","payload":{...}}` JSON; a bare payload
 * object is also accepted. Returns null for non-JSON diagnostic output so the
 * caller can ignore Frida's progress/log chatter.
 */
export function parseFridaMessage(line: string): FridaHostMessage | null {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }

  if (obj && typeof obj === 'object') {
    const record = obj as { type?: unknown; payload?: unknown };
    if (record.type === 'send' && record.payload && typeof record.payload === 'object') {
      return record.payload as FridaHostMessage;
    }
    if (typeof record.type === 'string' && record.type.startsWith('mojo-')) {
      return record as FridaHostMessage;
    }
  }
  return null;
}

function buildFridaScript(): string {
  // Real Mojo capture script for Frida (v8 runtime).
  //
  // HONEST LIMITATIONS (see research/mojo-ipc.md #4):
  // - Mojo write-path symbols (MojoWriteMessage / MojoWriteMessageNew) are
  //   build/version-specific exports. The script probes every loaded
  //   module for the common C-API names; if none resolve it reports the
  //   failure back so the host stays in simulation mode instead of faking
  //   capture (lesson #51: no hollow capture).
  // - The message handle's internal layout is NOT decoded in-page. A bounded
  //   region of the message pointer is hex-dumped and posted to the host; use
  //   mojo_decode_message there to interpret it. Per-version struct offsets
  //   remain the caller's responsibility.
  return `'use strict';
var CANDIDATE_SYMBOLS = ['MojoWriteMessage', 'MojoWriteMessageNew'];
function findMojoWrite() {
  var modules = Process.enumerateModules();
  for (var i = 0; i < modules.length; i++) {
    for (var s = 0; s < CANDIDATE_SYMBOLS.length; s++) {
      var addr = Module.findExportByName(modules[i].name, CANDIDATE_SYMBOLS[s]);
      if (addr) return { module: modules[i].name, symbol: CANDIDATE_SYMBOLS[s], address: addr };
    }
  }
  return null;
}
function toHex(arrayBuffer) {
  var view = new Uint8Array(arrayBuffer);
  var out = '';
  for (var i = 0; i < view.length; i++) {
    out += ('00' + view[i].toString(16)).slice(-2);
  }
  return out;
}
var target = findMojoWrite();
if (!target) {
  send({ type: 'mojo-hook-warning', reason: 'No Mojo write-path export found in any module', tried: CANDIDATE_SYMBOLS });
} else {
  send({ type: 'mojo-hook-attached', module: target.module, symbol: target.symbol });
  Interceptor.attach(target.address, {
    onEnter: function (args) {
      try {
        var dumpPtr = args[1];
        var size = 256;
        var hex = toHex(dumpPtr.readByteArray(size));
        send({ type: 'mojo-message', hex: hex, size: size, iface: null, method: null });
      } catch (e) {
        send({ type: 'mojo-hook-error', error: String(e) });
      }
    }
  });
}
`;
}

export interface MojoMonitorOptions {
  /** Maximum tracked Mojo interface entries before oldest idle entries are evicted. */
  maxInterfaces?: number;
}

export class MojoMonitor {
  private active = false;
  private simulationMode = false;
  private fridaProbeSucceeded = false;
  private deviceId?: string;
  private fridaChild?: ChildProcess;
  private readonly messages: MojoMessage[] = [];
  private droppedMessages = 0;
  private readonly interfaces = new Map<string, MojoInterfaceState>();
  private readonly observedInterfaceNames = new Set<string>();
  private readonly maxInterfaces: number;
  private availability: MojoMonitorAvailability = {
    available: false,
    fridaAvailable: false,
    fridaCliAvailable: false,
    reason: 'Not yet initialized. Call start() to probe availability.',
  };

  /**
   * Create a Mojo IPC monitor instance with bounded message and interface catalogs.
   *
   * @param options - Optional capacity configuration.
   */
  constructor(options?: MojoMonitorOptions) {
    const limit = options?.maxInterfaces ?? MOJO_MAX_INTERFACES;
    this.maxInterfaces = Number.isFinite(limit)
      ? Math.max(4, Math.trunc(limit))
      : MOJO_MAX_INTERFACES;
    this.resetInterfaces();
  }

  isAvailable(): boolean {
    return this.availability.available;
  }

  getUnavailableReason(): string | undefined {
    return this.availability.reason;
  }

  getAvailabilitySnapshot(): MojoMonitorAvailability {
    return { ...this.availability };
  }

  async probeAvailability(): Promise<MojoMonitorAvailability> {
    this.availability = await detectAvailability();
    return this.getAvailabilitySnapshot();
  }

  isSimulationMode(): boolean {
    return this.simulationMode;
  }

  didFridaProbeSucceed(): boolean {
    return this.fridaProbeSucceeded;
  }

  /**
   * True only when the Frida path actually delivered at least one real Mojo
   * message this session (script attached + message received). Stays false in
   * simulation / probe-only / unstarted states — honest, no hollow live.
   */
  isLiveCapture(): boolean {
    return this.fridaProbeSucceeded && !this.simulationMode;
  }

  setSimulationMode(enabled: boolean): void {
    this.simulationMode = enabled;
  }

  isActive(): boolean {
    return this.active;
  }

  getDeviceId(): string | undefined {
    return this.deviceId;
  }

  /**
   * Start Mojo IPC monitoring on the target device/process, stopping any
   * previously active Frida capture subprocess before spawning a new one.
   *
   * @param deviceId - Optional target process or device identifier.
   */
  async start(deviceId?: string): Promise<void> {
    if (this.active || this.fridaChild) {
      await this.stop();
    }
    this.deviceId = deviceId;
    this.availability = await detectAvailability();
    this.resetInterfaces();
    this.simulationMode = false;
    this.fridaProbeSucceeded = false;

    if (!this.availability.available) {
      this.active = false;
      return;
    }

    this.active = true;

    if (this.availability.fridaCliAvailable) {
      await this.captureWithFrida(deviceId);
    } else {
      this.simulationMode = true;
    }
  }

  /**
   * Stop Mojo IPC monitoring, terminate and unregister any active Frida child
   * process, and reset buffered state.
   */
  async stop(): Promise<void> {
    this.active = false;
    this.deviceId = undefined;
    this.fridaProbeSucceeded = false;
    this.stopFridaProcess();
    this.resetInterfaces();
  }

  /**
   * Terminate and unregister the active Frida child process if one is running.
   */
  private stopFridaProcess(): void {
    const child = this.fridaChild;
    if (!child) {
      return;
    }
    this.fridaChild = undefined;
    ProcessRegistry.unregister(child);
    try {
      child.kill();
    } catch {
      // Child may have already exited.
    }
  }

  async captureMessages(filter: MojoMessageFilter = {}): Promise<MojoMessage[]> {
    if (!this.active) {
      return [];
    }

    const captured: MojoMessage[] = [];
    const remaining: MojoMessage[] = [];

    for (const message of this.messages) {
      if (matchesFilter(message, filter)) {
        captured.push({ ...message });
      } else {
        remaining.push(message);
      }
    }

    this.messages.length = 0;
    this.messages.push(...remaining);
    this.recomputePendingCounts();
    return captured;
  }

  async listInterfaces(): Promise<
    Array<{ name: string; version: number; pendingMessages: number }>
  > {
    // An interface can leave and re-enter the catalog while its messages
    // are still buffered. Count retained messages for visible entries only.
    const pending = new Map<string, number>();
    for (const { interfaceName } of this.messages) {
      if (this.interfaces.has(interfaceName)) {
        pending.set(interfaceName, (pending.get(interfaceName) ?? 0) + 1);
      }
    }
    return [...this.interfaces.values()]
      .map((item) => ({
        name: item.name,
        version: item.version,
        pendingMessages: pending.get(item.name) ?? 0,
      }))
      .toSorted((left, right) => left.name.localeCompare(right.name));
  }

  hasObservedInterfaces(): boolean {
    return this.observedInterfaceNames.size > 0;
  }

  getObservedInterfaceCount(): number {
    return this.observedInterfaceNames.size;
  }

  /** Number of messages evicted by the bounded buffer (see MOJO_MAX_MESSAGES). */
  getDroppedMessageCount(): number {
    return this.droppedMessages;
  }

  getInterfaceCatalogSource(): MojoInterfaceCatalogSource {
    if (this.observedInterfaceNames.size === 0) {
      return 'seeded-defaults';
    }

    if (this.observedInterfaceNames.size >= this.interfaces.size) {
      return 'observed';
    }

    return 'mixed';
  }

  async getMessages(options?: {
    limit?: number;
    interfaceName?: string;
    messageType?: string | number;
    sinceTimestamp?: number;
    hexSearch?: string;
    direction?: MojoMessageDirection;
  }): Promise<{
    messages: MojoMessage[];
    totalAvailable: number;
    filtered: boolean;
    simulation: boolean;
    dropped: number;
  }> {
    if (!this.active) {
      return {
        messages: [],
        totalAvailable: 0,
        filtered: false,
        simulation: this.simulationMode,
        dropped: this.droppedMessages,
      };
    }

    const filter = this.buildFilter(options);
    const allMessages = await this.captureMessages(filter);
    const limit = options?.limit ?? 100;

    return {
      messages: allMessages.slice(0, limit),
      totalAvailable: allMessages.length,
      filtered: this.filterIsApplied(options),
      simulation: this.simulationMode,
      dropped: this.droppedMessages,
    };
  }

  /**
   * Aggregate the current buffer (non-destructive) into interface/method/
   * direction breakdowns plus top-N and time window. Unlike getMessages this
   * does not drain the buffer — call it freely to inspect a live trace.
   */
  async summarizeMessages(options?: {
    interfaceName?: string;
    messageType?: string | number;
    sinceTimestamp?: number;
    hexSearch?: string;
    direction?: MojoMessageDirection;
    topN?: number;
  }): Promise<MojoMessageSummary> {
    const empty: MojoMessageSummary = {
      total: 0,
      totalBytes: 0,
      byDirection: { request: 0, response: 0, sync: 0, unknown: 0 },
      byInterface: [],
      byMethod: [],
      topInterfaces: [],
      topMethods: [],
      timeWindow: { earliest: null, latest: null, durationMs: 0 },
      filtered: this.filterIsApplied(options),
      simulation: this.simulationMode,
    };

    if (!this.active) {
      return empty;
    }

    const filter = this.buildFilter(options);
    // Snapshot only — never mutate the live buffer from a summary.
    const matched = this.messages.filter((message) => matchesFilter(message, filter));

    return this.aggregateMessages(matched, options?.topN, empty);
  }

  private buildFilter(options?: {
    interfaceName?: string;
    messageType?: string | number;
    sinceTimestamp?: number;
    hexSearch?: string;
    direction?: MojoMessageDirection;
  }): MojoMessageFilter {
    const filter: MojoMessageFilter = {};
    if (options?.interfaceName) {
      filter.interfaceName = options.interfaceName;
    }
    if (options?.messageType !== undefined) {
      filter.messageType = options.messageType;
    }
    if (options?.sinceTimestamp !== undefined) {
      filter.sinceTimestamp = options.sinceTimestamp;
    }
    if (options?.hexSearch) {
      filter.hexSearch = options.hexSearch;
    }
    if (options?.direction) {
      filter.direction = options.direction;
    }
    return filter;
  }

  private filterIsApplied(options?: {
    interfaceName?: string;
    messageType?: string | number;
    sinceTimestamp?: number;
    hexSearch?: string;
    direction?: MojoMessageDirection;
  }): boolean {
    return !!(
      options?.interfaceName ||
      options?.messageType !== undefined ||
      options?.sinceTimestamp !== undefined ||
      options?.hexSearch ||
      options?.direction
    );
  }

  private aggregateMessages(
    matched: MojoMessage[],
    topN: number | undefined,
    empty: MojoMessageSummary,
  ): MojoMessageSummary {
    if (matched.length === 0) return empty;

    const limit = typeof topN === 'number' && topN > 0 ? Math.trunc(topN) : 5;

    interface InterfaceAcc {
      count: number;
      bytes: number;
      directionBreakdown: MojoMessageDirectionBreakdown;
      methods: Set<string>;
    }
    interface MethodAcc {
      count: number;
      bytes: number;
    }

    const interfaceMap = new Map<string, InterfaceAcc>();
    const methodMap = new Map<string, MethodAcc>();
    const directionBreakdown: MojoMessageDirectionBreakdown = {
      request: 0,
      response: 0,
      sync: 0,
      unknown: 0,
    };
    let totalBytes = 0;
    let earliest: number | null = null;
    let latest: number | null = null;

    for (const message of matched) {
      const bytes = typeof message.size === 'number' && message.size >= 0 ? message.size : 0;
      totalBytes += bytes;

      if (earliest === null || message.timestamp < earliest) earliest = message.timestamp;
      if (latest === null || message.timestamp > latest) latest = message.timestamp;

      const dir: MojoMessageDirection | 'unknown' = message.direction ?? 'unknown';
      directionBreakdown[dir] += 1;

      const interfaceAcc = interfaceMap.get(message.interfaceName) ?? {
        count: 0,
        bytes: 0,
        directionBreakdown: { request: 0, response: 0, sync: 0, unknown: 0 },
        methods: new Set<string>(),
      };
      interfaceAcc.count += 1;
      interfaceAcc.bytes += bytes;
      interfaceAcc.directionBreakdown[dir] += 1;
      interfaceAcc.methods.add(message.messageType);
      interfaceMap.set(message.interfaceName, interfaceAcc);

      const methodKey = `${message.interfaceName}\u{0}:${message.messageType}`;
      const methodAcc = methodMap.get(methodKey) ?? { count: 0, bytes: 0 };
      methodAcc.count += 1;
      methodAcc.bytes += bytes;
      methodMap.set(methodKey, methodAcc);
    }

    const byInterface: MojoInterfaceSummary[] = [...interfaceMap.entries()]
      .map(([interfaceName, acc]) => ({
        interface: interfaceName,
        count: acc.count,
        bytes: acc.bytes,
        distinctMethods: acc.methods.size,
        directionBreakdown: acc.directionBreakdown,
      }))
      .toSorted(byCountDesc);

    const byMethod: MojoMethodSummary[] = [...methodMap.entries()]
      .map(([key, acc]) => {
        const separator = key.indexOf('\u{0}:');
        const interfaceName = separator >= 0 ? key.slice(0, separator) : key;
        const method = separator >= 0 ? key.slice(separator + 2) : '';
        return { interface: interfaceName, method, count: acc.count, bytes: acc.bytes };
      })
      .toSorted(byCountDesc);

    const durationMs = earliest !== null && latest !== null ? Math.max(0, latest - earliest) : 0;

    return {
      total: matched.length,
      totalBytes,
      byDirection: directionBreakdown,
      byInterface,
      byMethod,
      topInterfaces: byInterface.slice(0, limit),
      topMethods: byMethod.slice(0, limit),
      timeWindow: { earliest, latest, durationMs },
      filtered: empty.filtered,
      simulation: this.simulationMode,
    };
  }

  /**
   * Record a captured Mojo message into the bounded ring buffer and update
   * interface statistics within `maxInterfaces` capacity bounds.
   *
   * @param message - Mojo message record to store.
   * @param version - Mojo interface version (defaults to 1).
   */
  recordMessage(message: MojoMessage, version = 1): void {
    if (!this.active) {
      return;
    }

    const normalized: MojoMessage =
      message.direction === undefined
        ? { ...message, direction: deriveDirectionFromPayload(message.payload) }
        : { ...message };
    if (this.messages.length >= MOJO_MAX_MESSAGES) {
      this.messages.shift();
      this.droppedMessages += 1;
    }
    this.messages.push(normalized);
    this.upsertInterfaceCount(normalized.interfaceName, version);
  }

  /**
   * Insert or increment an interface entry while enforcing `maxInterfaces`
   * capacity bounds by evicting the oldest idle (or oldest overall) entry.
   *
   * @param interfaceName - Observed Mojo interface name.
   * @param version - Mojo interface version.
   */
  private upsertInterfaceCount(interfaceName: string, version: number): void {
    this.observedInterfaceNames.add(interfaceName);
    const existing = this.interfaces.get(interfaceName);
    if (existing) {
      existing.pendingMessages += 1;
      return;
    }

    while (this.interfaces.size >= this.maxInterfaces) {
      let candidateKey: string | undefined;
      for (const [key, item] of this.interfaces.entries()) {
        if (item.pendingMessages === 0) {
          candidateKey = key;
          break;
        }
      }
      if (candidateKey === undefined) {
        candidateKey = this.interfaces.keys().next().value;
      }
      if (candidateKey === undefined) {
        break;
      }
      this.interfaces.delete(candidateKey);
      this.observedInterfaceNames.delete(candidateKey);
    }

    this.interfaces.set(interfaceName, {
      name: interfaceName,
      version,
      pendingMessages: 1,
    });
  }

  /**
   * Parse and dispatch a single newline-delimited Frida stdout line.
   *
   * @param rawLine - Raw stdout line without trailing newline.
   */
  private processFridaStdoutLine(rawLine: string): void {
    const line = rawLine.trim();
    if (line.length === 0) {
      return;
    }
    const parsed = parseFridaMessage(line);
    if (parsed) {
      this.handleFridaMessage(parsed);
    }
  }

  /**
   * Spawn the Frida CLI capture script, register the subprocess in
   * `ProcessRegistry`, drain `stderr` to prevent pipe deadlocks, and assemble
   * line-buffered JSON messages across fragmented `stdout` chunks.
   *
   * @param deviceId - Optional target process name (defaults to `'chromium'`).
   */
  async captureWithFrida(deviceId?: string): Promise<void> {
    this.stopFridaProcess();
    const targetProcess = deviceId ?? 'chromium';
    const script = buildFridaScript();
    // Stay in simulation until a real Mojo message arrives from the script.
    this.simulationMode = true;
    this.fridaProbeSucceeded = false;

    await new Promise<void>((resolve) => {
      const child = spawn('frida', ['-q', '-n', targetProcess, '-l', '-', '--runtime=v8'], {
        windowsHide: true,
      });
      this.fridaChild = child;
      const trackableChild = child as Partial<Pick<ChildProcess, 'once'>>;
      if (typeof trackableChild.once === 'function') {
        ProcessRegistry.register(child);
      }

      let resolved = false;
      const finish = (): void => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };
      // Don't block start() forever on the first message — give Frida time to
      // attach, then resolve so the monitor stays usable while capture continues.
      const probeTimeout = setTimeout(finish, MOJO_MONITOR_TIMEOUT_MS);
      if (typeof (probeTimeout as { unref?: () => void }).unref === 'function') {
        probeTimeout.unref();
      }

      let stdoutRemainder = '';
      const childStdout = child.stdout as OptionalStreamLike | null | undefined;
      childStdout?.setEncoding?.('utf8');
      childStdout?.on?.('data', (chunk: unknown) => {
        if (this.fridaChild !== child) return;
        const text =
          typeof chunk === 'string'
            ? chunk
            : Buffer.isBuffer(chunk)
              ? chunk.toString('utf8')
              : String(chunk);
        const combined = stdoutRemainder + text;
        let startIndex = 0;
        let newlineIndex = combined.indexOf('\n', startIndex);
        while (newlineIndex !== -1) {
          this.processFridaStdoutLine(combined.slice(startIndex, newlineIndex));
          startIndex = newlineIndex + 1;
          newlineIndex = combined.indexOf('\n', startIndex);
        }
        stdoutRemainder = combined.slice(startIndex);
        if (stdoutRemainder.length > MOJO_MAX_STDOUT_LINE_CHARS) {
          stdoutRemainder = '';
        }
      });

      const childStderr = child.stderr as OptionalStreamLike | null | undefined;
      childStderr?.on?.('data', () => {
        // Drain stderr continuously so Frida diagnostic output never blocks on a full pipe.
      });

      const childStdin = child.stdin as OptionalStreamLike | null | undefined;
      childStdin?.on?.('error', () => {
        // Guard against EPIPE if Frida exits before consuming the full hook script.
      });

      const handleChildTerminate = (): void => {
        ProcessRegistry.unregister(child);
        if (this.fridaChild === child) {
          this.fridaChild = undefined;
        }
        clearTimeout(probeTimeout);
        finish();
      };

      child.on('error', () => {
        handleChildTerminate();
      });
      child.on('close', () => {
        if (this.fridaChild === child && stdoutRemainder.length > 0) {
          this.processFridaStdoutLine(stdoutRemainder);
          stdoutRemainder = '';
        }
        handleChildTerminate();
      });

      childStdin?.end?.(script);
    });
  }

  /**
   * Apply one parsed Frida host message. A real mojo-message flips the monitor
   * out of simulation mode; hook-attached confirms the probe; warnings/errors
   * keep it honestly simulated (lesson #51: no hollow live capture).
   */
  private handleFridaMessage(message: FridaHostMessage): void {
    if (message.type === 'mojo-message') {
      this.simulationMode = false;
      this.fridaProbeSucceeded = true;
      // Direction is best-effort derived from the captured payload header;
      // the wire layout is build-version-specific so this stays fail-soft.
      const direction = deriveDirectionFromPayload(message.hex);
      this.recordMessage({
        timestamp: Date.now(),
        sourcePid: 0,
        targetPid: 0,
        interfaceName: message.iface ?? 'unknown',
        messageType: String(message.method ?? ''),
        payload: message.hex ?? '',
        size: message.size ?? 0,
        direction,
      });
    } else if (message.type === 'mojo-hook-attached') {
      this.fridaProbeSucceeded = true;
    }
  }

  private recomputePendingCounts(): void {
    this.resetPendingCounts();

    for (const message of this.messages) {
      this.upsertInterfaceCount(message.interfaceName, 1);
    }
  }

  private resetPendingCounts(): void {
    for (const item of this.interfaces.values()) {
      item.pendingMessages = 0;
    }
  }

  private resetInterfaces(): void {
    this.messages.length = 0;
    this.droppedMessages = 0;
    this.interfaces.clear();
    this.observedInterfaceNames.clear();
    for (const item of getDefaultInterfaces()) {
      this.interfaces.set(item.name, { ...item });
    }
  }
}
