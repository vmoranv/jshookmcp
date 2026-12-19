import { describe, it, expect, vi, beforeEach } from 'vitest';

const scriptClassMocks = vi.hoisted(() => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
}));

vi.mock('@utils/logger', () => ({
  logger: scriptClassMocks.logger,
}));

import { ScriptManager, type ScriptInfo } from '@modules/debugger/ScriptManager.impl.class';
import { buildTestUrl } from '@tests/shared/test-urls';

/**
 * Typed view over the private fields the memory-cap tests must observe.
 *
 * A cast (not `any`) keeps the assertions honest about what is read. The caps
 * are `readonly` only at compile time, so shrinking them here is the cheapest
 * deterministic way to reach the eviction paths without allocating the real
 * 32 MiB chunk budget.
 */
interface ScriptManagerInternals {
  CHUNK_SIZE: number;
  MAX_SCRIPT_CHUNK_BYTES: number;
  MAX_KEYWORD_INDEX_ENTRIES: number;
  MAX_CDP_SCRIPT_CACHE_BYTES: number;
  MAX_SCRIPT_SOURCE_BYTES: number;
  scriptChunks: Map<string, unknown[]>;
  scriptChunkBytes: number;
  keywordIndex: Map<string, unknown[]>;
  keywordIndexEntryCount: number;
  keywordIndexCapped: boolean;
  indexedScripts: WeakMap<object, Promise<void>>;
  scripts: Map<string, ScriptInfo>;
  loadedSourceBytes: Map<string, number>;
  scriptSourceBytes: number;
  scriptSourceCapped: boolean;
  initialized: boolean;
  chunkScript(scriptId: string, content: string): void;
  buildKeywordIndex(scriptId: string, url: string, content: string): Promise<void>;
  enforceScriptSourceBudget(script: ScriptInfo): void;
  loadScriptSourceInternal(script: ScriptInfo): Promise<boolean>;
}

const internals = (manager: ScriptManager): ScriptManagerInternals =>
  manager as unknown as ScriptManagerInternals;

function createSession() {
  const listeners = new Map<string, Set<(payload: any) => void>>();

  const session = {
    send: vi.fn(async (method: string, params?: any) => {
      if (method === 'Debugger.enable' || method === 'Debugger.disable') {
        return {};
      }
      if (method === 'Debugger.getScriptSource') {
        return {
          scriptSource:
            `function hello(){ const token${params?.scriptId ?? ''} = "abc"; }\n` +
            `const api = fetch('/api/${params?.scriptId ?? '1'}');\n` +
            `export default hello;`,
        };
      }
      return {};
    }),
    on: vi.fn((event: string, handler: (payload: any) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(handler);
      listeners.set(event, set);
    }),
    off: vi.fn(),
    detach: vi.fn().mockResolvedValue(undefined),
    emit(event: string, payload: any) {
      listeners.get(event)?.forEach((handler) => handler(payload));
    },
  };

  return { session, listeners };
}

function emitScriptParsed(
  session: ReturnType<typeof createSession>['session'],
  scriptId: string,
  url: string,
  length = 120,
) {
  session.emit('Debugger.scriptParsed', {
    scriptId,
    url,
    startLine: 0,
    startColumn: 0,
    endLine: 3,
    endColumn: 0,
    length,
  });
}

