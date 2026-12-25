import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const poolMocks = vi.hoisted(() => ({
  disposeWebcrackPool: vi.fn(async () => undefined),
  disposeJscramblerPool: vi.fn(async () => undefined),
  disposeDecodeStringArrayPool: vi.fn(async () => undefined),
  disposeHeapParsePool: vi.fn(async () => undefined),
}));

vi.mock('@modules/deobfuscator/webcrack-worker', () => ({
  disposeWebcrackPool: poolMocks.disposeWebcrackPool,
}));
vi.mock('@modules/deobfuscator/jscrambler-worker', () => ({
  disposeJscramblerPool: poolMocks.disposeJscramblerPool,
}));
vi.mock('@modules/deobfuscator/decode-string-array-worker', () => ({
  disposeDecodeStringArrayPool: poolMocks.disposeDecodeStringArrayPool,
}));
vi.mock('@server/domains/v8-inspector/handlers/heap-parse-worker', () => ({
  disposeHeapParsePool: poolMocks.disposeHeapParsePool,
}));

import { closeServer } from '@server/MCPServer.transport';
import { ProcessRegistry } from '@utils/ProcessRegistry';
import {
  RuntimeSnapshotScheduler,
  type SnapshotSource,
} from '@server/persistence/RuntimeSnapshotScheduler';

function createMinimalCtx(overrides: Record<string, unknown> = {}) {
  return {
    server: {
      connect: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    },
    detailedData: {
      shutdown: vi.fn(),
    },
    enabledDomains: new Set<string>(),
    selectedTools: [],
    activatedToolNames: new Set<string>(),
    baseTier: 'search',
    domainTtlEntries: new Map(),
    httpSockets: new Set(),
    ...overrides,
  } as any;
}

describe('OPT-03 shutdown fast-path and parallel flush', () => {
  const originalTraceDisable = process.env.MCP_TRACE_DISABLE;
  const originalTraceDir = process.env.MCP_TRACE_DIR;
  let tmpDir: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    ProcessRegistry.unregisterNamedPool('webcrack');
    ProcessRegistry.unregisterNamedPool('jscrambler');
    ProcessRegistry.unregisterNamedPool('decode-string-array');
    ProcessRegistry.unregisterNamedPool('heap-parse');
    if (originalTraceDisable === undefined) {
      delete process.env.MCP_TRACE_DISABLE;
    } else {
      process.env.MCP_TRACE_DISABLE = originalTraceDisable;
    }
    if (originalTraceDir === undefined) {
      delete process.env.MCP_TRACE_DIR;
    } else {
      process.env.MCP_TRACE_DIR = originalTraceDir;
    }
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      tmpDir = undefined;
    }
  });

  it('skips disposing worker pools that were never instantiated', async () => {
    const ctx = createMinimalCtx();

    await closeServer(ctx);
    // Yield microtasks so any accidental fire-and-forget imports would settle.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(poolMocks.disposeWebcrackPool).not.toHaveBeenCalled();
    expect(poolMocks.disposeJscramblerPool).not.toHaveBeenCalled();
    expect(poolMocks.disposeDecodeStringArrayPool).not.toHaveBeenCalled();
    expect(poolMocks.disposeHeapParsePool).not.toHaveBeenCalled();
  });

  it('disposes only named worker pools currently registered in ProcessRegistry', async () => {
    ProcessRegistry.registerNamedPool('webcrack');
    ProcessRegistry.registerNamedPool('heap-parse');

    const ctx = createMinimalCtx();
    await closeServer(ctx);
    await vi.waitFor(() => {
      expect(poolMocks.disposeWebcrackPool).toHaveBeenCalledTimes(1);
      expect(poolMocks.disposeHeapParsePool).toHaveBeenCalledTimes(1);
    });

    expect(poolMocks.disposeJscramblerPool).not.toHaveBeenCalled();
    expect(poolMocks.disposeDecodeStringArrayPool).not.toHaveBeenCalled();
  });

  it('tracks named pool refcounts accurately in ProcessRegistry', () => {
    expect(ProcessRegistry.hasNamedPool('opt03-test-pool')).toBe(false);
    ProcessRegistry.registerNamedPool('opt03-test-pool');
    ProcessRegistry.registerNamedPool('opt03-test-pool');
    expect(ProcessRegistry.hasNamedPool('opt03-test-pool')).toBe(true);
    ProcessRegistry.unregisterNamedPool('opt03-test-pool');
    expect(ProcessRegistry.hasNamedPool('opt03-test-pool')).toBe(true);
    ProcessRegistry.unregisterNamedPool('opt03-test-pool');
    expect(ProcessRegistry.hasNamedPool('opt03-test-pool')).toBe(false);
  });

  it('flushes multiple non-empty tool traces in parallel and skips empty recorders', async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'opt03-traces-'));
    process.env.MCP_TRACE_DISABLE = 'false';
    process.env.MCP_TRACE_DIR = tmpDir;

    const recorder = {
      snapshotAll: vi.fn(() => [
        { sessionId: 'sess-a', entries: [{ tool: 'search_tools' }] },
        { sessionId: 'sess-empty', entries: [] },
        { sessionId: 'sess-b', entries: [{ tool: 'route_tool' }] },
      ]),
      toJSONL: vi.fn((sessionId: string) => `{"session":"${sessionId}"}\n`),
    };

    const ctx = createMinimalCtx({ toolTraceRecorder: recorder });
    await closeServer(ctx);

    expect(ctx.toolTraceRecorder).toBeNull();
    expect(await readFile(join(tmpDir, 'sess-a.jsonl'), 'utf-8')).toBe('{"session":"sess-a"}\n');
    expect(await readFile(join(tmpDir, 'sess-b.jsonl'), 'utf-8')).toBe('{"session":"sess-b"}\n');
    expect(recorder.toJSONL).toHaveBeenCalledTimes(2);
  });

  it('flushes multiple dirty snapshot sources concurrently and isolates individual failures', async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'opt03-snapshots-'));
    const scheduler = new RuntimeSnapshotScheduler();

    let dirtyA = true;
    let dirtyB = true;
    const sourceA: SnapshotSource = {
      isPersistDirty: () => dirtyA,
      exportSnapshot: () => ({ id: 'a' }),
      restoreSnapshot: () => undefined,
      markPersisted: () => {
        dirtyA = false;
      },
    };
    const failingSource: SnapshotSource = {
      isPersistDirty: () => true,
      exportSnapshot: () => {
        throw new Error('export boom');
      },
      restoreSnapshot: () => undefined,
      markPersisted: () => undefined,
    };
    const sourceB: SnapshotSource = {
      isPersistDirty: () => dirtyB,
      exportSnapshot: () => ({ id: 'b' }),
      restoreSnapshot: () => undefined,
      markPersisted: () => {
        dirtyB = false;
      },
    };

    const fileA = join(tmpDir, 'a.json');
    const fileFail = join(tmpDir, 'fail.json');
    const fileB = join(tmpDir, 'b.json');

    scheduler.register(fileA, sourceA);
    scheduler.register(fileFail, failingSource);
    scheduler.register(fileB, sourceB);

    await scheduler.flushAll();
    scheduler.dispose();

    expect(dirtyA).toBe(false);
    expect(dirtyB).toBe(false);
    expect(JSON.parse(await readFile(fileA, 'utf-8'))).toEqual({ id: 'a' });
    expect(JSON.parse(await readFile(fileB, 'utf-8'))).toEqual({ id: 'b' });
  });
});
