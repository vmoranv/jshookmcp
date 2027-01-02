import { parseJson } from '@tests/server/domains/shared/mock-factories';
import type { BrowserStatusResponse } from '@tests/shared/common-test-types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TabWorkflowHandlers } from '@server/domains/browser/handlers/tab-workflow';
import { buildTestUrl } from '@tests/shared/test-urls';

function createPage(overrides: Record<string, unknown> = {}) {
  return {
    goto: vi.fn(async () => {}),
    waitForSelector: vi.fn(async () => {}),
    evaluate: vi.fn(async () => ''),
    url: vi.fn(() => buildTestUrl('example', { suffix: 'test', path: '/' })),
    title: vi.fn(async () => 'Example'),
    ...overrides,
  } as any;
}

describe('TabWorkflowHandlers', () => {
  let activeDriver: 'chrome' | 'camoufox';
  let camoufoxPage: any;
  let pageController: { getBrowser: ReturnType<typeof vi.fn> };
  let registry: Record<string, any>;
  let handlers: TabWorkflowHandlers;

  beforeEach(() => {
    vi.clearAllMocks();
    activeDriver = 'chrome';
    camoufoxPage = null;
    pageController = {
      getBrowser: vi.fn(async () => null),
    };
    registry = {
      getCurrentTabInfo: vi.fn(() => ({
        aliases: [],
        staleAliases: [],
        currentPageId: null,
        currentIndex: null,
        url: null,
        title: null,
      })),
      getSharedContextMap: vi.fn(() => ({})),
      clear: vi.fn(),
      bindAliasByIndex: vi.fn(),
      reconcilePages: vi.fn(),
      registerPage: vi.fn(),
      bindAlias: vi.fn(),
      resolveAlias: vi.fn(),
      getPageById: vi.fn(),
      setSharedContext: vi.fn(),
      getSharedContext: vi.fn(() => ({ value: null, found: false })),
    };
    handlers = new TabWorkflowHandlers({
      getActiveDriver: () => activeDriver,
      getCamoufoxPage: async () => camoufoxPage,
      getPageController: () => pageController,
      getTabRegistry: () => registry as any,
    });
  });

  it('returns an error for unknown actions', async () => {
    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({ action: 'not-real' }),
    );

    expect(body.success).toBe(false);
    expect(body.error).toContain('Unknown action');
  });

  it('returns registry state for the list action', async () => {
    registry.getCurrentTabInfo.mockReturnValueOnce({
      aliases: [{ alias: 'main', pageId: 'tab-1', index: 0, stale: false }],
      staleAliases: [],
      currentPageId: 'tab-1',
      currentIndex: 0,
      url: buildTestUrl('app', { suffix: 'test', path: '/' }),
      title: 'App',
    });
    registry.getSharedContextMap.mockReturnValueOnce({ token: 'abc' });

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({ action: 'list' }),
    );

    expect(registry.getCurrentTabInfo).toHaveBeenCalledWith('chrome');
    expect(body.success).toBe(true);
    expect(body.aliases).toEqual([{ alias: 'main', pageId: 'tab-1', index: 0, stale: false }]);
    expect(body.context).toEqual({ token: 'abc' });
  });

  it('clears shared state for the clear action', async () => {
    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({ action: 'clear' }),
    );

    expect(registry.clear).toHaveBeenCalledOnce();
    expect(body.success).toBe(true);
    expect(body.cleared).toBe(true);
  });

  it('reconciles chrome pages before binding an alias by index', async () => {
    const pageA = createPage({
      url: vi.fn(() => buildTestUrl('a', { suffix: 'test', path: '/' })),
      title: vi.fn(async () => 'A'),
    });
    const pageB = createPage({
      url: vi.fn(() => buildTestUrl('b', { suffix: 'test', path: '/' })),
      title: vi.fn(async () => 'B'),
    });
    const browser = {
      newPage: vi.fn(),
      pages: vi.fn(async () => [pageA, pageB]),
    };
    pageController.getBrowser.mockResolvedValueOnce(browser);
    registry.bindAliasByIndex.mockReturnValueOnce('tab-2');

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'alias_bind',
        alias: 'inbox',
        index: '1',
      }),
    );

    expect(browser.pages).toHaveBeenCalledOnce();
    expect(registry.reconcilePages).toHaveBeenCalledWith(
      [pageA, pageB],
      [
        { index: 0, url: buildTestUrl('a', { suffix: 'test', path: '/' }), title: 'A' },
        { index: 1, url: buildTestUrl('b', { suffix: 'test', path: '/' }), title: 'B' },
      ],
    );
    expect(registry.bindAliasByIndex).toHaveBeenCalledWith('inbox', 1);
    expect(body.success).toBe(true);
    expect(body.bound).toEqual({
      alias: 'inbox',
      index: 1,
      pageId: 'tab-2',
    });
  });

  it('opens a new camoufox tab and binds the alias', async () => {
    activeDriver = 'camoufox';
    const newPage = createPage({
      url: vi.fn(() => buildTestUrl('mail', { suffix: 'test', path: '/' })),
      title: vi.fn(async () => 'Inbox'),
    });
    const context = {
      newPage: vi.fn(async () => newPage),
      pages: vi.fn(() => [currentPage, newPage]),
    };
    const currentPage: any = createPage({
      context: vi.fn(() => context),
    });
    camoufoxPage = currentPage;
    registry.registerPage.mockReturnValueOnce('tab-9');

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'alias_open',
        alias: 'mail',
        url: buildTestUrl('mail', { suffix: 'test', path: '/' }),
      }),
    );

    expect(context.newPage).toHaveBeenCalledOnce();
    expect(newPage.goto).toHaveBeenCalledWith(buildTestUrl('mail', { suffix: 'test', path: '/' }), {
      waitUntil: 'domcontentloaded',
    });
    expect(registry.registerPage).toHaveBeenCalledWith(newPage, {
      index: 1,
      url: buildTestUrl('mail', { suffix: 'test', path: '/' }),
      title: 'Inbox',
    });
    expect(registry.bindAlias).toHaveBeenCalledWith('mail', 'tab-9');
    expect(body.success).toBe(true);
    expect(body.pageId).toBe('tab-9');
  });

  it('navigates the page resolved from an alias', async () => {
    const page = createPage({
      url: vi.fn(() => buildTestUrl('next', { suffix: 'test', path: '/' })),
    });
    registry.resolveAlias.mockReturnValueOnce('tab-4');
    registry.getPageById.mockReturnValueOnce(page);

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'navigate',
        alias: 'mail',
        url: buildTestUrl('next', { suffix: 'test', path: '/' }),
      }),
    );

    expect(page.goto).toHaveBeenCalledWith(buildTestUrl('next', { suffix: 'test', path: '/' }), {
      waitUntil: 'domcontentloaded',
    });
    expect(body.success).toBe(true);
    expect(body.currentUrl).toBe(buildTestUrl('next', { suffix: 'test', path: '/' }));
  });

  it('waits for a selector with the default timeout', async () => {
    const page = createPage();
    registry.resolveAlias.mockReturnValueOnce('tab-1');
    registry.getPageById.mockReturnValueOnce(page);

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'wait_for',
        alias: 'verify',
        selector: '#otp',
      }),
    );

    expect(page.waitForSelector).toHaveBeenCalledWith('#otp', {
      timeout: 10000,
    });
    expect(body.success).toBe(true);
    expect(body.found).toBe(true);
  });

  it('stores and retrieves values in shared context', async () => {
    let body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'context_set',
        key: 'token',
        value: 'abc',
      }),
    );

    expect(registry.setSharedContext).toHaveBeenCalledWith('token', 'abc');
    expect(body.success).toBe(true);
    expect(body.set).toEqual({ key: 'token', value: 'abc' });

    registry.getSharedContext.mockReturnValueOnce({ value: 'abc', found: true });

    body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'context_get',
        key: 'token',
      }),
    );

    expect(body.success).toBe(true);
    expect(body.value).toBe('abc');
    expect(body.found).toBe(true);
  });

  it('transfers evaluated data from a tab into shared context', async () => {
    const page = createPage({
      evaluate: vi.fn(async () => 'otp-123'),
    });
    registry.resolveAlias.mockReturnValueOnce('tab-8');
    registry.getPageById.mockReturnValueOnce(page);

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'transfer',
        fromAlias: 'mail',
        key: 'otp',
        expression: 'window.__otp',
      }),
    );

    expect(page.evaluate).toHaveBeenCalledWith('window.__otp');
    expect(registry.setSharedContext).toHaveBeenCalledWith('otp', 'otp-123');
    expect(body.success).toBe(true);
    expect(body.transferred).toEqual({
      fromAlias: 'mail',
      key: 'otp',
      value: 'otp-123',
    });
  });
});

