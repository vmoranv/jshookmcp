/**
 * TabRegistry — unified tab/page state for all browser tools.
 *
 * Replaces the fragmented model where tab_workflow kept its own alias→index map
 * and browser_control used collector.listPages()/selectPage() independently.
 *
 * Key properties:
 * - pageId is session-stable (survives tab open/close of other tabs)
 * - Alias binds to pageId, not index
 * - Stale detection when a previously registered page disappears
 * - Single source of truth for "current page"
 */

import { logger } from '@utils/logger';

const TITLE_READ_TIMEOUT_MS = 500;

export interface TabDescriptor<PageLike = unknown> {
  pageId: string;
  index: number;
  url: string;
  title: string;
  page: PageLike;
  aliases: string[];
  stale: boolean;
}

export interface CurrentTabInfo {
  driver: 'chrome' | 'camoufox';
  currentPageId: string | null;
  currentIndex: number | null;
  url: string | null;
  title: string | null;
  aliases: Array<{ alias: string; pageId: string; index: number | null; stale: boolean }>;
  staleAliases: string[];
  revision?: number;
}

export interface PageMeta {
  index: number;
  url: string;
  title: string;
}

let globalIdCounter = 0;

export class TabRegistry<PageLike = unknown> {
  private pageIdByHandle = new WeakMap<object, string>();
  private tabsById = new Map<string, { page: PageLike; meta: PageMeta; stale: boolean }>();
  private pendingTitleReads = new WeakMap<object, Promise<string>>();
  private aliasToPageId = new Map<string, string>();
  private currentPageId: string | null = null;
  private sharedContext = new Map<string, unknown>();
  private revision = 0;

  /**
   * Register or refresh a page while preserving its previous index when one exists.
   * This is useful for same-tab navigations where URL/title change but the page handle stays stable.
   */
  upsertPage(page: PageLike, meta: { url: string; title: string; index?: number | null }): string {
    const existingId = this.pageIdByHandle.get(page as object);
    const existingMeta = existingId ? this.tabsById.get(existingId)?.meta : null;
    const resolvedIndex =
      typeof meta.index === 'number' && Number.isFinite(meta.index)
        ? meta.index
        : (existingMeta?.index ?? 0);

    return this.registerPage(page, {
      index: resolvedIndex,
      url: meta.url,
      title: meta.title,
    });
  }

  /**
   * Register a page and get a stable pageId.
   * If the page object was previously registered, returns its existing pageId.
   */
  registerPage(page: PageLike, meta: PageMeta): string {
    const handle = page as object;
    const existingId = this.pageIdByHandle.get(handle);
    if (existingId) {
      const existing = this.tabsById.get(existingId);
      if (existing) {
        const changed =
          existing.meta.index !== meta.index ||
          existing.meta.url !== meta.url ||
          existing.meta.title !== meta.title ||
          existing.stale;
        if (changed) {
          existing.meta = { ...meta };
          existing.stale = false;
          this.revision += 1;
        }
      } else {
        // WeakMap had reference but tabsById was cleared — re-create entry
        this.tabsById.set(existingId, { page, meta: { ...meta }, stale: false });
        this.revision += 1;
      }
      return existingId;
    }

    globalIdCounter += 1;
    const pageId = `tab-${globalIdCounter}`;
    this.pageIdByHandle.set(handle, pageId);
    this.tabsById.set(pageId, { page, meta: { ...meta }, stale: false });
    this.revision += 1;
    logger.debug(`[TabRegistry] Registered page ${pageId} (index=${meta.index}, url=${meta.url})`);
    return pageId;
  }

