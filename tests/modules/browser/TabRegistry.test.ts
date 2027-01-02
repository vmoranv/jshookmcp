import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TEST_URLS, withPath } from '@tests/shared/test-urls';

const loggerState = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@utils/logger', () => ({
  logger: loggerState,
}));

import { TabRegistry } from '@modules/browser/TabRegistry';

describe('TabRegistry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns a stable page id for the same page handle and updates metadata', () => {
    const registry = new TabRegistry<object>();
    const page = {};

    const firstId = registry.registerPage(page, {
      index: 0,
      url: withPath(TEST_URLS.root, 'one'),
      title: 'One',
    });
    const secondId = registry.registerPage(page, {
      index: 3,
      url: withPath(TEST_URLS.root, 'updated'),
      title: 'Updated',
    });

    expect(secondId).toBe(firstId);
    expect(registry.getTabById(firstId)?.index).toBe(3);
    expect(registry.getTabById(firstId)?.url).toBe(withPath(TEST_URLS.root, 'updated'));
  });

  it('reconciles pages, marks missing entries stale and clears stale current page', () => {
    const registry = new TabRegistry<object>();
    const pageA = {};
    const pageB = {};

    const pageAId = registry.registerPage(pageA, {
      index: 0,
      url: withPath(TEST_URLS.root, 'a'),
      title: 'A',
    });
    const pageBId = registry.registerPage(pageB, {
      index: 1,
      url: withPath(TEST_URLS.root, 'b'),
      title: 'B',
    });
    registry.bindAlias('secondary', pageBId);
    registry.setCurrentPageId(pageBId);

    const tabs = registry.reconcilePages(
      [pageA],
      [{ index: 0, url: withPath(TEST_URLS.root, 'a2'), title: 'A2' }],
    );

    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.pageId).toBe(pageAId);
    expect(registry.getTabById(pageBId)?.stale).toBe(true);
    expect(registry.resolveAlias('secondary')).toBeNull();
    expect(registry.getCurrentPageId()).toBeNull();
  });

  it('binds aliases by index and reports stale aliases in current tab info', () => {
    const registry = new TabRegistry<object>();
    const pageA = {};
    const pageB = {};

    registry.reconcilePages(
      [pageA, pageB],
      [
        { index: 0, url: withPath(TEST_URLS.root, 'a'), title: 'A' },
        { index: 1, url: withPath(TEST_URLS.root, 'b'), title: 'B' },
      ],
    );

    const boundPageId = registry.bindAliasByIndex('active', 1);
    expect(boundPageId).toBeTruthy();
    expect(registry.setCurrentByIndex(1)?.pageId).toBe(boundPageId);

    registry.reconcilePages(
      [pageA],
      [{ index: 0, url: withPath(TEST_URLS.root, 'a'), title: 'A' }],
    );

    const info = registry.getCurrentTabInfo('chrome');
    expect(info.currentPageId).toBeNull();
    expect(info.aliases).toContainEqual({
      alias: 'active',
      pageId: boundPageId!,
      index: 1,
      stale: true,
    });
    expect(info.staleAliases).toContain('active');
  });

  it('stores shared context and clears all registry state on reset', () => {
    const registry = new TabRegistry<object>();
    const page = {};
    const pageId = registry.registerPage(page, {
      index: 0,
      url: TEST_URLS.root,
      title: 'Example',
    });

    registry.bindAlias('main', pageId);
    registry.setCurrentPageId(pageId);
    registry.setSharedContext('token', 'abc');

    expect(registry.getSharedContext('token')).toEqual({ value: 'abc', found: true });
    expect(registry.getSharedContextMap()).toEqual({ token: 'abc' });

    registry.clear();

    expect(registry.listAllTabs()).toEqual([]);
    expect(registry.getCurrentPageId()).toBeNull();
    expect(registry.getSharedContext('token')).toEqual({ value: null, found: false });
  });

  it('drops the previous title while navigating and retries a failed title read', async () => {
    const registry = new TabRegistry();
    const page = {
      url: () => TEST_URLS.b,
      title: vi.fn(async () => 'B').mockRejectedValueOnce(new Error('Context destroyed')),
    };
    const pageId = registry.registerPage(page, { index: 1, url: TEST_URLS.a, title: 'A' });
    registry.setCurrentPageId(pageId);

    await registry.refreshCurrentPageMeta();
    expect(registry.getContextMeta()).toEqual({ pageId, tabIndex: 1, url: TEST_URLS.b, title: '' });
    await registry.refreshCurrentPageMeta();
    expect(registry.getContextMeta().title).toBe('B');
  });

  it('preserves live title during navigation until the async route title updates', async () => {
    const registry = new TabRegistry();
    const page = {
      url: () => TEST_URLS.b,
      title: vi
        .fn(async () => 'A')
        .mockResolvedValueOnce('A')
        .mockResolvedValueOnce('B'),
    };
    const pageId = registry.registerPage(page, { index: 0, url: TEST_URLS.a, title: 'A' });
    registry.setCurrentPageId(pageId);

    await registry.refreshCurrentPageMeta();
    expect(registry.getContextMeta()).toEqual({
      pageId,
      tabIndex: 0,
      url: TEST_URLS.b,
      title: 'A',
    });
    await registry.refreshCurrentPageMeta();
    expect(registry.getContextMeta().title).toBe('B');
  });

  it('preserves the page title on SPA route changes where document.title does not change', async () => {
    const registry = new TabRegistry();
    let currentUrl = TEST_URLS.a;
    const page = {
      url: () => currentUrl,
      title: vi.fn(async () => 'Console SPA'),
    };
    const pageId = registry.registerPage(page, {
      index: 0,
      url: currentUrl,
      title: 'Console SPA',
    });
    registry.setCurrentPageId(pageId);

    currentUrl = TEST_URLS.b;
    await registry.refreshCurrentPageMeta();

    expect(registry.getContextMeta()).toEqual({
      pageId,
      tabIndex: 0,
      url: TEST_URLS.b,
      title: 'Console SPA',
    });
  });

  it('does not overwrite tab metadata if the entry becomes stale while reading the title', async () => {
    const registry = new TabRegistry();
    const pendingTitle = Promise.withResolvers<string>();
    const pageA = {
      url: () => TEST_URLS.b,
      title: () => pendingTitle.promise,
    };
    const pageB = {
      url: () => TEST_URLS.c,
      title: async () => 'Other',
    };
    const pageAId = registry.registerPage(pageA, { index: 0, url: TEST_URLS.a, title: 'A' });
    registry.setCurrentPageId(pageAId);

    const refreshPromise = registry.refreshCurrentPageMeta();
    // Mark pageA stale via reconcilePages while readPageTitle is awaiting
    registry.reconcilePages([pageB], [{ index: 0, url: TEST_URLS.c, title: 'Other' }]);
    pendingTitle.resolve('Late Title');
    await refreshPromise;

    expect(registry.getTabById(pageAId)?.stale).toBe(true);
    expect(registry.getTabById(pageAId)?.title).toBe('');
  });

  it('keeps the latest URL when navigation completes during the title read', async () => {
    const registry = new TabRegistry();
    const pending = Promise.withResolvers<string>();
    let currentUrl = TEST_URLS.b;
    const page = { url: () => currentUrl, title: () => pending.promise };
    const pageId = registry.registerPage(page, { index: 0, url: TEST_URLS.a, title: 'A' });
    registry.setCurrentPageId(pageId);

    const refresh = registry.refreshCurrentPageMeta();
    currentUrl = TEST_URLS.c;
    pending.resolve('B');
    await refresh;

    expect(registry.getContextMeta()).toEqual({
      pageId,
      tabIndex: 0,
      url: TEST_URLS.c,
      title: '',
    });
  });

  it('does not start another title read while a timed-out read is still pending', async () => {
    vi.useFakeTimers();
    try {
      const registry = new TabRegistry();
      const pending = Promise.withResolvers<string>();
      const page = { url: () => TEST_URLS.b, title: vi.fn(() => pending.promise) };
      const pageId = registry.registerPage(page, { index: 0, url: TEST_URLS.a, title: 'A' });
      registry.setCurrentPageId(pageId);

      const first = registry.refreshCurrentPageMeta();
      await vi.advanceTimersByTimeAsync(500);
      await first;
      expect(registry.getContextMeta().title).toBe('');
      expect(page.title).toHaveBeenCalledTimes(1);

      const blocked = registry.refreshCurrentPageMeta();
      await blocked;
      expect(page.title).toHaveBeenCalledTimes(1);

      pending.resolve('B');
      await pending.promise;
      await registry.refreshCurrentPageMeta();
      expect(registry.getContextMeta().title).toBe('B');
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds title lookup and ignores late results after another navigation', async () => {
    vi.useFakeTimers();
    try {
      const registry = new TabRegistry();
      const pending = Promise.withResolvers<string>();
      const page = { url: () => TEST_URLS.b, title: () => pending.promise };
      const pageId = registry.registerPage(page, { index: 0, url: TEST_URLS.a, title: 'A' });
      registry.setCurrentPageId(pageId);
      const refresh = registry.refreshCurrentPageMeta();
      await vi.advanceTimersByTimeAsync(500);
      await refresh;
      expect(registry.getContextMeta().title).toBe('');
      registry.upsertPage(page, { url: TEST_URLS.root, title: 'Home' });
      pending.resolve('B');
      await pending.promise;
      expect(registry.getContextMeta().title).toBe('Home');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes the title even when the page URL is unchanged', async () => {
    const registry = new TabRegistry();
    const page = { url: () => TEST_URLS.a, title: vi.fn(async () => 'Updated') };
    const pageId = registry.registerPage(page, { index: 0, url: TEST_URLS.a, title: 'Initial' });
    registry.setCurrentPageId(pageId);

    await registry.refreshCurrentPageMeta();
    expect(registry.getContextMeta()).toEqual({
      pageId,
      tabIndex: 0,
      url: TEST_URLS.a,
      title: 'Updated',
    });
  });

  it('clears cached metadata when the current page URL cannot be read', async () => {
    const registry = new TabRegistry();
    const page = {
      url: vi.fn(() => {
        throw new Error('Target closed');
      }),
      title: vi.fn(async () => 'Old'),
    };
    const pageId = registry.registerPage(page, { index: 0, url: TEST_URLS.a, title: 'Old' });
    registry.setCurrentPageId(pageId);

    await registry.refreshCurrentPageMeta();
    expect(registry.getContextMeta()).toEqual({
      pageId,
      tabIndex: 0,
      url: '',
      title: '',
    });
  });

  it('upserts current page metadata without changing the stable page id', () => {
    const registry = new TabRegistry<object>();
    const page = {};
    const pageId = registry.registerPage(page, {
      index: 2,
      url: withPath(TEST_URLS.root, 'old'),
      title: 'Old',
    });
    registry.setCurrentPageId(pageId);

    const updatedId = registry.upsertPage(page, {
      url: withPath(TEST_URLS.root, 'new'),
      title: 'New',
    });

    expect(updatedId).toBe(pageId);
    expect(registry.getContextMeta()).toEqual({
      url: withPath(TEST_URLS.root, 'new'),
      title: 'New',
      tabIndex: 2,
      pageId,
    });
  });

  it('snapshots caller metadata when first registering and updating a tab', () => {
    const registry = new TabRegistry<object>();
    const page = {};
    const meta = { index: 0, url: TEST_URLS.root, title: 'First' };
    const id = registry.registerPage(page, meta);
    for (const title of ['Second', 'Third']) {
      const revision = registry.getRevision();
      const previous = meta.title;
      meta.title = title;
      expect(registry.getTabById(id)?.title).toBe(previous);
      registry.registerPage(page, meta);
      expect(registry.getTabById(id)?.title).toBe(title);
      expect(registry.getRevision()).toBeGreaterThan(revision);
    }
  });

  it('exposes a monotonic revision and leaves it stable for identical metadata', () => {
    const registry = new TabRegistry<object>();
    const page = {};
    const initialRevision = registry.getRevision();
    const meta = { index: 0, url: TEST_URLS.root, title: 'Example' };
    const pageId = registry.registerPage(page, meta);
    const registeredRevision = registry.getRevision();

    expect(registeredRevision).toBeGreaterThan(initialRevision);
    registry.registerPage(page, meta);
    expect(registry.getRevision()).toBe(registeredRevision);

    registry.setCurrentPageId(pageId);
    expect(registry.getRevision()).toBeGreaterThan(registeredRevision);
    expect(registry.getCurrentTabInfo('chrome').revision).toBe(registry.getRevision());

    registry.clear();
    expect(registry.getRevision()).toBeGreaterThan(registeredRevision);
  });
});