describe('TabWorkflowHandlers — action=open without alias', () => {
  let activeDriver: 'chrome' | 'camoufox';
  let camoufoxPage: any;
  let pageController: any;
  let registry: Record<string, any>;
  let handlers: TabWorkflowHandlers;

  beforeEach(() => {
    vi.clearAllMocks();
    activeDriver = 'chrome';
    camoufoxPage = null;
    pageController = {
      getBrowser: vi.fn(async () => null),
      selectPage: vi.fn(async () => {}),
    };
    registry = {
      getCurrentTabInfo: vi.fn(),
      getSharedContextMap: vi.fn(() => ({})),
      clear: vi.fn(),
      bindAliasByIndex: vi.fn(),
      reconcilePages: vi.fn(),
      registerPage: vi.fn(),
      bindAlias: vi.fn(),
      setCurrentByIndex: vi.fn(),
      resolveAlias: vi.fn(),
      getPageById: vi.fn(),
      setSharedContext: vi.fn(),
      getSharedContext: vi.fn(),
    };
    handlers = new TabWorkflowHandlers({
      getActiveDriver: () => activeDriver,
      getCamoufoxPage: async () => camoufoxPage,
      getPageController: () => pageController,
      getTabRegistry: () => registry as any,
    });
  });

  it('opens a chrome tab in the foreground without an alias', async () => {
    const existingPage = createPage();
    const newPage = createPage({
      bringToFront: vi.fn(async () => {}),
    });
    const browser = {
      newPage: vi.fn(async () => newPage),
      pages: vi.fn(async () => [existingPage, newPage]),
      createBrowserContext: vi.fn(),
    };
    pageController.getBrowser.mockResolvedValueOnce(browser);
    pageController.getSelectedPageHandle = vi.fn(() => ({ index: 1, page: newPage }));
    registry.registerPage.mockReturnValueOnce('tab-open');

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'open',
        url: buildTestUrl('opened', { suffix: 'test', path: '/' }),
      }),
    );

    expect(newPage.goto).toHaveBeenCalledWith(
      buildTestUrl('opened', { suffix: 'test', path: '/' }),
      {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      },
    );
    expect(newPage.bringToFront).toHaveBeenCalledOnce();
    expect(pageController.selectPage).toHaveBeenCalledWith(1);
    expect(registry.setCurrentByIndex).toHaveBeenCalledWith(1);
    expect(registry.registerPage).toHaveBeenCalledWith(newPage, {
      index: 1,
      url: buildTestUrl('example', { suffix: 'test', path: '/' }),
      title: 'Example',
    });
    expect(registry.bindAlias).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      success: true,
      action: 'open',
      index: 1,
      pageId: 'tab-open',
      isolatedContext: false,
      selected: true,
      selectionVerified: true,
      selectedPageIndex: 1,
    });
  });

  it('reports an unverified foreground selection when the cached handle points elsewhere', async () => {
    const existingPage = createPage();
    const newPage = createPage({
      bringToFront: vi.fn(async () => {}),
    });
    const browser = {
      newPage: vi.fn(async () => newPage),
      pages: vi.fn(async () => [existingPage, newPage]),
    };
    pageController.getBrowser.mockResolvedValueOnce(browser);
    pageController.getSelectedPageHandle = vi.fn(() => ({ index: 0, page: existingPage }));
    registry.registerPage.mockReturnValueOnce('tab-mismatch');

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({ action: 'open', background: false }),
    );

    expect(body.success).toBe(true);
    expect(body.selected).toBe(true);
    expect(body.selectionVerified).toBe(false);
    expect(body.selectedPageIndex).toBe(0);
  });

  it('opens a background tab without focusing or selecting it', async () => {
    const newPage = createPage();
    const browser = {
      newPage: vi.fn(async () => newPage),
      pages: vi.fn(async () => [newPage]),
    };
    pageController.getBrowser.mockResolvedValueOnce(browser);
    registry.registerPage.mockReturnValueOnce('tab-bg');

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'open',
        url: buildTestUrl('background', { suffix: 'test', path: '/' }),
        background: true,
      }),
    );

    expect(newPage.bringToFront).toBeUndefined();
    expect(pageController.selectPage).not.toHaveBeenCalled();
    expect(registry.setCurrentByIndex).not.toHaveBeenCalled();
    expect(body.selected).toBe(false);
    expect(body.isolatedContext).toBe(false);
  });

  it('opens about:blank without navigating by default', async () => {
    const newPage = createPage({
      url: vi.fn(() => 'about:blank'),
      title: vi.fn(async () => ''),
    });
    const browser = {
      newPage: vi.fn(async () => newPage),
      pages: vi.fn(async () => [newPage]),
    };
    pageController.getBrowser.mockResolvedValueOnce(browser);
    registry.registerPage.mockReturnValueOnce('tab-blank');

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({ action: 'open', background: true }),
    );

    expect(newPage.goto).not.toHaveBeenCalled();
    expect(body.url).toBe('about:blank');
    expect(body.title).toBe('');
  });

  it('opens an isolated browser context tab', async () => {
    const newPage = createPage();
    const context = { newPage: vi.fn(async () => newPage) };
    const browser = {
      newPage: vi.fn(),
      pages: vi.fn(async () => [newPage]),
      createBrowserContext: vi.fn(async () => context),
    };
    pageController.getBrowser.mockResolvedValueOnce(browser);
    registry.registerPage.mockReturnValueOnce('tab-iso');

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'open',
        url: buildTestUrl('isolated', { suffix: 'test', path: '/' }),
        isolatedContext: true,
        background: true,
      }),
    );

    expect(browser.createBrowserContext).toHaveBeenCalledOnce();
    expect(context.newPage).toHaveBeenCalledOnce();
    expect(browser.newPage).not.toHaveBeenCalled();
    expect(body.isolatedContext).toBe(true);
    expect(body.pageId).toBe('tab-iso');
  });

  it('reuses a named isolated context for tabs opened with the same name', async () => {
    const firstPage = createPage();
    const secondPage = createPage();
    const context = {
      newPage: vi.fn().mockResolvedValueOnce(firstPage).mockResolvedValueOnce(secondPage),
    };
    const browser = {
      newPage: vi.fn(),
      pages: vi.fn(async () => [firstPage, secondPage]),
      createBrowserContext: vi.fn(async () => context),
    };
    pageController.getBrowser.mockResolvedValue(browser);
    registry.registerPage.mockReturnValueOnce('tab-named-1').mockReturnValueOnce('tab-named-2');

    const first = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'open',
        url: buildTestUrl('named-one', { suffix: 'test', path: '/' }),
        isolatedContext: 'tab-workflow-shared',
        background: true,
      }),
    );
    const second = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'open',
        url: buildTestUrl('named-two', { suffix: 'test', path: '/' }),
        isolatedContext: 'tab-workflow-shared',
        background: true,
      }),
    );

    expect(browser.createBrowserContext).toHaveBeenCalledOnce();
    expect(context.newPage).toHaveBeenCalledTimes(2);
    expect(browser.newPage).not.toHaveBeenCalled();
    expect(first).toMatchObject({
      success: true,
      isolatedContext: true,
      isolatedContextName: 'tab-workflow-shared',
      isolatedContextReused: false,
    });
    expect(second).toMatchObject({
      success: true,
      isolatedContext: true,
      isolatedContextName: 'tab-workflow-shared',
      isolatedContextReused: true,
    });
  });

  it('creates a fresh anonymous context for each isolatedContext=true call', async () => {
    const firstPage = createPage();
    const secondPage = createPage();
    const firstContext = { newPage: vi.fn(async () => firstPage) };
    const secondContext = { newPage: vi.fn(async () => secondPage) };
    const browser = {
      newPage: vi.fn(),
      pages: vi.fn(async () => [firstPage, secondPage]),
      createBrowserContext: vi
        .fn()
        .mockResolvedValueOnce(firstContext)
        .mockResolvedValueOnce(secondContext),
    };
    pageController.getBrowser.mockResolvedValue(browser);
    registry.registerPage.mockReturnValueOnce('tab-fresh-1').mockReturnValueOnce('tab-fresh-2');

    const first = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'open',
        isolatedContext: true,
        background: true,
      }),
    );
    const second = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'open',
        isolatedContext: true,
        background: true,
      }),
    );

    expect(browser.createBrowserContext).toHaveBeenCalledTimes(2);
    expect(first.isolatedContextName).toBeUndefined();
    expect(second.isolatedContextName).toBeUndefined();
    expect(first.isolatedContextReused).toBe(false);
    expect(second.isolatedContextReused).toBe(false);
  });

  it('rejects named isolated contexts on the camoufox driver', async () => {
    activeDriver = 'camoufox';

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'open',
        isolatedContext: 'shared-on-camoufox',
      }),
    );

    expect(body.success).toBe(false);
    expect(body.error).toContain('Named isolatedContext "shared-on-camoufox"');
    expect(body.error).toContain('Camoufox');
  });

  it('rejects an empty or non-boolean isolatedContext', async () => {
    const empty = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({ action: 'open', isolatedContext: '   ' }),
    );
    const numeric = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({ action: 'open', isolatedContext: 7 }),
    );

    expect(empty.success).toBe(false);
    expect(empty.error).toContain('boolean or a non-empty context name');
    expect(numeric.success).toBe(false);
    expect(numeric.error).toContain('boolean or a non-empty context name');
  });

  it('opens a camoufox tab without aliasing it', async () => {
    activeDriver = 'camoufox';
    const newPage = createPage({
      bringToFront: vi.fn(async () => {}),
    });
    const context = {
      newPage: vi.fn(async () => newPage),
      pages: vi.fn(() => [currentPage, newPage]),
    };
    const currentPage: any = createPage({
      context: vi.fn(() => context),
    });
    camoufoxPage = currentPage;
    registry.registerPage.mockReturnValueOnce('tab-camoufox');

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({
        action: 'open',
        url: buildTestUrl('camoufox-open', { suffix: 'test', path: '/' }),
      }),
    );

    expect(context.newPage).toHaveBeenCalledOnce();
    expect(newPage.goto).toHaveBeenCalledWith(
      buildTestUrl('camoufox-open', { suffix: 'test', path: '/' }),
      { waitUntil: 'domcontentloaded', timeout: 30000 },
    );
    expect(newPage.bringToFront).toHaveBeenCalledOnce();
    expect(registry.bindAlias).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      action: 'open',
      index: 1,
      pageId: 'tab-camoufox',
      isolatedContext: false,
      selected: true,
    });
  });

  it('rejects isolated contexts on camoufox', async () => {
    activeDriver = 'camoufox';
    const context = { newPage: vi.fn(), pages: vi.fn(() => []) };
    camoufoxPage = createPage({ context: vi.fn(() => context) });

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handleTabWorkflow({ action: 'open', isolatedContext: true }),
    );

    expect(body.success).toBe(false);
    expect(body.error).toContain('isolatedContext');
    expect(context.newPage).not.toHaveBeenCalled();
  });
});