  /**
   * Reconcile the registry with a fresh pages list.
   * - New pages get registered
   * - Missing pages get marked stale
   * - Index updates are applied
   * Returns the full tab list.
   */
  reconcilePages(pages: PageLike[], metaList: PageMeta[]): TabDescriptor<PageLike>[] {
    const activeIds = new Set<string>();

    for (let i = 0; i < pages.length; i++) {
      const page = pages[i]!;
      const meta = metaList[i] ?? { index: i, url: '', title: '' };
      const pageId = this.registerPage(page, meta.index === i ? meta : { ...meta, index: i });
      activeIds.add(pageId);
    }

    // Mark pages not in the current list as stale, and prune entries that
    // were already stale from a previous reconcile. This prevents unbounded
    // growth while preserving stale entries for one cycle so that
    // getCurrentTabInfo can report stale aliases.
    const toDelete: string[] = [];
    for (const [pageId, entry] of this.tabsById) {
      if (!activeIds.has(pageId)) {
        if (entry.stale) {
          toDelete.push(pageId);
        } else {
          entry.stale = true;
          this.revision += 1;
          logger.debug(`[TabRegistry] Page ${pageId} marked stale`);
        }
      }
    }
    for (const pageId of toDelete) {
      this.tabsById.delete(pageId);
      this.revision += 1;
      // Pruned pageIds never come back (pageIdByHandle keeps the mapping), so
      // their alias bindings would otherwise report `stale` forever.
      for (const [alias, boundPageId] of this.aliasToPageId) {
        if (boundPageId === pageId) {
          this.aliasToPageId.delete(alias);
        }
      }
      logger.debug(`[TabRegistry] Page ${pageId} pruned (was already stale)`);
    }

    // Clear currentPageId if it became stale
    if (this.currentPageId && !activeIds.has(this.currentPageId)) {
      logger.debug(`[TabRegistry] Current page ${this.currentPageId} is stale, clearing`);
      this.currentPageId = null;
      this.revision += 1;
    }

    return this.listTabs();
  }

  /** Bind an alias to a pageId. */
  bindAlias(alias: string, pageId: string): boolean {
    if (!this.tabsById.has(pageId)) {
      return false;
    }
    if (this.aliasToPageId.get(alias) !== pageId) {
      this.aliasToPageId.set(alias, pageId);
      this.revision += 1;
    }
    return true;
  }

  /** Bind an alias to a page by its current index. */
  bindAliasByIndex(alias: string, index: number): string | null {
    for (const [pageId, entry] of this.tabsById) {
      if (entry.meta.index === index && !entry.stale) {
        if (this.aliasToPageId.get(alias) !== pageId) {
          this.aliasToPageId.set(alias, pageId);
          this.revision += 1;
        }
        return pageId;
      }
    }
    return null;
  }

  /** Remove an alias binding. */
  unbindAlias(alias: string): boolean {
    const deleted = this.aliasToPageId.delete(alias);
    if (deleted) this.revision += 1;
    return deleted;
  }

  /** Resolve an alias to its pageId. Returns null if alias not found or page is stale. */
  resolveAlias(alias: string): string | null {
    const pageId = this.aliasToPageId.get(alias);
    if (!pageId) return null;
    const entry = this.tabsById.get(pageId);
    if (!entry || entry.stale) return null;
    return pageId;
  }

  /** Get the page object by pageId. Returns null if not found or stale. */
  getPageById(pageId: string): PageLike | null {
    const entry = this.tabsById.get(pageId);
    if (!entry || entry.stale) return null;
    return entry.page;
  }

  /** Get full tab descriptor by pageId. */
  getTabById(pageId: string): TabDescriptor<PageLike> | null {
    const entry = this.tabsById.get(pageId);
    if (!entry) return null;
    const aliases = this.getAliasesForPageId(pageId);
    return {
      pageId,
      index: entry.meta.index,
      url: entry.meta.url,
      title: entry.meta.title,
      page: entry.page,
      aliases,
      stale: entry.stale,
    };
  }

  /** Get tab by current index. */
  getTabByIndex(index: number): TabDescriptor<PageLike> | null {
    for (const [pageId, entry] of this.tabsById) {
      if (entry.meta.index === index && !entry.stale) {
        return this.getTabById(pageId);
      }
    }
    return null;
  }

  /** Find a tab matching a predicate. */
  findTab(predicate: (tab: TabDescriptor<PageLike>) => boolean): TabDescriptor<PageLike> | null {
    for (const [pageId] of this.tabsById) {
      const tab = this.getTabById(pageId);
      if (tab && predicate(tab)) return tab;
    }
    return null;
  }

