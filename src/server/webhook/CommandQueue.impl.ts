import { EventEmitter } from 'node:events';
import {
  WEBHOOK_PROCESS_TIMEOUT_MS,
  WEBHOOK_QUEUE_MAX_RETRIES,
  WEBHOOK_QUEUE_MAX_SIZE,
  WEBHOOK_QUEUE_RETRY_DELAY_MS,
} from '@src/constants';

export type WebhookCommandStoredStatus = 'pending' | 'processing' | 'processed' | 'failed';
export type WebhookCommandStatus = 'pending' | 'processing' | 'completed' | 'failed';

/** ID prefix for queued commands (also parsed back in importState). */
const COMMAND_ID_PREFIX = 'cmd-';

/** Precompiled pattern for extracting numeric suffix from command IDs. */
const COMMAND_ID_NUMERIC_PATTERN = /^cmd-(\d+)$/;

/** Default maximum UTF-8 JSON byte size of a single command payload (512 KiB). */
export const MAX_COMMAND_PAYLOAD_BYTES = 512 * 1024;

export interface WebhookCommandInput {
  endpointId?: string;
  event?: string;
  payload: unknown;
}

export interface WebhookCommand {
  id: string;
  endpointId?: string;
  event?: string;
  payload: unknown;
  status: WebhookCommandStoredStatus;
  retries: number;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CommandQueueOptions {
  maxRetries?: number;
  retryDelay?: number;
  processTimeout?: number;
  maxQueueSize?: number;
  maxPayloadBytes?: number;
}

function cloneCommand(command: WebhookCommand): WebhookCommand {
  return {
    ...command,
  };
}

function normalizeTimestamp(): string {
  return new Date().toISOString();
}

function isTerminalCommandStatus(status: WebhookCommandStoredStatus): boolean {
  return status === 'processed' || status === 'failed';
}

/**
 * Validate that a command payload is JSON-serializable and within `maxBytes` UTF-8 bytes.
 *
 * @param payload - Arbitrary command payload to measure.
 * @param maxBytes - Maximum permitted UTF-8 JSON byte length.
 */
function assertCommandPayloadWithinLimit(payload: unknown, maxBytes: number): void {
  let serialized: unknown;
  try {
    serialized = JSON.stringify(payload);
  } catch (error) {
    throw new Error(
      `Command payload is not JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const byteLength = typeof serialized === 'string' ? Buffer.byteLength(serialized, 'utf8') : 0;
  if (byteLength > maxBytes) {
    throw new Error(`Command payload exceeds maximum size (${byteLength} > ${maxBytes} bytes)`);
  }
}

export class CommandQueueImpl extends EventEmitter {
  readonly maxQueueSize: number;
  readonly maxPayloadBytes: number;

  protected readonly commands = new Map<string, WebhookCommand>();
  protected readonly order: string[] = [];
  protected readonly maxRetries: number;
  protected readonly retryDelay: number;
  protected readonly processTimeout: number;

  protected nextId = 1;
  /**
   * In-flight (pending/processing) count maintained incrementally. Previously
   * every enqueue re-scanned the whole `commands` map to count it, which is
   * O(n) per enqueue and O(n^2) over a long-lived process.
   */
  protected inFlightCount = 0;
  /** Terminal (processed/failed) entry count, kept in step by every transition. */
  protected terminalCount = 0;

  constructor(options: CommandQueueOptions = {}) {
    super();
    this.maxQueueSize = options.maxQueueSize ?? WEBHOOK_QUEUE_MAX_SIZE;
    this.maxPayloadBytes = Math.max(
      1,
      Math.trunc(options.maxPayloadBytes ?? MAX_COMMAND_PAYLOAD_BYTES) || 1,
    );
    this.maxRetries = options.maxRetries ?? WEBHOOK_QUEUE_MAX_RETRIES;
    this.retryDelay = options.retryDelay ?? WEBHOOK_QUEUE_RETRY_DELAY_MS;
    this.processTimeout = options.processTimeout ?? WEBHOOK_PROCESS_TIMEOUT_MS;
  }

  /**
   * Enqueue a new pending webhook command after capacity and payload size validation.
   *
   * @param command - Command input carrying payload and optional routing metadata.
   * @returns Assigned unique command ID.
   */
  enqueue(command: WebhookCommandInput): string {
    // `order` retains processed/failed commands for history and export, so it
    // must not be the capacity signal: it only ever grows, which would
    // eventually reject every enqueue for the lifetime of the process.
    if (this.inFlightCount >= this.maxQueueSize) {
      throw new Error(`Command queue is full (${this.maxQueueSize})`);
    }
    assertCommandPayloadWithinLimit(command.payload, this.maxPayloadBytes);

    const id = `${COMMAND_ID_PREFIX}${this.nextId}`;
    this.nextId += 1;

    const createdAt = normalizeTimestamp();
    const entry: WebhookCommand = {
      id,
      endpointId: command.endpointId,
      event: command.event,
      payload: command.payload,
      status: 'pending',
      retries: 0,
      createdAt,
      updatedAt: createdAt,
    };

    this.commands.set(id, entry);
    this.order.push(id);
    this.inFlightCount += 1;
    this.emit('enqueued', cloneCommand(entry));
    return id;
  }

  /**
   * Terminal (processed/failed) entries were retained forever, so `commands`
   * and `order` grew without bound for a long-lived process. Evict the OLDEST
   * terminal entries once their count exceeds `maxQueueSize`; in-flight
   * commands are never evicted.
   */
  protected evictTerminalBeyondCap(): void {
    if (this.terminalCount <= this.maxQueueSize) {
      return;
    }

    let toDrop = this.terminalCount - this.maxQueueSize;
    let cursor = 0;
    while (toDrop > 0 && cursor < this.order.length) {
      const id = this.order[cursor];
      if (id === undefined) {
        break;
      }
      const command = this.commands.get(id);
      if (command && isTerminalCommandStatus(command.status)) {
        this.commands.delete(id);
        this.order.splice(cursor, 1);
        this.terminalCount -= 1;
        toDrop -= 1;
        continue;
      }
      cursor += 1;
    }
  }

  dequeue(): WebhookCommand | undefined;
  dequeue(filter: {
    status?: WebhookCommandStoredStatus | 'completed';
    endpointId?: string;
  }): WebhookCommand[];
  dequeue(filter?: {
    status?: WebhookCommandStoredStatus | 'completed';
    endpointId?: string;
  }): WebhookCommand | WebhookCommand[] | undefined {
    if (!filter) {
      const firstPending = this.getCommandsByFilter({ status: 'pending' })[0];
      return firstPending ? cloneCommand(firstPending) : undefined;
    }

    return this.getCommandsByFilter(filter).map(cloneCommand);
  }

  getStatus(id: string): WebhookCommandStatus {
    const command = this.commands.get(id);
    if (!command) {
      return 'failed';
    }
    if (command.status === 'processed') {
      return 'completed';
    }
    return command.status;
  }

  /**
   * Re-queue a failed command back into `pending` state if in-flight capacity allows.
   *
   * @param id - Command identifier to retry.
   */
  retry(id: string): void {
    const command = this.commands.get(id);
    if (!command) {
      throw new Error(`Command ${id} not found`);
    }
    if (command.status !== 'failed') {
      throw new Error(`Command ${id} is not in failed state`);
    }
    if (this.inFlightCount >= this.maxQueueSize) {
      throw new Error(`Command queue is full (${this.maxQueueSize})`);
    }

    command.status = 'pending';
    command.retries = 0;
    command.lastError = undefined;
    command.updatedAt = normalizeTimestamp();
    // failed -> pending: the entry leaves the terminal set and re-enters flight.
    this.terminalCount -= 1;
    this.inFlightCount += 1;
  }

  protected getCommand(id: string): WebhookCommand | undefined {
    return this.commands.get(id);
  }

  protected getCommandsByFilter(filter: {
    status?: WebhookCommandStoredStatus | 'completed';
    endpointId?: string;
  }): WebhookCommand[] {
    const normalizedStatus = filter.status === 'completed' ? 'processed' : filter.status;

    const results: WebhookCommand[] = [];
    for (const id of this.order) {
      const command = this.commands.get(id);
      if (!command) {
        continue;
      }
      if (normalizedStatus && command.status !== normalizedStatus) {
        continue;
      }
      if (filter.endpointId && command.endpointId !== filter.endpointId) {
        continue;
      }
      results.push(command);
    }
    return results;
  }

  protected updateStatus(
    id: string,
    status: WebhookCommandStoredStatus,
    lastError?: string,
  ): WebhookCommand {
    const command = this.commands.get(id);
    if (!command) {
      throw new Error(`Command ${id} not found`);
    }

    // Keep the incremental counters exact across every transition so enqueue
    // never has to re-scan the map to know the in-flight count.
    const wasTerminal = command.status === 'processed' || command.status === 'failed';
    const isTerminal = status === 'processed' || status === 'failed';
    if (wasTerminal !== isTerminal) {
      this.terminalCount += isTerminal ? 1 : -1;
      this.inFlightCount += isTerminal ? -1 : 1;
    }

    command.status = status;
    command.updatedAt = normalizeTimestamp();
    command.lastError = lastError;
    if (isTerminal) {
      this.evictTerminalBeyondCap();
    }
    return command;
  }
}

export class CommandQueue extends CommandQueueImpl {
  async process(
    id: string,
    handler: (command: WebhookCommand) => Promise<void> | void,
  ): Promise<void> {
    const command = this.getCommand(id);
    if (!command) {
      throw new Error(`Command ${id} not found`);
    }
    if (command.status === 'processed') {
      throw new Error(`Command ${id} already processed`);
    }
    if (command.status === 'failed') {
      throw new Error(`Command ${id} already processed with failure`);
    }
    if (command.status === 'processing') {
      throw new Error(`Command ${id} is already processing`);
    }

    this.updateStatus(id, 'processing');

    let finalStatus: WebhookCommandStoredStatus = 'processed';
    let lastError: string | undefined;

    try {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve(handler(cloneCommand(command))),
          new Promise<void>((_, reject) => {
            timeoutHandle = setTimeout(() => {
              reject(new Error('Process timeout'));
            }, this.processTimeout);
          }),
        ]);
      } finally {
        // Without this the timeout timer keeps the event loop (and the
        // process) alive for `processTimeout` after every successful command.
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      // Count EVERY failed attempt, including the terminal one: previously the
      // `failed` record kept the previous attempt's count, so the observed
      // retries did not match reality.
      command.retries += 1;
      if (command.retries >= this.maxRetries) {
        finalStatus = 'failed';
      } else {
        finalStatus = 'pending';
      }
    }

    if (finalStatus === 'processed') {
      const processed = this.updateStatus(id, 'processed');
      this.emit('processed', cloneCommand(processed));
    } else if (finalStatus === 'pending') {
      // Rate-limit: actually wait retryDelay before handing the command back
      // for another attempt — otherwise the next process() retries instantly.
      if (this.retryDelay > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, this.retryDelay);
        });
      }
      const retried = this.updateStatus(id, 'pending', lastError);
      this.emit('retried', cloneCommand(retried));
      throw lastError !== undefined ? new Error(lastError) : new Error('retry');
    } else {
      const failed = this.updateStatus(id, 'failed', lastError);
      this.emit('failed', cloneCommand(failed));
      throw lastError !== undefined ? new Error(lastError) : new Error('failed');
    }
  }

  override async retry(id: string): Promise<void> {
    super.retry(id);
  }

  exportState(): WebhookCommand[] {
    const results: WebhookCommand[] = [];
    for (const id of this.order) {
      const command = this.commands.get(id);
      if (command) {
        results.push(cloneCommand(command));
      }
    }
    return results;
  }

  /**
   * Replace queue state from a persisted command array, deduplicating repeated
   * command IDs, validating payload bounds, and evicting terminal entries above cap.
   *
   * @param commands - Serialized webhook commands to restore.
   */
  importState(commands: WebhookCommand[]): void {
    for (const command of commands) {
      assertCommandPayloadWithinLimit(command.payload, this.maxPayloadBytes);
    }

    this.commands.clear();
    this.order.length = 0;
    this.inFlightCount = 0;
    this.terminalCount = 0;

    let maxId = 0;
    for (const command of commands) {
      const entry = cloneCommand(command);
      const previous = this.commands.get(entry.id);
      if (previous !== undefined) {
        if (isTerminalCommandStatus(previous.status)) {
          this.terminalCount -= 1;
        } else {
          this.inFlightCount -= 1;
        }
        const existingIndex = this.order.indexOf(entry.id);
        if (existingIndex !== -1) {
          this.order.splice(existingIndex, 1);
        }
      }

      this.commands.set(entry.id, entry);
      this.order.push(entry.id);
      if (isTerminalCommandStatus(entry.status)) {
        this.terminalCount += 1;
      } else {
        this.inFlightCount += 1;
      }

      // Extract numeric portion from command ID (e.g. "cmd-42" -> 42)
      const match = COMMAND_ID_NUMERIC_PATTERN.exec(entry.id);
      const numericPart = match?.at(1);
      if (numericPart) {
        const num = Number.parseInt(numericPart, 10);
        if (num > maxId) {
          maxId = num;
        }
      }
    }

    this.evictTerminalBeyondCap();

    // Advance nextId past the highest existing command number
    if (maxId > 0) {
      this.nextId = maxId + 1;
    }
  }
}