describe('ScriptManager core class internals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns cached script sources without reloading them', async () => {
    const cdp = createSession();
    const manager = new ScriptManager({
      getActivePage: vi.fn().mockResolvedValue({
        createCDPSession: vi.fn().mockResolvedValue(cdp.session),
      }),
    } as never);

    await manager.init();
    const script = {
      scriptId: 'script-1',
      url: buildTestUrl('site', { suffix: 'bare', path: 'app.js' }),
      startLine: 0,
      startColumn: 0,
      endLine: 1,
      endColumn: 0,
      source: 'const cached = true;',
      sourceLength: 20,
    };

    const loaded = await (manager as any).loadScriptSourceInternal(script);

    expect(loaded).toBe(true);
    expect(cdp.session.send).toHaveBeenCalledTimes(1);
  });

  it('captures scriptParsed events emitted during Debugger.enable', async () => {
    const cdp = createSession();
    cdp.session.send.mockImplementation(async (method: string) => {
      if (method === 'Debugger.enable') {
        cdp.session.emit('Debugger.scriptParsed', {
          scriptId: 'script-enable',
          url: buildTestUrl('site', { suffix: 'bare', path: 'enable.js' }),
          startLine: 0,
          startColumn: 0,
          endLine: 1,
          endColumn: 0,
          length: 42,
        });
        return {};
      }
      if (method === 'Debugger.disable') {
        return {};
      }
      if (method === 'Debugger.getScriptSource') {
        return { scriptSource: 'const enabled = true;' };
      }
      return {};
    });
    const manager = new ScriptManager({
      getActivePage: vi.fn().mockResolvedValue({
        createCDPSession: vi.fn().mockResolvedValue(cdp.session),
      }),
    } as never);

    await manager.init();
    const scripts = await manager.getAllScripts();

    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toMatchObject({
      scriptId: 'script-enable',
      url: buildTestUrl('site', { suffix: 'bare', path: 'enable.js' }),
    });
  });

  it('supports wildcard URL lookup and validates missing identifiers', async () => {
    const cdp = createSession();
    const manager = new ScriptManager({
      getActivePage: vi.fn().mockResolvedValue({
        createCDPSession: vi.fn().mockResolvedValue(cdp.session),
      }),
    } as never);

    await manager.init();
    emitScriptParsed(
      cdp.session,
      'script-1',
      buildTestUrl('site', { suffix: 'bare', path: 'app.js' }),
    );

    await expect(manager.getScriptSource()).rejects.toThrow(
      'Either scriptId or url parameter must be provided',
    );

    const script = await manager.getScriptSource(undefined, '*app*');
    expect(script?.scriptId).toBe('script-1');
    expect(script?.source).toContain('function hello');
  });

  it('loads sources in batches of eight when includeSource=true', async () => {
    const cdp = createSession();
    const resolvers: Array<() => void> = [];
    cdp.session.send.mockImplementation((method: string, params?: any) => {
      if (method === 'Debugger.enable' || method === 'Debugger.disable') {
        return Promise.resolve({});
      }
      if (method === 'Debugger.getScriptSource') {
        return new Promise((resolve) => {
          resolvers.push(() =>
            resolve({
              scriptSource: `const script${params?.scriptId} = true;`,
            }),
          );
        });
      }
      return Promise.resolve({});
    });

    const manager = new ScriptManager({
      getActivePage: vi.fn().mockResolvedValue({
        createCDPSession: vi.fn().mockResolvedValue(cdp.session),
      }),
    } as never);

    await manager.init();
    for (let index = 1; index <= 9; index++) {
      emitScriptParsed(
        cdp.session,
        `script-${index}`,
        buildTestUrl('site', { suffix: 'bare', path: `${index}.js` }),
        20,
      );
    }

    const loading = manager.getAllScripts(true, 9);
    await Promise.resolve();

    expect(
      cdp.session.send.mock.calls.filter(([method]) => method === 'Debugger.getScriptSource'),
    ).toHaveLength(8);

    resolvers.splice(0, 8).forEach((resolve) => resolve());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(
      cdp.session.send.mock.calls.filter(([method]) => method === 'Debugger.getScriptSource'),
    ).toHaveLength(9);

    resolvers.splice(0).forEach((resolve) => resolve());
    const scripts = await loading;
    expect(scripts).toHaveLength(9);
    expect(scripts.every((script) => typeof script.source === 'string')).toBe(true);
  });

  it('searches scripts with regex options and honors max match limits', async () => {
    const cdp = createSession();
    const manager = new ScriptManager({
      getActivePage: vi.fn().mockResolvedValue({
        createCDPSession: vi.fn().mockResolvedValue(cdp.session),
      }),
    } as never);

    await manager.init();
    emitScriptParsed(
      cdp.session,
      'script-1',
      buildTestUrl('site', { suffix: 'bare', path: 'app.js' }),
    );
    await manager.getScriptSource('script-1');

    const result = await manager.searchInScripts('token\\w+', {
      isRegex: true,
      contextLines: 0,
      maxMatches: 1,
    });

    expect(result.totalMatches).toBe(1);
    expect(result.matches[0]?.matchText).toMatch(/^token/);
    expect(result.matches[0]?.context).not.toContain('\n');
  });

  it('clears in-memory script caches and resets close state even when CDP cleanup fails', async () => {
    const cdp = createSession();
    cdp.session.send.mockImplementation(async (method: string) => {
      if (method === 'Debugger.enable') {
        return {};
      }
      if (method === 'Debugger.disable') {
        throw new Error('disable failed');
      }
      if (method === 'Debugger.getScriptSource') {
        return { scriptSource: 'const token = "abc";' };
      }
      return {};
    });
    const manager = new ScriptManager({
      getActivePage: vi.fn().mockResolvedValue({
        createCDPSession: vi.fn().mockResolvedValue(cdp.session),
      }),
    } as never);

    await manager.init();
    emitScriptParsed(
      cdp.session,
      'script-1',
      buildTestUrl('site', { suffix: 'bare', path: 'app.js' }),
    );
    await manager.getScriptSource('script-1');

    expect(manager.getStats().totalScripts).toBe(1);

    manager.clear();
    expect(manager.getStats()).toEqual({
      totalScripts: 0,
      totalUrls: 0,
      indexedKeywords: 0,
      totalChunks: 0,
    });

    emitScriptParsed(
      cdp.session,
      'script-2',
      buildTestUrl('site', { suffix: 'bare', path: 'app-2.js' }),
    );
    await manager.close();

    expect(scriptClassMocks.logger.warn).toHaveBeenCalledWith(
      'Failed to close CDP session:',
      expect.any(Error),
    );
    expect((manager as any).initialized).toBe(false);
    expect((manager as any).cdpSession).toBeNull();
  });

  it('indexes keywords in lowercase and chunks scripts for later retrieval', async () => {
    const manager = new ScriptManager({ getActivePage: vi.fn() } as never);
    (manager as any).CHUNK_SIZE = 5;

    await (manager as any).buildKeywordIndex(
      'script-1',
      buildTestUrl('site', { suffix: 'bare', path: 'app.js' }),
      'line1\nLine2 tokenValue\nline3\nline4\nline5',
    );
    (manager as any).chunkScript('script-1', 'abcdefghij');

    const keywordEntries = (manager as any).keywordIndex.get('tokenvalue');
    expect(keywordEntries).toHaveLength(1);
    expect(keywordEntries[0]).toMatchObject({
      scriptId: 'script-1',
      url: buildTestUrl('site', { suffix: 'bare', path: 'app.js' }),
      line: 2,
      column: 6,
    });
    expect(keywordEntries[0]?.context).toContain('line1');
    expect(keywordEntries[0]?.context).toContain('line5');

    expect(manager.getScriptChunk('script-1', 0)).toBe('abcde');
    expect(manager.getScriptChunk('script-1', 1)).toBe('fghij');
    expect(manager.getScriptChunk('script-1', 2)).toBeNull();
  });

  it('delegates regex enhanced search to the full script searcher', async () => {
    const manager = new ScriptManager({ getActivePage: vi.fn() } as never);
    const searchSpy = vi.spyOn(manager, 'searchInScripts').mockResolvedValue({
      keyword: 'tok.*',
      totalMatches: 1,
      matches: [
        {
          scriptId: 'script-1',
          url: buildTestUrl('site', { suffix: 'bare', path: 'app.js' }),
          line: 1,
          column: 0,
          matchText: 'token',
          context: 'token',
        },
      ],
    });

    const result = await manager.searchInScriptsEnhanced('tok.*', { isRegex: true });

    expect(searchSpy).toHaveBeenCalledWith('tok.*', { isRegex: true });
    expect(result.searchMethod).toBe('regex');
    expect(result.totalMatches).toBe(1);
  });
});

