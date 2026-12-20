import type { CDPSession } from 'rebrowser-puppeteer-core';
import type { CodeCollector } from '@modules/collector/CodeCollector';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import {
  buildSearchRegex,
  getContextWindow,
  scanScriptSource,
  SEARCH_SCRIPT_YIELD_INTERVAL,
  type ScriptSearchMatch,
} from './ScriptManager.impl.search';
import { logger } from '@utils/logger';
import { matchesWildcardPattern } from '@utils/matchesWildcardPattern';
import {
  extractFunctionTreeCore,
  type ExtractFunctionTreeResult,
} from '@modules/debugger/ScriptManager.impl.extract-function-tree';
import {
  SCRIPT_SEARCH_RESULT_LIMIT,
  SCRIPT_CONTEXT_TRUNCATE_LINES_SMALL,
  SCRIPT_CONTEXT_SNIPPET_HALF_LINES_SMALL,
  SCRIPT_CONTEXT_HALF_LINES_SMALL,
} from '@src/constants';

/** Cap on the number of scripts scanned by searchInScripts. */
const SEARCH_RESULT_LIMIT = SCRIPT_SEARCH_RESULT_LIMIT;
/** Context truncation trigger for the keyword-index path (chars). */
const CONTEXT_TRUNCATE_LINES_SMALL = SCRIPT_CONTEXT_TRUNCATE_LINES_SMALL;
/** Match-window half-width used when truncating the keyword-index path. */
const CONTEXT_SNIPPET_HALF_LINES_SMALL = SCRIPT_CONTEXT_SNIPPET_HALF_LINES_SMALL;
/** Match-window half-width for the keyword-index path (lines). */
const CONTEXT_HALF_LINES_SMALL = SCRIPT_CONTEXT_HALF_LINES_SMALL;

/**
 * Build the match-window context for a keyword hit. Joins `halfWidth` lines
 * above/below the match line; when the joined window exceeds `truncateChars`
 * (a single huge bundle line), falls back to a `snippetHalfWidth`-char window
 * around the match index with `...` ellipses. Shared by searchInScripts and
 * buildKeywordIndex.
 */
export interface ScriptInfo {
  scriptId: string;
  url: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  sourceLength?: number;
  source?: string;
}

interface ScriptChunk {
  scriptId: string;
  chunkIndex: number;
  content: string;
  size: number;
}

interface KeywordIndexEntry {
  scriptId: string;
  url: string;
  line: number;
  column: number;
  context: string;
}

interface DebuggerScriptParsedEvent {
  scriptId: string;
  url: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  length?: number;
}

export class ScriptManager {
  private collector: CodeCollector;
  private static readonly SOURCE_LOAD_BATCH_SIZE = 8;
  private cdpSession: CDPSession | null = null;
  private scripts: Map<string, ScriptInfo> = new Map();
  private scriptsByUrl: Map<string, ScriptInfo[]> = new Map();
  private initialized = false;
  private initPromise?: Promise<void>;

