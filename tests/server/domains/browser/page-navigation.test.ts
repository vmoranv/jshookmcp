import { parseJson } from '@tests/server/domains/shared/mock-factories';
import type { BrowserStatusResponse } from '@tests/shared/common-test-types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PageNavigationHandlers } from '@server/domains/browser/handlers/page-navigation';
import { TabRegistry } from '@modules/browser/TabRegistry';
import { buildTestUrl } from '@tests/shared/test-urls';

describe('PageNavigationHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not claim captcha_detected for chrome navigation without running detection', async () => {
    const activePage = {};
    const tabRegistry = new TabRegistry<object>();
    const pageId = tabRegistry.registerPage(activePage, {
      index: 0,
      url: buildTestUrl('before', { suffix: 'example', path: '/' }),
      title: 'Before',
    });

    const pageController = {
      navigate: vi.fn(async () => ({
        url: buildTestUrl('target', { suffix: 'example', path: '/' }),
        title: 'Target',
        loadTime: 12,
      })),
      getPage: vi.fn(async () => activePage),
      getURL: vi.fn(async () => buildTestUrl('target', { suffix: 'example', path: '/' })),
      getTitle: vi.fn(async () => 'Target'),
    } as any;

    const consoleMonitor = {
      enable: vi.fn(async () => {}),
      isNetworkEnabled: vi.fn(() => false),
      setPlaywrightPage: vi.fn(),
    } as any;

    const handlers = new PageNavigationHandlers({
      pageController,
      consoleMonitor,
      getActiveDriver: () => 'chrome',
      getCamoufoxPage: async () => null,
      getTabRegistry: () => tabRegistry,
    });

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handlePageNavigate({
        url: buildTestUrl('target', { suffix: 'example', path: '/' }),
      }),
    );

    expect(body.success).toBe(true);
    expect(body.url).toBe(buildTestUrl('target', { suffix: 'example', path: '/' }));
    expect(body).not.toHaveProperty('captcha_detected');
    expect(tabRegistry.getContextMeta()).toEqual({
      url: buildTestUrl('target', { suffix: 'example', path: '/' }),
      title: 'Target',
      tabIndex: 0,
      pageId,
    });
  });

  it('does not claim captcha_detected for camoufox navigation without running detection', async () => {
    const pageHandle = {};
    const tabRegistry = new TabRegistry<object>();
    const pageId = tabRegistry.registerPage(pageHandle, {
      index: 1,
      url: buildTestUrl('before', { suffix: 'example', path: 'camoufox' }),
      title: 'Before Camoufox',
    });

    const page = {
      goto: vi.fn(async () => {}),
      url: vi.fn(() => buildTestUrl('target', { suffix: 'example', path: '/' })),
      title: vi.fn(async () => 'Camoufox Target'),
    };

    const consoleMonitor = {
      enable: vi.fn(async () => {}),
      isNetworkEnabled: vi.fn(() => false),
      setPlaywrightPage: vi.fn(),
    } as any;

    const handlers = new PageNavigationHandlers({
      pageController: {} as any,
      consoleMonitor,
      getActiveDriver: () => 'camoufox',
      getCamoufoxPage: async () => Object.assign(pageHandle, page),
      getTabRegistry: () => tabRegistry,
    });

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handlePageNavigate({
        url: buildTestUrl('target', { suffix: 'example', path: '/' }),
      }),
    );

    expect(body.success).toBe(true);
    expect(body.driver).toBe('camoufox');
    expect(body.url).toBe(buildTestUrl('target', { suffix: 'example', path: '/' }));
    expect(body).not.toHaveProperty('captcha_detected');
    expect(tabRegistry.getContextMeta()).toEqual({
      url: buildTestUrl('target', { suffix: 'example', path: '/' }),
      title: 'Camoufox Target',
      tabIndex: 1,
      pageId,
    });
  });

  it('refreshes camoufox tab context even when title is empty', async () => {
    const pageHandle = {};
    const tabRegistry = new TabRegistry<object>();
    const pageId = tabRegistry.registerPage(pageHandle, {
      index: 3,
      url: buildTestUrl('before', { suffix: 'example', path: 'empty-title' }),
      title: 'Before Empty',
    });

    const page = {
      goto: vi.fn(async () => {}),
      url: vi.fn(() => buildTestUrl('target', { suffix: 'example', path: 'blank' })),
      title: vi.fn(async () => ''),
    };

    const consoleMonitor = {
      enable: vi.fn(async () => {}),
      isNetworkEnabled: vi.fn(() => false),
      setPlaywrightPage: vi.fn(),
    } as any;

    const handlers = new PageNavigationHandlers({
      pageController: {} as any,
      consoleMonitor,
      getActiveDriver: () => 'camoufox',
      getCamoufoxPage: async () => Object.assign(pageHandle, page),
      getTabRegistry: () => tabRegistry,
    });

    await handlers.handlePageNavigate({
      url: buildTestUrl('target', { suffix: 'example', path: 'blank' }),
    });

    expect(tabRegistry.getContextMeta()).toEqual({
      url: buildTestUrl('target', { suffix: 'example', path: 'blank' }),
      title: '',
      tabIndex: 3,
      pageId,
    });
  });
});