describe('ScriptManager scriptChunks byte cap', () => {
  const createManager = (budgetBytes: number) => {
    const manager = new ScriptManager({ getActivePage: vi.fn() } as never);
    const state = internals(manager);
    // Shrink the budget instead of allocating the real 32 MiB: the eviction
    // arithmetic under test is identical, the allocation is not.
    state.MAX_SCRIPT_CHUNK_BYTES = budgetBytes;
    state.CHUNK_SIZE = 4;
    return { manager, state };
  };

  it('subtracts the previous copy when re-chunking the same scriptId', () => {
    const { manager, state } = createManager(8);

    state.chunkScript('script-1', 'abcdefgh');
    expect(state.scriptChunkBytes).toBe(8);

    // Same id, same size: without subtracting the old copy first this would
    // report 16 and blow the budget on a no-op re-chunk.
    state.chunkScript('script-1', 'abcdefgh');
    expect(state.scriptChunkBytes).toBe(8);
    expect(manager.getScriptChunk('script-1', 0)).toBe('abcd');
    expect(manager.getScriptChunk('script-1', 1)).toBe('efgh');
  });

  it('evicts the oldest script FIFO past the budget and keeps the new one', () => {
    const { manager, state } = createManager(8);

    state.chunkScript('old', 'aaaa');
    state.chunkScript('new', 'bbbb');

    // 4 + 4 fits exactly; nothing evicted yet.
    expect([...state.scriptChunks.keys()]).toEqual(['old', 'new']);

    state.chunkScript('newer', 'cccc');

    // 'old' (the oldest) is gone; the script just chunked keeps its slice.
    expect([...state.scriptChunks.keys()]).toEqual(['new', 'newer']);
    expect(state.scriptChunkBytes).toBe(8);
    expect(manager.getScriptChunk('newer', 0)).toBe('cccc');
  });

  it('does not store a script larger than the whole budget and falls back to source slicing', () => {
    const { manager, state } = createManager(8);
    const source = 'abcdefghijklmnop';
    state.scripts.set('huge', {
      scriptId: 'huge',
      url: buildTestUrl('site', { suffix: 'bare', path: 'huge.js' }),
      startLine: 0,
      startColumn: 0,
      endLine: 0,
      endColumn: source.length,
      source,
      sourceLength: source.length,
    });

    state.chunkScript('huge', source);

    expect(state.scriptChunks.has('huge')).toBe(false);
    expect(state.scriptChunkBytes).toBe(0);
    // Lazy fallback slices script.source at chunkIndex * CHUNK_SIZE.
    expect(manager.getScriptChunk('huge', 0)).toBe('abcd');
    expect(manager.getScriptChunk('huge', 2)).toBe('ijkl');
    expect(manager.getScriptChunk('huge', 4)).toBeNull();
  });

  it('rejects negative and non-integer chunk indices', () => {
    const { manager, state } = createManager(64);
    state.chunkScript('script-1', 'abcdefgh');

    expect(manager.getScriptChunk('script-1', -1)).toBeNull();
    expect(manager.getScriptChunk('script-1', 1.5)).toBeNull();
    expect(manager.getScriptChunk('script-1', Number.NaN)).toBeNull();
  });

  it('resets the chunk byte counter on clear()', () => {
    const { manager, state } = createManager(64);
    state.chunkScript('script-1', 'abcdefgh');
    expect(state.scriptChunkBytes).toBe(8);

    manager.clear();

    expect(state.scriptChunkBytes).toBe(0);
    expect(manager.getStats().totalChunks).toBe(0);
  });
});

