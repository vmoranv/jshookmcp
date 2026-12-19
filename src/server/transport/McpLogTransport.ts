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
  private flushChain: Promise<void> = Promise.resolve();
  private flushTimer: NodeJS.Timeout | undefined;
  private exitDrainRegistered = false;

  /**
   * Bind to an MCP Server instance and enable/disable transport.
   */
  attach(server: McpServer, enabled: boolean): void {
    this.server = server;
    this.enabled = enabled;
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
   * Enable file logging — all log messages are appended to a timestamped file
   * in the given directory. Failures are swallowed so the main flow is never blocked.
   */
  enableFileLogging(logDir: string): void {
    try {
      mkdirSync(logDir, { recursive: true });
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      this.filePath = join(logDir, `jshookmcp-${timestamp}.log`);
      if (!this.exitDrainRegistered) {
        this.exitDrainRegistered = true;
        process.on('exit', () => this.drainSync());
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

    this.buffer.push(line);
    this.bufferedBytes += line.length;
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
   * Await every buffered and in-flight line reaching disk.
   *
   * `log()` is fire-and-forget by design, so callers that need durability
   * before reading the file back (tests, an explicit checkpoint) must await
   * this. It is a no-op when file logging is disabled or nothing is pending.
   */
  async flushPending(): Promise<void> {
    this.flush();
    await this.flushChain;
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
    this.buffer = [];
    this.bufferedBytes = 0;
    this.flushChain = this.flushChain
      .then(() => (filePath ? appendFile(filePath, chunk, 'utf8') : undefined))
      // Write failure does not block the main flow; the rejection is swallowed
      // here so it never surfaces as an unhandled rejection.
      .catch(() => undefined);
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