  /** Set the current page by pageId. */
  setCurrentPageId(pageId: string): boolean {
    const entry = this.tabsById.get(pageId);
    // Reject stale pages to maintain state consistency
    if (!entry || entry.stale) return false;
    if (this.currentPageId !== pageId) {
      this.currentPageId = pageId;
      this.revision += 1;
    }
    return true;
  }

  /** Set the current page by index. Returns the tab descriptor or null. */
  setCurrentByIndex(index: number): TabDescriptor<PageLike> | null {
    const tab = this.getTabByIndex(index);
    if (tab) {
      if (this.currentPageId !== tab.pageId) {
        this.currentPageId = tab.pageId;
        this.revision += 1;
      }
    }
    return tab;
  }

  /** Get the current pageId. */
  getCurrentPageId(): string | null {
    return this.currentPageId;
  }

  /** Get current page object. */
  getCurrentPage(): PageLike | null {
    if (!this.currentPageId) return null;
    return this.getPageById(this.currentPageId);
  }

  /** Monotonic state revision for observe-act-refresh workflows. */
  getRevision(): number {
    return this.revision;
  }

  /**
   * Synchronize cached URL and title metadata for the current tab after navigation or SPA route transitions.
   */
  async refreshCurrentPageMeta(): Promise<void> {
    const entry = this.currentPageId ? this.tabsById.get(this.currentPageId) : null;
    if (!entry || entry.stale) return;
    const page = entry.page as { url?: () => string; title?: () => Promise<string> };
    if (typeof page.url !== 'function') return;
    const handle = entry.page as object;

    let url: string;
    try {
      url = page.url();
    } catch (error) {
      logger.debug('[TabRegistry] Failed to refresh current tab metadata', error);
      this.updatePageMeta(entry, { ...entry.meta, url: '', title: '' });
      return;
    }
    if (!url) {
      this.updatePageMeta(entry, { ...entry.meta, url: '', title: '' });
      return;
    }

    if (url !== entry.meta.url) {
      this.updatePageMeta(entry, { ...entry.meta, url, title: '' });
    }
    if (typeof page.title !== 'function') {
      return;
    }
    if (this.pendingTitleReads.has(handle)) return;

    const title = await this.readPageTitle(handle, page);
    const currentEntry = this.currentPageId ? this.tabsById.get(this.currentPageId) : null;
    if (
      title === null ||
      !currentEntry ||
      currentEntry !== entry ||
      currentEntry.stale ||
      entry.meta.url !== url
    ) {
      return;
    }

    let currentUrl: string;
    try {
      currentUrl = page.url();
    } catch (error) {
      logger.debug('[TabRegistry] Failed to refresh current tab metadata', error);
      this.updatePageMeta(entry, { ...entry.meta, url: '', title: '' });
      return;
    }
    if (currentUrl !== url) {
      this.updatePageMeta(entry, { ...entry.meta, url: currentUrl, title: '' });
      return;
    }
    this.updatePageMeta(entry, { ...entry.meta, title });
  }