describe('ScriptManager keywordIndex total-entry cap', () => {
  it('stops indexing at the total-entry cap and flags the degradation', async () => {
    const manager = new ScriptManager({ getActivePage: vi.fn() } as never);
    const state = internals(manager);
    state.MAX_KEYWORD_INDEX_ENTRIES = 10;

    // One common identifier repeated under ONE key: the old distinct-key cap
    // (map.size) could never fire on this shape.
    await state.buildKeywordIndex('script-1', 'https://example.com/app.js', 'needle '.repeat(50));

    expect(state.keywordIndexEntryCount).toBe(10);
    expect(state.keywordIndexCapped).toBe(true);
    expect(state.keywordIndex.get('needle')).toHaveLength(10);
    // Distinct keys stayed at 1 the whole time — proof the cap is entry-based.
    expect(manager.getStats().indexedKeywords).toBe(1);
  });

  it('enhanced search can miss past the cap while the full scan still finds it', async () => {
    const cdp = createSession();
    const manager = new ScriptManager({
      getActivePage: vi.fn().mockResolvedValue({
        createCDPSession: vi.fn().mockResolvedValue(cdp.session),
      }),
    } as never);
    await manager.init();

    // Filler identifiers push the index past the cap before `needle` is reached.
    const source = `${'filler '.repeat(5000)}\nconst needle = 1;\n`;
    cdp.session.send.mockImplementation(async (method: string) => {
      if (method === 'Debugger.getScriptSource') {
        return { scriptSource: source };
      }
      return {};
    });
    emitScriptParsed(
      cdp.session,
      'script-1',
      buildTestUrl('site', { suffix: 'bare', path: 'app.js' }),
    );
    await manager.getScriptSource('script-1');

    const state = internals(manager);
    state.MAX_KEYWORD_INDEX_ENTRIES = 100;

    const enhanced = await manager.searchInScriptsEnhanced('needle');
    expect(enhanced.searchMethod).toBe('indexed');
    expect(state.keywordIndexCapped).toBe(true);
    // Documented trade-off: the indexed path is now partial.
    expect(enhanced.totalMatches).toBe(0);

    const full = await manager.searchInScripts('needle', { maxMatches: 10 });
    expect(full.totalMatches).toBe(1);
    expect(full.matches[0]?.matchText).toBe('needle');
  });

  it('resets the entry counter and capped flag on clear()', async () => {
    const manager = new ScriptManager({ getActivePage: vi.fn() } as never);
    const state = internals(manager);
    state.MAX_KEYWORD_INDEX_ENTRIES = 5;

    await state.buildKeywordIndex('script-1', 'https://example.com/app.js', 'needle '.repeat(20));
    expect(state.keywordIndexEntryCount).toBe(5);

    manager.clear();

    expect(state.keywordIndexEntryCount).toBe(0);
    expect(state.keywordIndexCapped).toBe(false);
    expect(manager.getStats().indexedKeywords).toBe(0);
  });
});