  private keywordIndex: Map<string, KeywordIndexEntry[]> = new Map();
  /**
   * Dedupes keyword indexing per script. A `WeakMap` instead of a `Map`: the keys
   * are `ScriptInfo` objects already held by `this.scripts`, so a strong-ref map
   * only ever duplicated that retention and kept scripts alive after eviction.
   */
  private indexedScripts = new WeakMap<ScriptInfo, Promise<void>>();
  private indexGeneration = 0;
  /**
   * Byte budget for `scriptChunks`. Every entry is a second full copy of a source
   * that `script.source` already holds, so this store is pure overhead: it exists
   * only for callers that chunk a script with no `scripts` entry. Capping by total
   * bytes (not entry count) is what actually bounds RSS — one minified bundle can
   * be a single multi-megabyte chunk.
   */
  private readonly MAX_SCRIPT_CHUNK_BYTES = 32 * 1024 * 1024;
  private scriptChunks: Map<string, ScriptChunk[]> = new Map();
  private scriptChunkBytes = 0;
  private readonly CHUNK_SIZE = 100 * 1024;
  /**
   * Cap on TOTAL keyword-index entries, summed across every key. The previous
   * check compared this against `keywordIndex.size` (distinct keys), so a common
   * identifier under ONE key grew without limit and the cap never fired.
   */
  private readonly MAX_KEYWORD_INDEX_ENTRIES = 50000;
  private keywordIndexEntryCount = 0;
  private keywordIndexCapped = false;
  /**
   * Passed as the (Experimental) `Debugger.enable` `maxScriptsCacheSize`
   * parameter. Omitting it is documented as "puts no limit".
   *
   * MEASURED, NOT ASSUMED: Chrome 159.0.8154.110 (headless) ACCEPTS this
   * parameter and then IGNORES it. A 64 KiB script was served in full by
   * `Debugger.getScriptSource` in ~2 ms under an omitted budget, a 64 MiB
   * budget, AND a 1 KiB budget — identical behaviour in all three. So on this
   * Chrome the browser-side cache stays unbounded and {@link
   * MAX_SCRIPT_SOURCE_BYTES} is the ONLY bound that actually applies. The
   * parameter is still sent because it is harmless and a future Chrome may
   * honour it; do not read this constant as a guarantee.
   */
  private readonly MAX_CDP_SCRIPT_CACHE_BYTES = 64 * 1024 * 1024;
  /**
   * Byte budget for the JS-side `script.source` strings. This is the ONLY bound
   * that actually applies on Chrome 159, which accepts and then ignores
   * `maxScriptsCacheSize` (see {@link MAX_CDP_SCRIPT_CACHE_BYTES}). Only the
   * cached SOURCE TEXT is released — the `ScriptInfo` metadata entry (and
   * therefore every `scriptId` / url lookup) stays, so `getScriptSource`
   * transparently re-fetches via `Debugger.getScriptSource` instead of returning
   * `null` for a script a caller still legitimately holds. Evicting metadata is
   * NOT done here: that is the correctness bug the previous pass refused to
   * introduce.
   */
  private readonly MAX_SCRIPT_SOURCE_BYTES = 64 * 1024 * 1024;
  /** scriptId -> cached source byte length, in load order (oldest first). */
  private loadedSourceBytes: Map<string, number> = new Map();
  private scriptSourceBytes = 0;
  private scriptSourceCapped = false;
  /** Throttle zombie-CDP probes — re-probe at most once per this interval. */
  private readonly CDP_HEALTH_PROBE_INTERVAL_MS = 30_000;
  private lastHealthProbeAt = 0;
  /** Serializes the zombie-detection → reinit path across concurrent callers. */
  private ensureSessionPromise?: Promise<void>;

