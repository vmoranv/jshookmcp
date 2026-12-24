import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { McpLogTransport } from '@server/transport/McpLogTransport';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Absolute file URL of the transport source, for the child-process exit test. */
function resolveTransportModule(): string {
  const here = fileURLToPath(import.meta.url);
  const src = join(
    here,
    '..',
    '..',
    '..',
    '..',
    'src',
    'server',
    'transport',
    'McpLogTransport.ts',
  );
  return pathToFileURL(src).href;
}

function createMockMcpServer() {
  const sendLoggingMessage = vi.fn().mockResolvedValue(undefined);
  return {
    server: {
      sendLoggingMessage,
    },
  };
}

describe('McpLogTransport', () => {
  let transport: McpLogTransport;

  beforeEach(() => {
    transport = new McpLogTransport();
  });

  it('silently ignores log calls before attach', () => {
    expect(() => {
      transport.info('test', { event: 'something' });
      transport.debug('test', { event: 'something' });
      transport.warning('test', { event: 'something' });
      transport.error('test', { event: 'something' });
    }).not.toThrow();
  });

  it('sends notification after attach when enabled', () => {
    const mock = createMockMcpServer();
    transport.attach(mock as never, true);

    transport.info('jshookmcp', { event: 'test_event' });

    expect(mock.server.sendLoggingMessage).toHaveBeenCalledTimes(1);
    expect(mock.server.sendLoggingMessage).toHaveBeenCalledWith({
      level: 'info',
      logger: 'jshookmcp',
      data: JSON.stringify({ event: 'test_event' }),
    });
  });

  it('does not send notification when disabled', () => {
    const mock = createMockMcpServer();
    transport.attach(mock as never, false);

    transport.info('jshookmcp', { event: 'test_event' });

    expect(mock.server.sendLoggingMessage).not.toHaveBeenCalled();
  });

  it('respects log level ordering: debug < info < warning < error', () => {
    const mock = createMockMcpServer();
    transport.attach(mock as never, true);
    transport.setLevel('warning');

    transport.debug('test', { event: 'a' });
    transport.info('test', { event: 'b' });
    transport.warning('test', { event: 'c' });
    transport.error('test', { event: 'd' });

    expect(mock.server.sendLoggingMessage).toHaveBeenCalledTimes(2);
    expect(mock.server.sendLoggingMessage).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'warning' }),
    );
    expect(mock.server.sendLoggingMessage).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error' }),
    );
  });

  it('setLevel dynamically adjusts the minimum level', () => {
    const mock = createMockMcpServer();
    transport.attach(mock as never, true);
    transport.setLevel('info');

    transport.debug('test', { event: 'a' });
    expect(mock.server.sendLoggingMessage).not.toHaveBeenCalled();

    transport.setLevel('debug');
    transport.debug('test', { event: 'b' });
    expect(mock.server.sendLoggingMessage).toHaveBeenCalledTimes(1);
  });

  it('swallows sendLoggingMessage errors', () => {
    const mock = createMockMcpServer();
    mock.server.sendLoggingMessage.mockRejectedValue(new Error('transport broken'));
    transport.attach(mock as never, true);

    expect(() => {
      transport.info('test', { event: 'a' });
    }).not.toThrow();
  });

  it('convenience methods pass correct level', () => {
    const mock = createMockMcpServer();
    transport.attach(mock as never, true);
    transport.setLevel('debug');

    transport.debug('test', { event: '1' });
    transport.info('test', { event: '2' });
    transport.warning('test', { event: '3' });
    transport.error('test', { event: '4' });

    const calls = mock.server.sendLoggingMessage.mock.calls as Array<[{ level: string }]>;
    expect(calls[0]![0].level).toBe('debug');
    expect(calls[1]![0].level).toBe('info');
    expect(calls[2]![0].level).toBe('warning');
    expect(calls[3]![0].level).toBe('error');
  });

  it('setEnabled can toggle transport at runtime', () => {
    const mock = createMockMcpServer();
    transport.attach(mock as never, true);

    transport.info('test', { event: 'a' });
    expect(mock.server.sendLoggingMessage).toHaveBeenCalledTimes(1);

    transport.setEnabled(false);
    transport.info('test', { event: 'b' });
    expect(mock.server.sendLoggingMessage).toHaveBeenCalledTimes(1);

    transport.setEnabled(true);
    transport.info('test', { event: 'c' });
    expect(mock.server.sendLoggingMessage).toHaveBeenCalledTimes(2);
  });

  it('serializes data as JSON string in the data field', () => {
    const mock = createMockMcpServer();
    transport.attach(mock as never, true);

    const complexData = {
      event: 'tool_called',
      toolName: 'hook_fetch',
      nested: { key: [1, 2, 3] },
    };
    transport.info('jshookmcp', complexData);

    expect(mock.server.sendLoggingMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        data: JSON.stringify(complexData),
      }),
    );
  });

  describe('file logging', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = join(tmpdir(), `jshookmcp-test-${Date.now()}`);
    });

    afterEach(() => {
      if (existsSync(tempDir)) {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('enableFileLogging creates a file stream and getFilePath returns path', () => {
      transport.enableFileLogging(tempDir);
      const filePath = transport.getFilePath();
      expect(filePath).toBeTruthy();
      expect(filePath).toContain('.log');
      expect(filePath).toContain('jshookmcp-');
    });

    it('getFilePath returns undefined when file logging is not enabled', () => {
      expect(transport.getFilePath()).toBeUndefined();
    });

    it('log() writes to file when file logging is enabled', async () => {
      const mock = createMockMcpServer();
      transport.attach(mock as never, true);
      transport.enableFileLogging(tempDir);

      transport.info('test', { event: 'file_write_test' });
      // Writes are buffered and appended asynchronously; await the drain rather
      // than sleeping on the debounce timer.
      await transport.flushPending();

      const filePath = transport.getFilePath();
      expect(filePath).toBeTruthy();
      const contents = readFileSync(filePath!, 'utf8');
      expect(contents).toContain('"level":"info"');
      expect(contents).toContain('"logger":"test"');
      expect(contents).toContain('"event":"file_write_test"');
    });

    it('file log entries contain timestamp', async () => {
      const mock = createMockMcpServer();
      transport.attach(mock as never, true);
      transport.enableFileLogging(tempDir);

      transport.info('test', { event: 'ts' });
      await transport.flushPending();

      const contents = readFileSync(transport.getFilePath()!, 'utf8');
      const parsed = JSON.parse(contents.trim());
      expect(parsed.timestamp).toBeTruthy();
      expect(typeof parsed.timestamp).toBe('string');
    });

    it('enableFileLogging does not throw on invalid directory', () => {
      expect(() => {
        transport.enableFileLogging('/nonexistent/path/that/cannot/be/created');
      }).not.toThrow();
    });

    it('does not write to file when log level is below minimum', () => {
      const mock = createMockMcpServer();
      transport.attach(mock as never, true);
      transport.setLevel('warning');
      transport.enableFileLogging(tempDir);

      transport.debug('test', { event: 'should_not_write' });
      transport.info('test', { event: 'should_not_write_either' });

      const filePath = transport.getFilePath();
      if (existsSync(filePath!)) {
        const contents = readFileSync(filePath!, 'utf8');
        expect(contents).toBe('');
      }
    });
  });

  describe('async buffering', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = join(tmpdir(), `jshookmcp-buffer-${Date.now()}-${Math.random().toString(36)}`);
    });

    afterEach(() => {
      if (existsSync(tempDir)) {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    function readLines(): string[] {
      const contents = readFileSync(transport.getFilePath()!, 'utf8');
      return contents.split('\n').filter((line) => line.length > 0);
    }

    it('preserves log order for a burst crossing the 512-line cap several times', async () => {
      transport.enableFileLogging(tempDir);
      const total = 1600; // 3 full 512-line flushes plus a remainder.

      for (let i = 0; i < total; i++) {
        transport.info('burst', { seq: i });
      }
      await transport.flushPending();

      const lines = readLines();
      expect(lines).toHaveLength(total);
      // Each flush takes a whole chunk off the buffer and appends it through
      // the serialized flushChain — a regression to per-line writes or an
      // unserialized chain would interleave and break this.
      const seqs = lines.map((line) => (JSON.parse(line) as { seq: number }).seq);
      expect(seqs).toEqual(Array.from({ length: total }, (_, i) => i));
    });

    it('bounds the buffer and still writes every line when the cap is exceeded without awaiting', async () => {
      transport.enableFileLogging(tempDir);
      const total = 2000;

      // Deliberately no awaits between log() calls: the only thing that can
      // keep the in-memory buffer from growing without bound is the
      // MAX_BUFFERED_LINES / MAX_BUFFERED_BYTES trigger.
      for (let i = 0; i < total; i++) {
        transport.info('burst', { seq: i });
      }
      await transport.flushPending();

      const lines = readLines();
      expect(lines).toHaveLength(total);
      expect(lines[0]).toContain('"seq":0');
      expect(lines[total - 1]).toContain(`"seq":${total - 1}`);
    });

    it('flushes synchronously on process exit so a buffered line is not lost', async () => {
      // A child process is the only way to observe the real `exit` handler:
      // the parent test process must not be torn down.
      const scriptPath = join(tempDir, 'exit-drain.mjs');
      mkdirSync(tempDir, { recursive: true });
      writeFileSync(
        scriptPath,
        [
          `import { McpLogTransport } from ${JSON.stringify(resolveTransportModule())};`,
          'const t = new McpLogTransport();',
          `t.enableFileLogging(${JSON.stringify(tempDir)});`,
          "t.info('exit-test', { event: 'before_exit' });",
          'process.exit(0);',
        ].join('\n'),
        'utf8',
      );

      execFileSync(process.execPath, [scriptPath], { stdio: 'pipe' });

      const logFiles = readdirSync(tempDir).filter((name) => name.endsWith('.log'));
      expect(logFiles).toHaveLength(1);
      const contents = readFileSync(join(tempDir, logFiles[0]!), 'utf8');
      // The line was still in the debounce buffer when process.exit ran — only
      // drainSync could have written it.
      expect(contents).toContain('"event":"before_exit"');
    });

    it('registers the exit drain handler exactly once', () => {
      const onSpy = vi.spyOn(process, 'on');
      try {
        transport.enableFileLogging(tempDir);
        transport.enableFileLogging(tempDir);
        transport.enableFileLogging(tempDir);

        const exitHandlers = onSpy.mock.calls.filter(([event]) => event === 'exit');
        // The guard must prevent stacking one listener per enableFileLogging.
        expect(exitHandlers).toHaveLength(1);
      } finally {
        onSpy.mockRestore();
      }
    });

    it('does not poison the buffer when a line cannot be JSON-serialized', async () => {
      transport.enableFileLogging(tempDir);

      // Circular reference: JSON.stringify throws, writeToFile must swallow it
      // and return before touching the buffer.
      const circular: Record<string, unknown> = { name: 'loop' };
      circular['self'] = circular;
      expect(() => transport.info('test', circular)).not.toThrow();

      transport.info('test', { event: 'after_bad_line' });
      await transport.flushPending();

      const lines = readLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('"event":"after_bad_line"');
    });

    it('detach unregisters the process exit listener and releases the attached server', async () => {
      const onSpy = vi.spyOn(process, 'on');
      const offSpy = vi.spyOn(process, 'off');
      try {
        const mock = createMockMcpServer();
        transport.attach(mock as never, true);
        transport.enableFileLogging(tempDir);
        const registered = onSpy.mock.calls.find(([event]) => event === 'exit')?.[1];
        expect(registered).toBeTypeOf('function');

        const burstLines = 600;
        for (let index = 0; index < burstLines; index++) {
          transport.info('shutdown-burst', { seq: index });
        }
        const logPath = transport.getFilePath();
        expect(logPath).toBeTruthy();
        await transport.detach();

        const exitOffCalls = offSpy.mock.calls.filter(([event]) => event === 'exit');
        expect(exitOffCalls).toHaveLength(1);
        expect(exitOffCalls[0]![1]).toBe(registered);
        expect(readFileSync(logPath!, 'utf8').split('\n').filter(Boolean)).toHaveLength(burstLines);

        // File logging is disabled on detach so later log lines cannot be
        // buffered without an exit-time drain.
        mock.server.sendLoggingMessage.mockClear();
        transport.info('after-detach', { seq: 999 });
        expect(mock.server.sendLoggingMessage).not.toHaveBeenCalled();
        expect(transport.getFilePath()).toBeUndefined();
        expect(readFileSync(logPath!, 'utf8').split('\n').filter(Boolean)).toHaveLength(burstLines);
      } finally {
        onSpy.mockRestore();
        offSpy.mockRestore();
      }
    });

    it('flushPending gives up after its deadline when the flush chain stalls', async () => {
      vi.useFakeTimers();
      try {
        transport.enableFileLogging(tempDir);
        const internals = transport as unknown as { flushChain: Promise<void> };
        internals.flushChain = new Promise<void>(() => {});
        transport.info('stalled', { seq: 1 });
        const pending = transport.flushPending();
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(pending).resolves.toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('enforces in-flight byte backpressure when flooded beyond the 4 MiB async flush budget', async () => {
      transport.enableFileLogging(tempDir);
      const payloadChunkSize = 64 * 1024;
      const payloadText = 'x'.repeat(payloadChunkSize);
      const floodedCount = 96; // ~6 MiB > 4 MiB MAX_INFLIGHT_FLUSH_BYTES
      const maxInflightBytes = 4 * 1024 * 1024;

      for (let index = 0; index < floodedCount; index++) {
        transport.info('backpressure', { seq: index, payload: payloadText });
        const internals = transport as unknown as {
          inFlightBytes: number;
          bufferedBytes: number;
        };
        expect(internals.inFlightBytes + internals.bufferedBytes).toBeLessThanOrEqual(
          maxInflightBytes,
        );
      }

      await transport.flushPending();
      const settledInternals = transport as unknown as {
        inFlightBytes: number;
        bufferedBytes: number;
      };
      expect(settledInternals.inFlightBytes).toBe(0);
      expect(settledInternals.bufferedBytes).toBe(0);

      const writtenBeforeRecovery = readLines().length;
      expect(writtenBeforeRecovery).toBeGreaterThan(0);
      expect(writtenBeforeRecovery).toBeLessThan(floodedCount);
      // Every shed line is accounted for instead of disappearing silently.
      expect(transport.getDroppedLineCount()).toBe(floodedCount - writtenBeforeRecovery);

      // Once the in-flight queue drains, new log lines are accepted again.
      transport.info('backpressure', { event: 'recovered_after_drain' });
      await transport.flushPending();
      const finalContents = readFileSync(transport.getFilePath()!, 'utf8');
      expect(finalContents).toContain('"event":"recovered_after_drain"');
      await transport.detach();
    });
  });
});