describe('ScriptManager indexedScripts retention', () => {
  it('keeps the per-script dedupe map weak so indexed scripts are not retained', () => {
    const manager = new ScriptManager({ getActivePage: vi.fn() } as never);
    const state = internals(manager);

    // Structural assertion, not a GC one: real WeakMap collection is not
    // observable deterministically under Vitest.
    expect(state.indexedScripts).toBeInstanceOf(WeakMap);
    // A Map would be enumerable; a WeakMap exposes no key list at all, so a
    // ScriptInfo dropped from `scripts` has no strong holder left here.
    expect((state.indexedScripts as unknown as { keys?: unknown }).keys).toBeUndefined();

    const script: ScriptInfo = {
      scriptId: 'script-1',
      url: buildTestUrl('site', { suffix: 'bare', path: 'app.js' }),
      startLine: 0,
      startColumn: 0,
      endLine: 0,
      endColumn: 0,
    };
    state.scripts.set('script-1', script);
    state.indexedScripts.set(script, Promise.resolve());
    state.scripts.delete('script-1');

    // The only remaining reference is the test's own local — nothing in the
    // manager can enumerate or re-attach it.
    expect(state.indexedScripts.has(script)).toBe(true);
  });
});

describe('ScriptManager Debugger.enable maxScriptsCacheSize fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const createManager = (session: ReturnType<typeof createSession>['session']) =>
    new ScriptManager({
      getActivePage: vi.fn().mockResolvedValue({
        createCDPSession: vi.fn().mockResolvedValue(session),
      }),
    } as never);

  const enableCalls = (session: ReturnType<typeof createSession>['session']) =>
    session.send.mock.calls.filter(([method]) => method === 'Debugger.enable');

  it('retries Debugger.enable without params when maxScriptsCacheSize is rejected', async () => {
    const cdp = createSession();
    cdp.session.send.mockImplementation(async (method: string, params?: any) => {
      if (method === 'Debugger.enable' && params?.maxScriptsCacheSize !== undefined) {
        throw new Error('Protocol error: Invalid parameters');
      }
      return {};
    });

    const manager = createManager(cdp.session);
    await expect(manager.init()).resolves.toBeUndefined();

    const calls = enableCalls(cdp.session);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[1]).toEqual({ maxScriptsCacheSize: expect.any(Number) });
    // Bare fallback: today's exact unbounded behaviour.
    expect(calls[1]?.[1]).toBeUndefined();
    expect(internals(manager).initialized).toBe(true);
    expect(scriptClassMocks.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('sends exactly one parameterized Debugger.enable when the browser accepts it', async () => {
    const cdp = createSession();
    const manager = createManager(cdp.session);

    await manager.init();

    const calls = enableCalls(cdp.session);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]).toEqual({ maxScriptsCacheSize: expect.any(Number) });
    expect(scriptClassMocks.logger.warn).not.toHaveBeenCalled();
    expect(internals(manager).initialized).toBe(true);
  });

  it('does not retry more than once when the bare fallback also rejects', async () => {
    const cdp = createSession();
    cdp.session.send.mockImplementation(async (method: string) => {
      if (method === 'Debugger.enable') {
        throw new Error('Debugger.enable failed');
      }
      return {};
    });

    const manager = createManager(cdp.session);

    // Pre-change behaviour: init surfaces the failure instead of looping.
    await expect(manager.init()).rejects.toThrow('Debugger.enable failed');
    expect(enableCalls(cdp.session)).toHaveLength(2);
    expect(internals(manager).initialized).toBe(false);
  });
});

