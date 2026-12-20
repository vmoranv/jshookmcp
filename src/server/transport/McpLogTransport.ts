/**
 * MCP Log Transport — sends structured log notifications to the connected Host
 * via the MCP `notifications/message` protocol.
 *
 * This is an **additive** channel. It does NOT replace the existing stderr
 * logger (`src/utils/logger.ts`). Structured events are sent only when
 * `MCP_LOG_ENABLED` is true (default: false).
 */
import type { McpServer } from '@modelcontextprotocol/server';
import { appendFileSync, mkdirSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Debounce window before buffered lines are appended to disk. */
const FLUSH_DEBOUNCE_MS = 100;
/** Hard caps so a burst can never grow the buffer without bound. */
const MAX_BUFFERED_LINES = 512;
const MAX_BUFFERED_BYTES = 1024 * 1024;
/** Maximum combined buffered + in-flight async flush bytes before backpressure sheds new file log lines. */
const MAX_INFLIGHT_FLUSH_BYTES = 4 * MAX_BUFFERED_BYTES;
/** Upper bound on how long `flushPending()` waits for the disk before giving up. */
const FLUSH_PENDING_TIMEOUT_MS = 2_000;

export type McpLogLevel = 'debug' | 'info' | 'warning' | 'error';

const LEVEL_ORDER: Record<McpLogLevel, number> = {
  debug: 0,
  info: 1,
  warning: 2,
  error: 3,
};

/** Mapping from our McpLogLevel to the MCP SDK's LoggingLevel string literal. */
const TO_SDK_LEVEL: Record<McpLogLevel, string> = {
  debug: 'debug',
  info: 'info',
  warning: 'warning',
  error: 'error',
};

export class McpLogTransport {
  private server: McpServer | null = null;
  private minLevel: McpLogLevel = 'info';
  private enabled = false;
  private filePath: string | undefined;
  // Lines are buffered in memory and appended asynchronously so `log()` never
  // blocks the event loop with a synchronous write. Ordering is preserved by a
  // single serialized flush chain; the buffer is drained synchronously on
  // `exit` (index.ts always ends shutdown with process.exit) so a clean
  // shutdown never drops a buffered line. Only SIGKILL/power loss can lose them.
  private buffer: string[] = [];
  private bufferedBytes = 0;
  private inFlightBytes = 0;
  private droppedLines = 0;
  private flushChain: Promise<void> = Promise.resolve();
  private flushTimer: NodeJS.Timeout | undefined;
  private exitDrainListener: (() => void) | undefined;

  /**
   * Bind to an MCP Server instance and enable or disable notifications.
   *
   * @param server - Target MCP server instance used for `sendLoggingMessage`.
   * @param enabled - Whether structured MCP log notifications are active.
   */
  attach(server: McpServer, enabled: boolean): void {
    this.server = server;
    this.enabled = enabled;
  }

  /**
   * Wait for buffered and in-flight lines to settle, then detach the bound
   * server, disable file logging, and unregister the process `exit` listener
   * so closed server instances can be garbage-collected.
   *
   * Waits on the serialized async flush chain instead of draining
   * synchronously, so buffered lines can never be appended ahead of an
   * in-flight `appendFile()`. Bounded by the same deadline as `flushPending()`
   * so a hung filesystem cannot stall shutdown.
   */
  async detach(): Promise<void> {
    await this.flushPending();
    if (this.exitDrainListener) {
      process.off('exit', this.exitDrainListener);
      this.exitDrainListener = undefined;
    }
    this.filePath = undefined;
    this.server = null;
    this.enabled = false;
  }

  /**
   * Number of file log lines shed under async backpressure since the
   * transport was created.
   */
  getDroppedLineCount(): number {
    return this.droppedLines;
  }

  /**
   * Update the enabled flag at runtime.
   */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  /**
   * Set the minimum log level. Messages below this level are silently dropped.
   */
  setLevel(level: McpLogLevel): void {
    this.minLevel = level;
  }

  /**
   * Enable file logging so structured log lines are appended to a timestamped
   * file in the given directory. Failures are absorbed so the main flow is never blocked.
   *
   * @param logDir - Directory where the timestamped log file should be created.
   */
  enableFileLogging(logDir: string): void {
    try {
      mkdirSync(logDir, { recursive: true });
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      this.filePath = join(logDir, `jshookmcp-${timestamp}.log`);
      if (!this.exitDrainListener) {
        this.exitDrainListener = () => {
          this.drainSync();
        };
        process.on('exit', this.exitDrainListener);
      }
    } catch {
      // File creation failure does not block the main flow
    }
  }

  /**
   * Return the current log file path, or undefined when file logging is disabled.
   */
  getFilePath(): string | undefined {
    return this.filePath;
  }

  /**
   * Send a structured log message to the connected Host, and append it to the
   * log file when file logging is enabled.
   *
   * The MCP notification is silently skipped when:
   *  - transport is disabled (`MCP_LOG_ENABLED=false`)
   *  - no server is attached
   * Messages below the configured minimum level are dropped from BOTH channels.
   */
  log(level: McpLogLevel, logger: string, data: Record<string, unknown>): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.minLevel]) return;

    // File logging is configured independently of the MCP notification channel
    // (`logging.fileDir` can be set with `logging.enabled` off), so it must not
    // be short-circuited by the enabled/server gate below.
    this.writeToFile(level, logger, data);

    if (!this.enabled || !this.server) return;

    void this.server.server
      .sendLoggingMessage({
        level: TO_SDK_LEVEL[level] as never,
        logger,
        data: JSON.stringify(data),
      })
      .catch(() => undefined);
  }

  private writeToFile(level: McpLogLevel, logger: string, data: Record<string, unknown>): void {
    if (!this.filePath) return;
    let line: string;
    try {
      line =
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level,
          logger,
          ...data,
        }) + '\n';
    } catch {
      // Serialization failure does not block the main flow
      return;
    }

    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (this.inFlightBytes + this.bufferedBytes + lineBytes > MAX_INFLIGHT_FLUSH_BYTES) {
      // Shed excess file log lines under extreme I/O backpressure so flushChain
      // cannot grow unbounded; count the shed lines for observability.
      this.droppedLines += 1;
      return;
    }

    this.buffer.push(line);
    this.bufferedBytes += lineBytes;
    if (this.buffer.length >= MAX_BUFFERED_LINES || this.bufferedBytes >= MAX_BUFFERED_BYTES) {
      this.flush();
      return;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        this.flush();
      }, FLUSH_DEBOUNCE_MS);
      // Unref so the debounce timer alone never keeps the process alive
      this.flushTimer.unref();
    }
  }

  /**
   * Await every buffered and in-flight line reaching disk, including lines
   * logged while an earlier flush was still in flight.
   *
   * `log()` is fire-and-forget by design, so callers that need durability
   * before reading the file back (tests, shutdown, or an explicit checkpoint)
   * must await this. It is a no-op when file logging is disabled or nothing is
   * pending. Bounded by `FLUSH_PENDING_TIMEOUT_MS` so an unresponsive
   * filesystem cannot hang shutdown.
   *
   * @returns Promise that resolves once all queued log writes settle or the deadline expires.
   */
  async flushPending(): Promise<void> {
    const deadline = Date.now() + FLUSH_PENDING_TIMEOUT_MS;
    for (;;) {
      this.flush();
      const chain = this.flushChain;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const { promise: timeout, resolve } = Promise.withResolvers<boolean>();
      const timer = setTimeout(() => resolve(true), remaining);
      timer.unref();
      const timedOut = await Promise.race([chain.then(() => false), timeout]);
      clearTimeout(timer);
      if (timedOut) return;
      // Lines logged while the chain was settling may have started a new flush.
      if (this.buffer.length === 0 && chain === this.flushChain) return;
    }
  }

  /**
   * Append every buffered line with the async fs API, serialized through a
   * single promise chain so lines land on disk in the order they were logged.
   */
  private flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.buffer.length === 0) return;
    const filePath = this.filePath;
    const chunk = this.buffer.join('');
    const chunkBytes = this.bufferedBytes;
    this.buffer = [];
    this.bufferedBytes = 0;
    this.inFlightBytes += chunkBytes;
    this.flushChain = this.flushChain
      .then(() => (filePath ? appendFile(filePath, chunk, 'utf8') : undefined))
      // Write failure does not block the main flow; the rejection is absorbed
      // here so it never surfaces as an unhandled rejection.
      .catch(() => undefined)
      .finally(() => {
        this.inFlightBytes = Math.max(0, this.inFlightBytes - chunkBytes);
      });
  }

  /**
   * Last-resort synchronous drain, used only from the `exit` handler where
   * async writes can no longer complete.
   */
  private drainSync(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.filePath || this.buffer.length === 0) return;
    const chunk = this.buffer.join('');
    this.buffer = [];
    this.bufferedBytes = 0;
    try {
      appendFileSync(this.filePath, chunk, 'utf8');
    } catch {
      // Write failure does not block the main flow
    }
  }

  debug(logger: string, data: Record<string, unknown>): void {
    this.log('debug', logger, data);
  }

  info(logger: string, data: Record<string, unknown>): void {
    this.log('info', logger, data);
  }

  warning(logger: string, data: Record<string, unknown>): void {
    this.log('warning', logger, data);
  }

  error(logger: string, data: Record<string, unknown>): void {
    this.log('error', logger, data);
  }
}