  /**
   * Read page.title() at most once per outstanding request. A timed-out read
   * stays tracked until it settles so later refreshes never stack new reads.
   */
  private async readPageTitle(
    handle: object,
    page: { title?: () => Promise<string> },
  ): Promise<string | null> {
    if (typeof page.title !== 'function') return null;
    let tracked: Promise<string>;
    try {
      tracked = Promise.resolve(page.title());
    } catch (error) {
      logger.debug('[TabRegistry] Failed to refresh current tab metadata', error);
      return null;
    }
    this.pendingTitleReads.set(handle, tracked);
    const clearPending = (): void => {
      if (this.pendingTitleReads.get(handle) === tracked) {
        this.pendingTitleReads.delete(handle);
      }
    };
    void tracked.then(clearPending, clearPending);

    const timeout = Promise.withResolvers<string | null>();
    const timer = setTimeout(() => {
      timeout.resolve(null);
    }, TITLE_READ_TIMEOUT_MS);
    try {
      return await Promise.race([tracked, timeout.promise]);
    } catch (error) {
      logger.debug('[TabRegistry] Failed to refresh current tab metadata', error);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Get full info about the current tab, suitable for tool responses. */
  getCurrentTabInfo(driver: 'chrome' | 'camoufox'): CurrentTabInfo {
    const allAliases: CurrentTabInfo['aliases'] = [];
    const staleAliases: string[] = [];

    for (const [alias, pageId] of this.aliasToPageId) {
      const entry = this.tabsById.get(pageId);
      const stale = !entry || entry.stale;
      allAliases.push({
        alias,
        pageId,
        index: entry?.meta.index ?? null,
        stale,
      });
      if (stale) staleAliases.push(alias);
    }

    const currentEntry = this.currentPageId ? this.tabsById.get(this.currentPageId) : null;
    const current = currentEntry && !currentEntry.stale ? currentEntry : null;

    return {
      driver,
      currentPageId: current ? this.currentPageId : null,
      currentIndex: current?.meta.index ?? null,
      url: current?.meta.url ?? null,
      title: current?.meta.title ?? null,
      aliases: allAliases,
      staleAliases,
      revision: this.revision,
    };
  }

  /** Get a compact context snapshot for tool response enrichment. */
  getContextMeta(): {
    url: string | null;
    title: string | null;
    tabIndex: number | null;
    pageId: string | null;
  } {
    const currentEntry = this.currentPageId ? this.tabsById.get(this.currentPageId) : null;
    const current = currentEntry && !currentEntry.stale ? currentEntry : null;
    return {
      url: current?.meta.url ?? null,
      title: current?.meta.title ?? null,
      tabIndex: current?.meta.index ?? null,
      // Return null pageId when no valid current page exists
      pageId: current ? this.currentPageId : null,
    };
  }

  /** List all non-stale tabs. */
  listTabs(): TabDescriptor<PageLike>[] {
    const result: TabDescriptor<PageLike>[] = [];
    for (const [pageId, entry] of this.tabsById) {
      if (!entry.stale) {
        const aliases = this.getAliasesForPageId(pageId);
        result.push({
          pageId,
          index: entry.meta.index,
          url: entry.meta.url,
          title: entry.meta.title,
          page: entry.page,
          aliases,
          stale: false,
        });
      }
    }
    return result.toSorted((a, b) => a.index - b.index);
  }

  /** List all tabs including stale ones. */
  listAllTabs(): TabDescriptor<PageLike>[] {
    const result: TabDescriptor<PageLike>[] = [];
    for (const [pageId, entry] of this.tabsById) {
      const aliases = this.getAliasesForPageId(pageId);
      result.push({
        pageId,
        index: entry.meta.index,
        url: entry.meta.url,
        title: entry.meta.title,
        page: entry.page,
        aliases,
        stale: entry.stale,
      });
    }
    return result.toSorted((a, b) => a.index - b.index);
  }

  // ── Shared context (migrated from TabWorkflowHandlers) ──

  setSharedContext(key: string, value: unknown): void {
    this.sharedContext.set(key, value);
  }

  getSharedContext(key: string): { value: unknown; found: boolean } {
    return {
      value: this.sharedContext.get(key) ?? null,
      found: this.sharedContext.has(key),
    };
  }

  getSharedContextMap(): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    this.sharedContext.forEach((v, k) => {
      result[k] = v;
    });
    return result;
  }

  /** Clear all state. */
  clear(): void {
    this.tabsById.clear();
    this.aliasToPageId.clear();
    this.sharedContext.clear();
    this.currentPageId = null;
    this.revision += 1;
  }

  // ── Internal helpers ──

  private getAliasesForPageId(pageId: string): string[] {
    const aliases: string[] = [];
    for (const [alias, pid] of this.aliasToPageId) {
      if (pid === pageId) aliases.push(alias);
    }
    return aliases;
  }

  private updatePageMeta(entry: { meta: PageMeta }, meta: PageMeta): void {
    const changed =
      entry.meta.index !== meta.index ||
      entry.meta.url !== meta.url ||
      entry.meta.title !== meta.title;
    entry.meta = meta;
    if (changed) this.revision += 1;
  }
}