describe('ScriptManager cached script-source byte budget', () => {
  const url = buildTestUrl('site', { suffix: 'bare', path: 'app.js' });

  const makeScript = (scriptId: string, source: string): ScriptInfo => ({
    scriptId,
    url,
    startLine: 0,
    startColumn: 0,
    endLine: 0,
    endColumn: source.length,
    source,
    sourceLength: source.length,
  });

  /**
   * `MAX_SCRIPT_SOURCE_BYTES` is a `readonly` instance field only at compile
   * time. The real 64 MiB budget is unreachable in a unit test, so the typed
   * cast shrinks it: the eviction arithmetic under test is identical, the
   * allocation is not.
   */
  const createManager = (budgetBytes: number) => {
    const manager = new ScriptManager({ getActivePage: vi.fn() } as never);
    const state = internals(manager);
    state.MAX_SCRIPT_SOURCE_BYTES = budgetBytes;
    return { manager, state };
  };

  it('releases the oldest source FIFO past the budget but keeps its ScriptInfo', async () => {
    const cdp = createSession();
    const { manager, state } = createManager(8);
    // Re-point the manager at the mock session: no real page exists here.
    (manager as unknown as { cdpSession: unknown }).cdpSession = cdp.session;
    state.initialized = true;

    const old = makeScript('old', 'aaaa');
    const mid = makeScript('mid', 'bbbb');
    state.scripts.set('old', old);
    state.scripts.set('mid', mid);
    state.enforceScriptSourceBudget(old);
    state.enforceScriptSourceBudget(mid);

    expect(state.scriptSourceBytes).toBe(8);
    expect(old.source).toBe('aaaa');

    const newer = makeScript('newer', 'cccc');
    state.scripts.set('newer', newer);
    state.enforceScriptSourceBudget(newer);

    // Oldest source text released; metadata kept so scriptId lookups resolve.
    expect(old.source).toBeUndefined();
    expect(state.scripts.get('old')).toBe(old);
    expect(state.scriptSourceBytes).toBe(8);
    expect(mid.source).toBe('bbbb');
    expect(newer.source).toBe('cccc');

    // And the dropped source is transparently re-fetched on the next read.
    const refetched = await manager.getScriptSource('old');
    expect(refetched?.source).toContain('function hello');
  });

  it('never evicts the script that was just loaded', () => {
    const { state } = createManager(4);
    const other = makeScript('other', 'bbbb');
    const justLoaded = makeScript('just', 'aaaaaaaa');
    state.scripts.set('other', other);
    state.scripts.set('just', justLoaded);

    state.enforceScriptSourceBudget(other);
    state.enforceScriptSourceBudget(justLoaded);

    // `just` is skipped by `scriptId === justLoadedId`, so the budget is
    // knowingly exceeded rather than the fresh read dropped.
    expect(justLoaded.source).toBe('aaaaaaaa');
    expect(other.source).toBeUndefined();
    expect(state.loadedSourceBytes.has('just')).toBe(true);
    expect(state.scriptSourceBytes).toBe(8);
  });

  it('subtracts the previous byte count when the same scriptId is re-loaded', () => {
    const { state } = createManager(64);
    const script = makeScript('script-1', 'abcd');
    state.scripts.set('script-1', script);

    state.enforceScriptSourceBudget(script);
    expect(state.scriptSourceBytes).toBe(4);

    script.source = 'abcdefgh';
    state.enforceScriptSourceBudget(script);

    // Without subtracting the previous copy first this would report 12.
    expect(state.scriptSourceBytes).toBe(8);
    expect(state.loadedSourceBytes.get('script-1')).toBe(8);
    expect(state.loadedSourceBytes.size).toBe(1);
  });

  it('warns once for the cap, not once per eviction', () => {
    vi.clearAllMocks();
    const { state } = createManager(4);
    const ids = ['a', 'b', 'c', 'd'];
    const scripts = ids.map((id) => makeScript(id, 'aaaa'));
    for (const script of scripts) state.scripts.set(script.scriptId, script);

    state.enforceScriptSourceBudget(scripts[0]!);
    state.enforceScriptSourceBudget(scripts[1]!);
    state.enforceScriptSourceBudget(scripts[2]!);
    state.enforceScriptSourceBudget(scripts[3]!);

    expect(state.scriptSourceCapped).toBe(true);
    const capWarnings = scriptClassMocks.logger.warn.mock.calls.filter(([message]) =>
      String(message).includes('Cached script sources exceeded'),
    );
    expect(capWarnings).toHaveLength(1);
  });

  it('does not account a ScriptInfo detached from this.scripts', () => {
    const { state } = createManager(64);
    const detached = makeScript('detached', 'abcd');

    state.enforceScriptSourceBudget(detached);

    expect(state.scriptSourceBytes).toBe(0);
    expect(state.loadedSourceBytes.size).toBe(0);
  });

  it('resets the byte counter and capped flag on clear()', () => {
    const { manager, state } = createManager(4);
    const first = makeScript('a', 'aaaa');
    const second = makeScript('b', 'bbbb');
    state.scripts.set('a', first);
    state.scripts.set('b', second);
    state.enforceScriptSourceBudget(first);
    state.enforceScriptSourceBudget(second);

    expect(state.scriptSourceBytes).toBe(4);
    expect(state.scriptSourceCapped).toBe(true);

    manager.clear();

    expect(state.loadedSourceBytes.size).toBe(0);
    expect(state.scriptSourceBytes).toBe(0);
    expect(state.scriptSourceCapped).toBe(false);
  });

  it('runs the budget check after a successful CDP fetch', async () => {
    const cdp = createSession();
    const { manager, state } = createManager(4);
    (manager as unknown as { cdpSession: unknown }).cdpSession = cdp.session;
    state.initialized = true;

    const first = makeScript('first', '');
    const second = makeScript('second', '');
    state.scripts.set('first', first);
    state.scripts.set('second', second);

    await state.loadScriptSourceInternal(first);
    await state.loadScriptSourceInternal(second);

    expect(first.source).toBeUndefined();
    expect(second.source).toContain('function hello');
    expect(state.scriptSourceBytes).toBe(second.source?.length);
  });
});
