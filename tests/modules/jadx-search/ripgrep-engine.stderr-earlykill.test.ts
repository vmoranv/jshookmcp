import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RipgrepEngine } from '@modules/jadx-search/ripgrep-engine';
import type { NormalizedSearchOptions } from '@modules/jadx-search/types';

const spawnMock = vi.fn();

interface MockChild extends EventEmitter {
  kill: ReturnType<typeof vi.fn>;
  stdout: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
}

function makeChild(): MockChild {
  const child = new EventEmitter() as MockChild;
  child.kill = vi.fn(() => true);
  child.stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  return child;
}

const BASE_OPTS: NormalizedSearchOptions = {
  decompileDir: 'C:/decompile',
  query: 'secret',
  globs: ['**/*.java'],
  literal: false,
  caseInsensitive: false,
  contextLines: 0,
  maxMatchesPerFile: 50,
  maxResults: 1,
};

describe('RipgrepEngine stderr cap & early-stop SIGKILL fallback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    spawnMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['E', '错'])(
    'caps accumulated stderr to 64 KiB + truncation suffix on exit error (%s)',
    async (character) => {
      const child = makeChild();
      spawnMock.mockReturnValue(child);

      const engine = new RipgrepEngine(spawnMock as unknown as typeof spawn, 'rg');
      const promise = engine.run(BASE_OPTS);
      const caught = promise.catch((err: unknown) => err);

      const chunk = character.repeat(40 * 1024);
      child.stderr.emit('data', chunk);
      child.stderr.emit('data', chunk);
      child.stderr.emit('data', chunk);
      child.emit('close', 2, null);

      const err = await caught;
      expect(err).toBeInstanceOf(Error);
      const msg = (err as Error).message;
      expect(msg).toContain('...[truncated]');
      expect(Buffer.byteLength(msg)).toBeLessThan(70 * 1024);
    },
  );

  it('arms a SIGKILL fallback timer if early-stopped rg ignores SIGTERM', async () => {
    const child = makeChild();
    spawnMock.mockReturnValue(child);

    const engine = new RipgrepEngine(spawnMock as unknown as typeof spawn, 'rg');
    const searchPromise = engine.run(BASE_OPTS);

    const matchEvent = JSON.stringify({
      type: 'match',
      data: {
        path: { text: 'C:/decompile/A.java' },
        lines: { text: 'String secret = "1";\n' },
        line_number: 10,
        submatches: [{ match: { text: 'secret' }, start: 7, end: 13 }],
      },
    });
    child.stdout.emit('data', `${matchEvent}\n`);

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');

    await vi.advanceTimersByTimeAsync(2_000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');

    child.emit('close', null, 'SIGKILL');
    const outcome = await searchPromise;
    expect(outcome.matches).toHaveLength(1);
    expect(outcome.truncated).toBe(true);
  });
});