describe('PageNavigationHandlers — navigation types and one-shot options', () => {
  function createPageController(overrides: Record<string, unknown> = {}) {
    return {
      navigate: vi.fn(async () => ({
        url: buildTestUrl('target', { suffix: 'example', path: '/' }),
        title: 'Target',
        loadTime: 1,
      })),
      reload: vi.fn(async () => {}),
      goBack: vi.fn(async () => {}),
      goForward: vi.fn(async () => {}),
      getPage: vi.fn(async () => ({})),
      getURL: vi.fn(async () => buildTestUrl('target', { suffix: 'example', path: '/' })),
      getTitle: vi.fn(async () => 'Target'),
      addScriptToPageEvaluateOnNewDocument: vi.fn(async () => ({ identifier: 'script-1' })),
      removeScriptFromPageEvaluateOnNewDocument: vi.fn(async () => true),
      ...overrides,
    } as any;
  }

  function createHandlers(pageController: any, page: any = null) {
    const consoleMonitor = {
      enable: vi.fn(async () => {}),
      isNetworkEnabled: vi.fn(() => false),
      setPlaywrightPage: vi.fn(),
    } as any;
    return new PageNavigationHandlers({
      pageController,
      consoleMonitor,
      getActiveDriver: () => 'chrome',
      getCamoufoxPage: async () => page,
    });
  }

  it('navigates back without a url and forwards the timeout', async () => {
    const pageController = createPageController();
    const handlers = createHandlers(pageController);

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handlePageNavigate({ type: 'back', timeout: 5000 }),
    );

    expect(body.success).toBe(true);
    expect(body.type).toBe('back');
    expect(pageController.goBack).toHaveBeenCalledWith(5000);
    expect(pageController.navigate).not.toHaveBeenCalled();
  });

  it('navigates forward with the default history timeout', async () => {
    const pageController = createPageController();
    const handlers = createHandlers(pageController);

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handlePageNavigate({ type: 'forward' }),
    );

    expect(body.success).toBe(true);
    expect(body.type).toBe('forward');
    expect(pageController.goForward).toHaveBeenCalledWith(10000);
  });

  it('reloads with ignoreCache forwarded to the page controller', async () => {
    const pageController = createPageController();
    const handlers = createHandlers(pageController);

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handlePageNavigate({
        type: 'reload',
        ignoreCache: true,
        waitUntil: 'load',
        timeout: 1234,
      }),
    );

    expect(body.success).toBe(true);
    expect(body.type).toBe('reload');
    expect(pageController.reload).toHaveBeenCalledWith({
      waitUntil: 'load',
      timeout: 1234,
      ignoreCache: true,
    });
  });

  it('rejects type=url without a url', async () => {
    const handlers = createHandlers(createPageController());

    const body = parseJson<BrowserStatusResponse>(await handlers.handlePageNavigate({}));

    expect(body.success).toBe(false);
    expect(body.error).toContain('url is required');
    expect(body.code).toBe('VALIDATION');
  });

  it('registers initScript before navigating and removes it afterwards', async () => {
    const pageController = createPageController();
    const handlers = createHandlers(pageController);

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handlePageNavigate({
        type: 'url',
        url: buildTestUrl('target', { suffix: 'example', path: '/' }),
        initScript: 'window.__injected = true;',
      }),
    );

    expect(body.success).toBe(true);
    const addCall = pageController.addScriptToPageEvaluateOnNewDocument.mock.calls[0];
    expect(addCall[0]).toBe('window.__injected = true;');
    expect(addCall[1].id).toMatch(/^page_navigate_init_/);
    expect(pageController.removeScriptFromPageEvaluateOnNewDocument).toHaveBeenCalledWith(
      addCall[1].id,
      'script-1',
    );
    expect(
      pageController.addScriptToPageEvaluateOnNewDocument.mock.invocationCallOrder[0],
    ).toBeLessThan(pageController.navigate.mock.invocationCallOrder[0]!);
    expect(pageController.navigate.mock.invocationCallOrder[0]).toBeLessThan(
      pageController.removeScriptFromPageEvaluateOnNewDocument.mock.invocationCallOrder[0]!,
    );
    expect(body.initScript).toEqual({
      id: addCall[1].id,
      identifier: 'script-1',
      removed: true,
    });
  });

  it('removes initScript even when navigation fails', async () => {
    const pageController = createPageController({
      navigate: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    const handlers = createHandlers(pageController);

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handlePageNavigate({
        type: 'url',
        url: buildTestUrl('target', { suffix: 'example', path: '/' }),
        initScript: 'window.__injected = true;',
      }),
    );

    expect(body.success).toBe(false);
    expect(body.error).toBe('boom');
    expect(body.code).toBe('RUNTIME');
    expect(pageController.removeScriptFromPageEvaluateOnNewDocument).toHaveBeenCalledWith(
      expect.stringMatching(/^page_navigate_init_/),
      'script-1',
    );
  });

  it('accepts beforeunload dialogs by default and detaches an unused listener', async () => {
    let dialogHandler: ((dialog: unknown) => void) | undefined;
    const page = {
      once: vi.fn((event: string, handler: (dialog: unknown) => void) => {
        expect(event).toBe('dialog');
        dialogHandler = handler;
      }),
      off: vi.fn(),
    };
    const pageController = createPageController({
      getPage: vi.fn(async () => page),
    });
    const handlers = createHandlers(pageController);

    await handlers.handlePageNavigate({
      type: 'reload',
      url: buildTestUrl('target', { suffix: 'example', path: '/' }),
    });

    expect(dialogHandler).toBeTypeOf('function');
    const accept = vi.fn(async () => {});
    const dismiss = vi.fn(async () => {});
    dialogHandler!({ accept, dismiss });
    expect(accept).toHaveBeenCalledOnce();
    expect(dismiss).not.toHaveBeenCalled();

    // Listener is one-shot but must be detached when no dialog fired.
    expect(page.off).toHaveBeenCalledWith('dialog', dialogHandler);
  });

  it('declines beforeunload dialogs when handleBeforeUnload=decline', async () => {
    let dialogHandler: ((dialog: unknown) => void) | undefined;
    const page = {
      once: vi.fn((_event: string, handler: (dialog: unknown) => void) => {
        dialogHandler = handler;
      }),
      off: vi.fn(),
    };
    const pageController = createPageController({
      getPage: vi.fn(async () => page),
    });
    const handlers = createHandlers(pageController);

    const body = parseJson<BrowserStatusResponse>(
      await handlers.handlePageNavigate({
        type: 'back',
        handleBeforeUnload: 'decline',
      }),
    );

    expect(body.success).toBe(true);
    const accept = vi.fn(async () => {});
    const dismiss = vi.fn(async () => {});
    dialogHandler!({ accept, dismiss });
    expect(dismiss).toHaveBeenCalledOnce();
    expect(accept).not.toHaveBeenCalled();
  });
});