  constructor(collector: CodeCollector) {
    this.collector = collector;
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }

    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = this.doInit();
    try {
      return await this.initPromise;
    } finally {
      this.initPromise = undefined;
    }
  }

  private async doInit(): Promise<void> {
    const page = await this.collector.getActivePage();
    this.cdpSession = await page.createCDPSession();

    this.cdpSession.on('Debugger.scriptParsed', (params: DebuggerScriptParsedEvent) => {
      const scriptInfo: ScriptInfo = {
        scriptId: params.scriptId,
        url: params.url,
        startLine: params.startLine,
        startColumn: params.startColumn,
        endLine: params.endLine,
        endColumn: params.endColumn,
        sourceLength: params.length,
      };

      this.scripts.set(params.scriptId, scriptInfo);

      if (params.url) {
        if (!this.scriptsByUrl.has(params.url)) {
          this.scriptsByUrl.set(params.url, []);
        }
        this.scriptsByUrl.get(params.url)!.push(scriptInfo);
      }

      logger.debug(`Script parsed: ${params.url || 'inline'} (${params.scriptId})`);
    });

    // `Debugger.enable` accepts an Experimental `maxScriptsCacheSize`. MEASURED on
    // Chrome 159.0.8154.110: the parameter is accepted and then IGNORED — a 64 KiB
    // script came back in full under an omitted budget, a 64 MiB budget, AND a
    // 1 KiB budget alike. So this does NOT bound Chromium's cache on that build,
    // and the JS-side source-text cap below is the only bound that applies. It is
    // still sent because it is harmless and a future Chrome may honour it.
    //
    // The JS-side cap stays safe regardless: a released source is re-fetched with
    // `Debugger.getScriptSource` rather than returning `null` for a script a
    // caller still holds. A browser that REJECTS the parameter must not break
    // init — fall back to today's behaviour.
    try {
      await this.cdpSession.send('Debugger.enable', {
        maxScriptsCacheSize: this.MAX_CDP_SCRIPT_CACHE_BYTES,
      });
    } catch (error) {
      logger.warn(
        `Debugger.enable rejected maxScriptsCacheSize; retrying without it. ` +
          `The browser script cache stays unbounded either way on current Chrome ` +
          `(it ignores the parameter), so the JS-side source cap is what bounds memory:`,
        error,
      );
      await this.cdpSession.send('Debugger.enable');
    }

    this.initialized = true;
    // Fresh init implies a working session; skip the next throttled probe.
    this.lastHealthProbeAt = Date.now();
    logger.info('ScriptManager initialized');
  }

  /**
   * Backstop byte cap on the cached source TEXT only. `ScriptInfo` metadata is
   * never evicted, so every `scriptId`/url lookup still resolves; a dropped
   * `source` is transparently re-fetched by `loadScriptSourceInternal` on the
   * next read. That is why this cannot produce the `getScriptSource() === null`
   * correctness bug that blocked metadata eviction.
   */
  private enforceScriptSourceBudget(justLoaded: ScriptInfo): void {
    // Only sources reachable from `this.scripts` are accounted; a detached
    // `ScriptInfo` a caller holds is the caller's own memory, not ours.
    if (this.scripts.get(justLoaded.scriptId) !== justLoaded) return;
    const justLoadedId = justLoaded.scriptId;
    const previous = this.loadedSourceBytes.get(justLoadedId) ?? 0;
    this.scriptSourceBytes -= previous;
    this.loadedSourceBytes.delete(justLoadedId);
    const length = justLoaded.source?.length ?? 0;
    this.loadedSourceBytes.set(justLoadedId, length);
    this.scriptSourceBytes += length;

    for (const [scriptId, bytes] of this.loadedSourceBytes) {
      if (this.scriptSourceBytes <= this.MAX_SCRIPT_SOURCE_BYTES) break;
      if (scriptId === justLoadedId) continue;
      const entry = this.scripts.get(scriptId);
      if (entry && entry.source !== undefined) {
        entry.source = undefined;
      }
      this.loadedSourceBytes.delete(scriptId);
      this.scriptSourceBytes -= bytes;
      if (!this.scriptSourceCapped) {
        this.scriptSourceCapped = true;
        logger.warn(
          ` Cached script sources exceeded ${this.MAX_SCRIPT_SOURCE_BYTES} bytes; ` +
            `oldest source text released (metadata kept, sources are re-fetched on demand).`,
        );
      }
    }
  }

  private async loadScriptSourceInternal(script: ScriptInfo): Promise<boolean> {
    if (script.source) {
      return true;
    }

    try {
      const { scriptSource } = await this.cdpSession!.send('Debugger.getScriptSource', {
        scriptId: script.scriptId,
      });
      script.source = scriptSource;
      script.sourceLength = scriptSource.length;

      this.chunkScript(script.scriptId, scriptSource);
      this.enforceScriptSourceBudget(script);
      return true;
    } catch (error) {
      logger.warn(`Failed to get source for script ${script.scriptId}:`, error);
      return false;
    }
  }

  async enable(): Promise<void> {
    return this.init();
  }

  /**
   * Ensure the CDP session is healthy (non-zombie).
   * After a browser reattach, the old session reference may be non-null
   * while the underlying WebSocket is dead. The probe is throttled to
   * once per CDP_HEALTH_PROBE_INTERVAL_MS so hot-path callers don't pay
   * the round-trip on every invocation.
   */
  private async ensureCdpSession(): Promise<void> {
    if (!this.cdpSession || !this.initialized) {
      await this.init();
      return;
    }
    const now = Date.now();
    if (now - this.lastHealthProbeAt < this.CDP_HEALTH_PROBE_INTERVAL_MS) {
      return;
    }

    // Serialize the zombie path: concurrent probes failing at the same time
    // would otherwise clear each other's freshly-recreated session (one caller
    // nulls the session another just built), leaving this.cdpSession null.
    if (this.ensureSessionPromise) {
      await this.ensureSessionPromise;
      return;
    }
    // Capture the session under probe — the failure path must not wipe a
    // replacement a concurrent caller built while this probe was in flight.
    const probed = this.cdpSession;

    this.ensureSessionPromise = (async () => {
      let probeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const probeCommand = probed.send('DOM.getDocument', { depth: 0 });
        void probeCommand.catch(() => undefined);
        await Promise.race([
          probeCommand,
          new Promise<never>((unusedResolve, reject) => {
            void unusedResolve;
            probeTimer = setTimeout(() => {
              reject(new Error('session_unreachable'));
            }, 3000);
            probeTimer.unref();
          }),
        ]);
        this.lastHealthProbeAt = Date.now();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/DOM\.getDocument.*wasn't found/i.test(message)) {
          this.lastHealthProbeAt = Date.now();
          return;
        }
        logger.warn('ScriptManager CDP session unresponsive (zombie), reinitializing...');
        // Re-check before wiping: another caller may have already rebuilt or
        // replaced the session we probed.
        if (this.cdpSession !== probed || !this.initialized) {
          return;
        }
        this.cdpSession = null;
        this.initialized = false;
        this.lastHealthProbeAt = 0;
        this.scripts.clear();
        this.scriptsByUrl.clear();
        this.loadedSourceBytes.clear();
        this.scriptSourceBytes = 0;
        this.scriptSourceCapped = false;
        this.keywordIndex.clear();
        this.keywordIndexEntryCount = 0;
        this.keywordIndexCapped = false;
        this.indexGeneration++;
        this.scriptChunks.clear();
        this.scriptChunkBytes = 0;
        await Promise.resolve((probed as { detach?: () => unknown }).detach?.()).catch(
          () => undefined,
        );
        await this.init();
      } finally {
        if (probeTimer !== undefined) {
          clearTimeout(probeTimer);
        }
      }
    })();

    try {
      await this.ensureSessionPromise;
    } finally {
      this.ensureSessionPromise = undefined;
    }
  }

  async getAllScripts(includeSource = false, maxScripts = 1000): Promise<ScriptInfo[]> {
    await this.ensureCdpSession();

    const scripts = Array.from(this.scripts.values());

    if (scripts.length > maxScripts) {
      logger.warn(
        `Found ${scripts.length} scripts, limiting to ${maxScripts}. Increase maxScripts parameter if needed.`,
      );
    }

    const limitedScripts = scripts.slice(0, maxScripts);

    if (includeSource) {
      logger.warn(
        `Loading source code for ${limitedScripts.length} scripts. This may use significant memory.`,
      );

      let loadedCount = 0;
      let failedCount = 0;
      const missingScripts = limitedScripts.filter((script) => !script.source);

      for (
        let batchStart = 0;
        batchStart < missingScripts.length;
        batchStart += ScriptManager.SOURCE_LOAD_BATCH_SIZE
      ) {
        const batch = missingScripts.slice(
          batchStart,
          batchStart + ScriptManager.SOURCE_LOAD_BATCH_SIZE,
        );
        const settled = await Promise.allSettled(
          batch.map(async (script) => {
            const loaded = await this.loadScriptSourceInternal(script);
            if (loaded) {
              loadedCount++;
              if (loadedCount % 10 === 0) {
                logger.debug(`Loaded ${loadedCount}/${limitedScripts.length} scripts...`);
              }
            } else {
              failedCount++;
            }
          }),
        );

        for (const result of settled) {
          if (result.status === 'rejected') {
            failedCount++;
          }
        }

        await waitForImmediate();
      }

      logger.info(
        `getAllScripts: ${limitedScripts.length} scripts (loaded: ${loadedCount}, failed: ${failedCount})`,
      );
    } else {
      logger.info(`getAllScripts: ${limitedScripts.length} scripts (source not included)`);
    }

    return limitedScripts;
  }

  async getScriptSource(scriptId?: string, url?: string): Promise<ScriptInfo | null> {
    if (!scriptId && !url) {
      throw new Error('Either scriptId or url parameter must be provided');
    }

    await this.ensureCdpSession();

    let targetScript: ScriptInfo | undefined;

    if (scriptId) {
      targetScript = this.scripts.get(scriptId);
    } else if (url) {
      for (const [scriptUrl, scripts] of this.scriptsByUrl.entries()) {
        if (matchesWildcardPattern(scriptUrl, url)) {
          targetScript = scripts[0];
          break;
        }
      }
    }

    if (!targetScript) {
      logger.warn(`Script not found: ${scriptId || url}`);
      return null;
    }

    if (!targetScript.source) {
      const loaded = await this.loadScriptSourceInternal(targetScript);
      if (!loaded) {
        logger.error(`Failed to get script source for ${targetScript.scriptId}`);
        return null;
      }
    }

    logger.info(
      `getScriptSource: ${targetScript.url || 'inline'} (${targetScript.sourceLength} bytes)`,
    );
    return targetScript;
  }

  async findScriptsByUrl(urlPattern: string): Promise<ScriptInfo[]> {
    await this.ensureCdpSession();

    const results: ScriptInfo[] = [];

    for (const [url, scripts] of this.scriptsByUrl.entries()) {
      if (matchesWildcardPattern(url, urlPattern)) {
        results.push(...scripts);
      }
    }

    logger.info(`findScriptsByUrl: ${urlPattern} - found ${results.length} scripts`);
    return results;
  }

  clearCache(): void {
    this.clear();
  }

  async searchInScripts(
    keyword: string,
    options: {
      isRegex?: boolean;
      caseSensitive?: boolean;
      contextLines?: number;
      maxMatches?: number;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<{
    keyword: string;
    totalMatches: number;
    matches: Array<{
      scriptId: string;
      url: string;
      line: number;
      column: number;
      matchText: string;
      context: string;
    }>;
  }> {
    const deadline = performance.now() + (options.timeoutMs ?? 30_000);
    const checkCancellation = () => {
      options.signal?.throwIfAborted();
      if (performance.now() >= deadline) throw new Error('Script search execution timed out');
    };
    checkCancellation();
    await this.ensureCdpSession();

    const { isRegex = false, caseSensitive = false, contextLines = 3, maxMatches = 100 } = options;

    const searchRegex = buildSearchRegex(keyword, isRegex, caseSensitive);

    const matches: ScriptSearchMatch[] = [];

    const scripts = await this.getAllScripts(false, SEARCH_RESULT_LIMIT);

    for (const [scriptIndex, script] of scripts.entries()) {
      checkCancellation();
      if (matches.length >= maxMatches) break;
      if (!script.source && !(await this.loadScriptSourceInternal(script))) continue;
      checkCancellation();

      // scanScriptSource performs the same in-loop cancellation checks and
      // yields at the same line boundaries the inline loop did; it only moves
      // the body out, it does not change when the checks fire.
      await scanScriptSource({
        script,
        searchRegex,
        contextLines,
        maxMatches,
        matches,
        checkCancellation,
      });

      if ((scriptIndex + 1) % SEARCH_SCRIPT_YIELD_INTERVAL === 0) {
        await waitForImmediate();
      }
    }

    checkCancellation();
    logger.info(`searchInScripts: "${keyword}" - found ${matches.length} matches`);

    return {
      keyword,
      totalMatches: matches.length,
      matches,
    };
  }

  async extractFunctionTree(
    scriptId: string,
    functionName: string,
    options: {
      maxDepth?: number;
      maxSize?: number;
      includeComments?: boolean;
    } = {},
  ): Promise<ExtractFunctionTreeResult> {
    return extractFunctionTreeCore(this, scriptId, functionName, options);
  }

  clear(): void {
    this.scripts.clear();
    this.scriptsByUrl.clear();
    this.loadedSourceBytes.clear();
    this.scriptSourceBytes = 0;
    this.scriptSourceCapped = false;
    this.keywordIndex.clear();
    this.keywordIndexEntryCount = 0;
    this.keywordIndexCapped = false;
    this.indexGeneration++;
    this.scriptChunks.clear();
    this.scriptChunkBytes = 0;
    logger.info(' ScriptManager cleared - ready for new website');
  }

  async close(): Promise<void> {
    this.initPromise = undefined;
    this.clear();

    if (this.cdpSession) {
      try {
        await this.cdpSession.send('Debugger.disable');
        await this.cdpSession.detach();
        logger.info('CDP session closed');
      } catch (error) {
        logger.warn('Failed to close CDP session:', error);
      }
      this.cdpSession = null;
    }

    this.initialized = false;
    logger.info(' ScriptManager closed');
  }

  getStats(): {
    totalScripts: number;
    totalUrls: number;
    indexedKeywords: number;
    totalChunks: number;
  } {
    let totalChunks = 0;
    for (const chunks of this.scriptChunks.values()) {
      totalChunks += chunks.length;
    }

    return {
      totalScripts: this.scripts.size,
      totalUrls: this.scriptsByUrl.size,
      indexedKeywords: this.keywordIndex.size,
      totalChunks,
    };
  }

  private async buildKeywordIndex(scriptId: string, url: string, content: string): Promise<void> {
    const lines = content.split('\n');
    const keywordRegex = /\b[a-zA-Z_$][a-zA-Z0-9_$]{2,}\b/g;
    let indexedCount = 0;
    const generation = this.indexGeneration;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;

      for (const match of line.matchAll(keywordRegex)) {
        // Total-entry cap. Skipping (rather than evicting) keeps the index
        // prefix-stable and cheap, but it DOES mean `searchInScriptsEnhanced`
        // can miss a match it would previously have found once this fires —
        // see `keywordIndexCapped`. `searchInScripts` (the full-scan path) is
        // unaffected and remains authoritative.
        if (this.keywordIndexEntryCount >= this.MAX_KEYWORD_INDEX_ENTRIES) {
          if (!this.keywordIndexCapped) {
            this.keywordIndexCapped = true;
            logger.warn(
              ` Keyword index reached ${this.MAX_KEYWORD_INDEX_ENTRIES} total entries; ` +
                `further hits are not indexed (enhanced search results are now partial).`,
            );
          }
          return;
        }

        const keyword = match[0].toLowerCase();

        const context = getContextWindow(
          lines,
          line,
          i,
          match.index || 0,
          CONTEXT_HALF_LINES_SMALL,
          CONTEXT_TRUNCATE_LINES_SMALL,
          CONTEXT_SNIPPET_HALF_LINES_SMALL,
        );

        const entry: KeywordIndexEntry = {
          scriptId,
          url,
          line: i + 1,
          column: match.index || 0,
          context,
        };

        let entries = this.keywordIndex.get(keyword);
        if (!entries) {
          entries = [];
          this.keywordIndex.set(keyword, entries);
        }
        entries.push(entry);
        this.keywordIndexEntryCount++;
        if (++indexedCount % 256 === 0) {
          await waitForImmediate();
          if (generation !== this.indexGeneration) return;
        }
      }
    }

    logger.debug(` Indexed ${this.keywordIndex.size} keywords for ${url}`);
  }

  private chunkScript(scriptId: string, content: string): void {
    const chunks: ScriptChunk[] = [];
    let offset = 0;
    let chunkIndex = 0;

    while (offset < content.length) {
      const chunk = content.substring(offset, offset + this.CHUNK_SIZE);
      chunks.push({
        scriptId,
        chunkIndex,
        content: chunk,
        size: chunk.length,
      });
      offset += this.CHUNK_SIZE;
      chunkIndex++;
    }

    // Drop any previous chunks for this script first, so re-chunking the same
    // scriptId cannot leak the old copy past the byte budget.
    const previous = this.scriptChunks.get(scriptId);
    if (previous) {
      this.scriptChunkBytes -= previous.reduce((total, chunk) => total + chunk.size, 0);
      this.scriptChunks.delete(scriptId);
    }

    // `script.source` already holds this content; chunks are a duplicate kept only
    // for `getScriptChunk`. Past the budget, evict the oldest script's chunks
    // (FIFO) rather than refusing the new one, so a live caller chunking the
    // script it just loaded still gets its slice.
    const chunkBytes = chunks.reduce((total, chunk) => total + chunk.size, 0);
    for (const [existingId, existing] of this.scriptChunks) {
      if (this.scriptChunkBytes + chunkBytes <= this.MAX_SCRIPT_CHUNK_BYTES) break;
      if (existingId === scriptId) continue;
      this.scriptChunkBytes -= existing.reduce((total, chunk) => total + chunk.size, 0);
      this.scriptChunks.delete(existingId);
    }

    // A single script larger than the whole budget is not stored at all:
    // `getScriptChunk` falls back to slicing `script.source`.
    if (chunkBytes > this.MAX_SCRIPT_CHUNK_BYTES) {
      logger.warn(
        ` Script ${scriptId} chunks (${chunkBytes} bytes) exceed the chunk budget ` +
          `(${this.MAX_SCRIPT_CHUNK_BYTES} bytes); not cached.`,
      );
      return;
    }

    this.scriptChunks.set(scriptId, chunks);
    this.scriptChunkBytes += chunkBytes;
    logger.debug(` Chunked script ${scriptId} into ${chunks.length} chunks`);
  }

  getScriptChunk(scriptId: string, chunkIndex: number): string | null {
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
      return null;
    }

    const chunks = this.scriptChunks.get(scriptId);
    if (chunks) {
      const chunk = chunks[chunkIndex];
      return chunk ? chunk.content : null;
    }

    // Chunks were evicted by the byte budget (or never stored). `script.source`
    // still holds the full text, so slice the same window lazily — eviction of
    // the duplicate store must never make a chunk unreadable.
    const script = this.scripts.get(scriptId);
    const source = script?.source;
    if (source === undefined) {
      return null;
    }
    const start = chunkIndex * this.CHUNK_SIZE;
    if (start >= source.length) {
      return null;
    }
    return source.substring(start, start + this.CHUNK_SIZE);
  }

  async searchInScriptsEnhanced(
    keyword: string,
    options: {
      isRegex?: boolean;
      caseSensitive?: boolean;
      contextLines?: number;
      maxMatches?: number;
    } = {},
  ): Promise<{
    keyword: string;
    totalMatches: number;
    matches: Array<{
      scriptId: string;
      url: string;
      line: number;
      column: number;
      matchText: string;
      context: string;
    }>;
    searchMethod: 'indexed' | 'regex';
  }> {
    const { isRegex = false, caseSensitive = false, maxMatches = 100 } = options;

    const searchTerm = caseSensitive ? keyword : keyword.toLowerCase();
    const matches: Array<{
      scriptId: string;
      url: string;
      line: number;
      column: number;
      matchText: string;
      context: string;
    }> = [];

    if (!isRegex) {
      // Index only already-loaded sources, preserving the enhanced search scope.
      for (const script of this.scripts.values()) {
        if (script.source) {
          let indexing = this.indexedScripts.get(script);
          if (!indexing) {
            indexing = this.buildKeywordIndex(script.scriptId, script.url, script.source);
            this.indexedScripts.set(script, indexing);
          }
          await indexing;
        }
      }
      for (const [indexedKeyword, entries] of this.keywordIndex.entries()) {
        if (indexedKeyword.includes(searchTerm)) {
          for (const entry of entries) {
            matches.push({
              scriptId: entry.scriptId,
              url: entry.url,
              line: entry.line,
              column: entry.column,
              matchText: indexedKeyword,
              context: entry.context,
            });

            if (matches.length >= maxMatches) {
              break;
            }
          }
        }

        if (matches.length >= maxMatches) {
          break;
        }
      }

      logger.info(` Enhanced search (indexed) found ${matches.length} matches for "${keyword}"`);

      return {
        keyword,
        totalMatches: matches.length,
        matches,
        searchMethod: 'indexed',
      };
    } else {
      const result = await this.searchInScripts(keyword, options);
      return {
        ...result,
        searchMethod: 'regex',
      };
    }
  }
}
