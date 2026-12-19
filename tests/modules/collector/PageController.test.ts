import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@src/utils/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
}));

import { PageController } from '@modules/collector/PageController';
import { TEST_HOSTS, TEST_URLS, buildTestUrl, withPath } from '@tests/shared/test-urls';

type AnyRecord = Record<string, any>;

function withStubbedGlobals<T>(globals: AnyRecord, run: () => Promise<T> | T): Promise<T> | T {
  const previous = new Map<string, PropertyDescriptor | undefined>();

  for (const [key, value] of Object.entries(globals)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }

  const restore = () => {
    for (const [key, descriptor] of previous.entries()) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        delete (globalThis as AnyRecord)[key];
      }
    }
  };

  try {
    const result = run();
    if (result && typeof (result as Promise<T>).then === 'function') {
      return (result as Promise<T>).finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

describe('PageController', () => {
  let page: any;
  let collector: any;
  let controller: PageController;

  beforeEach(() => {
    page = {
      goto: vi.fn().mockResolvedValue(undefined),
      title: vi.fn().mockResolvedValue('Demo'),
      url: vi.fn().mockReturnValue(withPath(TEST_URLS.root, 'final')),
      content: vi.fn().mockResolvedValue('<html></html>'),
      click: vi.fn().mockResolvedValue(undefined),
      type: vi.fn().mockResolvedValue(undefined),
      select: vi.fn().mockResolvedValue(undefined),
      hover: vi.fn().mockResolvedValue(undefined),
      reload: vi.fn().mockResolvedValue(undefined),
      goBack: vi.fn().mockResolvedValue(undefined),
      goForward: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn(),
      waitForSelector: vi.fn().mockResolvedValue(undefined),
      waitForNavigation: vi.fn().mockResolvedValue(undefined),
      waitForNetworkIdle: vi.fn().mockResolvedValue(undefined),
      setViewport: vi.fn().mockResolvedValue(undefined),
      setUserAgent: vi.fn().mockResolvedValue(undefined),
      setCookie: vi.fn().mockResolvedValue(undefined),
      cookies: vi.fn().mockResolvedValue([{ name: 'sid', value: '1' }]),
      deleteCookie: vi.fn().mockResolvedValue(undefined),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('shot')),
      keyboard: {
        press: vi.fn().mockResolvedValue(undefined),
      },
      $: vi.fn().mockResolvedValue(null),
      frames: vi.fn().mockReturnValue([]),
      mainFrame: vi.fn().mockImplementation(() => page),
      removeScriptToEvaluateOnNewDocument: vi.fn().mockResolvedValue(undefined),
      createCDPSession: vi.fn().mockResolvedValue({
        send: vi.fn().mockResolvedValue({ result: { value: 1 } }),
        detach: vi.fn().mockResolvedValue(undefined),
      }),
    };
    collector = {
      getActivePage: vi.fn().mockResolvedValue(page),
      getAttachedTargetSession: vi.fn(() => null),
      isExistingBrowserConnection: vi.fn(() => false),
    };
    controller = new PageController(collector);
  });

  it('navigates with defaults and returns page metadata', async () => {
    const result = await controller.navigate(TEST_URLS.root);

    expect(page.goto).toHaveBeenCalledWith(TEST_URLS.root, {
      waitUntil: 'networkidle2',
      timeout: 30000,
    });
    expect(result.url).toBe(withPath(TEST_URLS.root, 'final'));
    expect(result.title).toBe('Demo');
  });

  it('exposes the underlying browser instance when available', async () => {
    const browser = { newPage: vi.fn() };
    collector.getBrowser = vi.fn(() => browser);

    await expect(controller.getBrowser()).resolves.toBe(browser);
    expect(collector.getBrowser).toHaveBeenCalledOnce();
  });

  it('click uses default click options', async () => {
    await controller.click('#submit');

    expect(page.click).toHaveBeenCalledWith('#submit', {
      button: 'left',
      clickCount: 1,
      delay: undefined,
    });
  });

  it('click forwards offset when provided', async () => {
    await controller.click('#submit', { offset: { x: 12, y: 18 } });

    expect(page.click).toHaveBeenCalledWith('#submit', {
      button: 'left',
      clickCount: 1,
      delay: undefined,
      offset: { x: 12, y: 18 },
    });
  });

  it('waitForSelector returns success payload when element appears', async () => {
    page.evaluate.mockResolvedValue({ tagName: 'button', id: 'submit' });

    const result = await controller.waitForSelector('#submit', 1000);
    expect(result.success).toBe(true);
    expect(result.element?.id).toBe('submit');
  });

  it('waitForSelector returns failure payload on timeout', async () => {
    page.waitForSelector.mockRejectedValue(new Error('timeout'));

    const result = await controller.waitForSelector('#missing', 10);
    expect(result.success).toBe(false);
    expect(result.message).toContain('Timeout waiting for selector');
  });

  it('waitForSelector returns success even when the DOM query returns null', async () => {
    page.evaluate.mockResolvedValue(null);

    const result = await controller.waitForSelector('#missing', 1000);
    expect(result.success).toBe(true);
    expect(result.element).toBeNull();
  });

  it('emulateDevice resolves aliases and applies device settings', async () => {
    const resolved = await controller.emulateDevice('iPhone 13 Pro');

    expect(resolved).toBe('iPhone');
    expect(page.setViewport).toHaveBeenCalled();
    expect(page.setUserAgent).toHaveBeenCalled();
  });

  describe('resolveFrame', () => {
    it('returns the main page if no frame options are provided', async () => {
      // We expose resolveFrame via a cast to any to test the private implementation
      const resolved = await (controller as any).resolveFrame(page);
      expect(resolved).toBe(page);
    });

    it('returns the main page if options are empty', async () => {
      const resolved = await (controller as any).resolveFrame(page, {});
      expect(resolved).toBe(page);
    });

    it('resolves frame by frameUrl', async () => {
      const mockFrame1 = { url: () => buildTestUrl('', { path: 'ad' }) };
      const mockFrame2 = { url: () => buildTestUrl('sandbox', { suffix: 'local', path: 'game' }) };
      page.frames.mockReturnValue([mockFrame1, mockFrame2]);

      const resolved = await (controller as any).resolveFrame(page, { frameUrl: 'sandbox.local' });
      expect(resolved).toBe(mockFrame2);
    });

    it('throws error if frameUrl not found', async () => {
      page.frames.mockReturnValue([{ url: () => buildTestUrl('', { path: 'ad' }) }]);

      await expect((controller as any).resolveFrame(page, { frameUrl: 'missing' })).rejects.toThrow(
        'No frame matching URL substring "missing"',
      );
    });

    it('resolves frame by frameSelector', async () => {
      const mockFrame = { url: () => buildTestUrl('sandbox', { suffix: 'local', path: 'iframe' }) };
      const mockElementHandle = {
        contentFrame: vi.fn().mockResolvedValue(mockFrame),
      };
      page.$.mockResolvedValue(mockElementHandle);

      const resolved = await (controller as any).resolveFrame(page, {
        frameSelector: 'iframe#game',
      });
      expect(page.$).toHaveBeenCalledWith('iframe#game');
      expect(resolved).toBe(mockFrame);
    });

    it('throws error if frameSelector element not found', async () => {
      page.$.mockResolvedValue(null);
      await expect(
        (controller as any).resolveFrame(page, { frameSelector: 'iframe#missing' }),
      ).rejects.toThrow('No element found for iframe selector:');
    });

    it('throws error if element found by frameSelector has no contentFrame', async () => {
      page.$.mockResolvedValue({ contentFrame: vi.fn().mockResolvedValue(null) });
      await expect(
        (controller as any).resolveFrame(page, { frameSelector: 'div#not-an-iframe' }),
      ).rejects.toThrow('exists but has no content frame');
    });
  });

  describe('listFrames', () => {
    const frame = (id: unknown, url: string, parent?: unknown) => ({
      ...(id === undefined ? {} : { _id: id }),
      url: () => url,
      name: () => '',
      parentFrame: () => parent ?? null,
    });

    it('reports the Puppeteer frame id when present', async () => {
      const main = frame('FRAME-A', TEST_URLS.root);
      page.mainFrame.mockReturnValue(main);
      page.frames.mockReturnValue([main]);

      const [only] = await controller.listFrames();

      expect(only?.frameId).toBe('FRAME-A');
      expect(only?.parentFrameId).toBeNull();
    });

    it('falls back to a synthetic id when _id is missing', async () => {
      const main = frame(undefined, TEST_URLS.root);
      const child = frame(undefined, withPath(TEST_URLS.cdn, 'embed'), main);
      page.mainFrame.mockReturnValue(main);
      page.frames.mockReturnValue([main, child]);

      const frames = await controller.listFrames();

      // A URL is not a unique key, so the fallback must not be the URL.
      expect(frames.map((entry) => entry.frameId)).toEqual(['frame-0', 'frame-1']);
      expect(frames[1]?.parentFrameId).toBeNull();
    });

    it('falls back when _id is present but not a usable string', async () => {
      const main = frame(null, TEST_URLS.root);
      const child = frame(42, withPath(TEST_URLS.cdn, 'embed'), main);
      page.mainFrame.mockReturnValue(main);
      page.frames.mockReturnValue([main, child]);

      const frames = await controller.listFrames();

      expect(frames.map((entry) => entry.frameId)).toEqual(['frame-0', 'frame-1']);
    });

    it('links a child to its parent frame id', async () => {
      const main = frame('FRAME-A', TEST_URLS.root);
      const child = frame('FRAME-B', withPath(TEST_URLS.cdn, 'embed'), main);
      page.mainFrame.mockReturnValue(main);
      page.frames.mockReturnValue([main, child]);

      const frames = await controller.listFrames();

      expect(frames[0]?.frameId).toBe('FRAME-A');
      expect(frames[1]?.frameId).toBe('FRAME-B');
      expect(frames[1]?.parentFrameId).toBe('FRAME-A');
      expect(frames[1]?.crossOrigin).toBe(true);
    });
  });

  it('emulateDevice rejects unsupported device names', async () => {
    await expect(controller.emulateDevice('BlackBerry Classic')).rejects.toThrow(
      'Unsupported device',
    );
  });

  it('reuses an existing page preload registration when id and source match', async () => {
    page.evaluate = vi.fn().mockResolvedValue(true);
    page.evaluateOnNewDocument = vi
      .fn()
      .mockResolvedValueOnce({ identifier: 'script-1' })
      .mockResolvedValueOnce({ identifier: 'script-2' });

    const first = await controller.addScriptToPageEvaluateOnNewDocument('window.__probe = 1;', {
      id: 'ai-hook:test',
    });
    const second = await controller.addScriptToPageEvaluateOnNewDocument('window.__probe = 1;', {
      id: 'ai-hook:test',
    });

    expect(first).toEqual({ identifier: 'script-1' });
    expect(second).toEqual({ identifier: 'script-1', reused: true });
    expect(page.evaluateOnNewDocument).toHaveBeenCalledTimes(1);
    expect(page.removeScriptToEvaluateOnNewDocument).not.toHaveBeenCalled();
  });

  it('replaces an existing page preload registration when id matches but source changes', async () => {
    page.evaluate = vi.fn().mockResolvedValue(true);
    page.evaluateOnNewDocument = vi
      .fn()
      .mockResolvedValueOnce({ identifier: 'script-1' })
      .mockResolvedValueOnce({ identifier: 'script-2' });

    await controller.addScriptToPageEvaluateOnNewDocument('window.__probe = 1;', {
      id: 'ai-hook:test',
    });
    const replaced = await controller.addScriptToPageEvaluateOnNewDocument('window.__probe = 2;', {
      id: 'ai-hook:test',
    });

    expect(page.removeScriptToEvaluateOnNewDocument).toHaveBeenCalledWith('script-1');
    expect(page.evaluateOnNewDocument).toHaveBeenCalledTimes(2);
    expect(replaced).toEqual({ identifier: 'script-2' });
  });

  it('removes a page preload registration and drops its registry entry', async () => {
    page.evaluateOnNewDocument = vi.fn().mockResolvedValue({ identifier: 'script-1' });

    await controller.addScriptToPageEvaluateOnNewDocument('window.__probe = 1;', {
      id: 'page_navigate_init_test',
    });
    const removed = await controller.removeScriptFromPageEvaluateOnNewDocument(
      'page_navigate_init_test',
      'script-1',
    );

    expect(removed).toBe(true);
    expect(page.removeScriptToEvaluateOnNewDocument).toHaveBeenCalledWith('script-1');

    // The registry entry is gone, so the same id+source registers a new script
    // instead of being reused (no leak across later navigations).
    await controller.addScriptToPageEvaluateOnNewDocument('window.__probe = 1;', {
      id: 'page_navigate_init_test',
    });
    expect(page.evaluateOnNewDocument).toHaveBeenCalledTimes(2);
  });

  it('reports false when the browser-side preload removal fails', async () => {
    page.removeScriptToEvaluateOnNewDocument = vi
      .fn()
      .mockRejectedValueOnce(new Error('target closed'));

    await expect(
      controller.removeScriptFromPageEvaluateOnNewDocument('missing', 'script-x'),
    ).resolves.toBe(false);
  });

  it('uploadFile throws when file input element is missing', async () => {
    page.$.mockResolvedValue(null);

    await expect(controller.uploadFile('#upload', 'fixtures/a.txt')).rejects.toThrow(
      'File input not found',
    );
  });

  it('uploadFile resolves the frame before querying the input when frameSelector is provided', async () => {
    const uploadFile = vi.fn().mockResolvedValue(undefined);
    const frameContext = {
      $: vi.fn().mockResolvedValue({ uploadFile }),
    };
    page.$ = vi.fn().mockResolvedValue({
      contentFrame: vi.fn().mockResolvedValue(frameContext),
    });

    await controller.uploadFile('#upload', 'fixtures/a.txt', { frameSelector: 'iframe#upload' });

    expect(frameContext.$).toHaveBeenCalledWith('#upload');
    expect(uploadFile).toHaveBeenCalledWith('fixtures/a.txt');
  });

  it('uploadFile forwards multiple files in a single call', async () => {
    const uploadFile = vi.fn().mockResolvedValue(undefined);
    page.$.mockResolvedValue({ uploadFile });

    await controller.uploadFile('#upload', ['fixtures/a.txt', 'fixtures/b.txt']);

    expect(uploadFile).toHaveBeenCalledWith('fixtures/a.txt', 'fixtures/b.txt');
  });

  it('forwards common browser actions and reads page state helpers', async () => {
    page.evaluate.mockResolvedValue(undefined);

    await controller.reload();
    await controller.goBack();
    await controller.goForward();
    await controller.type('#name', 'Alice', { delay: 5 });
    await controller.select('#role', ['admin', 'beta']);
    await controller.hover('#help');
    await controller.scroll({ x: 10, y: 20 });
    await controller.waitForNavigation(1000);
    await controller.waitForNetworkIdle(2000);
    await controller.pressKey('Enter');
    await controller.setCookies([{ name: 'sid', value: 'abc', domain: TEST_HOSTS.root }]);
    await controller.clearCookies();
    await controller.setViewport(1280, 720);

    expect(page.reload).toHaveBeenCalledWith({ waitUntil: 'networkidle2', timeout: 30000 });
    expect(page.goBack).toHaveBeenCalledTimes(1);
    expect(page.goForward).toHaveBeenCalledTimes(1);
    expect(page.type).toHaveBeenCalledWith('#name', 'Alice', { delay: 5 });
    expect(page.select).toHaveBeenCalledWith('#role', 'admin', 'beta');
    expect(page.hover).toHaveBeenCalledWith('#help');
    expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), { x: 10, y: 20 });
    expect(page.waitForNavigation).toHaveBeenCalledWith({
      waitUntil: 'networkidle2',
      timeout: 1000,
    });
    expect(page.waitForNetworkIdle).toHaveBeenCalledWith({ timeout: 2000 });
    expect(page.keyboard.press).toHaveBeenCalledWith('Enter');
    expect(page.setCookie).toHaveBeenCalledWith({
      name: 'sid',
      value: 'abc',
      domain: TEST_HOSTS.root,
    });
    // Deletion goes through the CDP-shaped selector: the read-back cookie shape
    // (with `value`) is exactly what Chromium rejected with
    // "Failed to deserialize params.partitionKey".
    expect(page.deleteCookie).toHaveBeenCalledWith({ name: 'sid' });
    expect(page.setViewport).toHaveBeenCalledWith({ width: 1280, height: 720 });
  });

  it('reads URL/title/content and supports screenshots plus Android aliases', async () => {
    const screenshot = await controller.screenshot({
      clip: { x: 1, y: 2, width: 3, height: 4 },
      path: 'tmp/shot.png',
    });

    expect(screenshot).toEqual(Buffer.from('shot'));
    expect(page.screenshot).toHaveBeenCalledWith(
      expect.objectContaining({
        clip: { x: 1, y: 2, width: 3, height: 4 },
        fullPage: false,
        path: 'tmp/shot.png',
        type: 'png',
      }),
    );
    expect(await controller.getURL()).toBe(withPath(TEST_URLS.root, 'final'));
    expect(await controller.getTitle()).toBe('Demo');
    expect(await controller.getContent()).toBe('<html></html>');
    expect(await controller.emulateDevice('Pixel 8')).toBe('Android');
    expect(page.setViewport).toHaveBeenCalledWith({
      width: 360,
      height: 640,
      isMobile: true,
    });
  });

  it('reads storage and link helpers', async () => {
    page.evaluate
      .mockResolvedValueOnce({
        foo: 'bar',
      })
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([{ text: 'Home', href: TEST_URLS.root }]);

    expect(await controller.getLocalStorage()).toEqual({ foo: 'bar' });
    await controller.setLocalStorage('theme', 'dark');
    await controller.clearLocalStorage();
    expect(await controller.getAllLinks()).toEqual([{ text: 'Home', href: TEST_URLS.root }]);
    expect(page.evaluate).toHaveBeenCalledTimes(4);
  });

  it('returns the active cookies list and active page handle', async () => {
    expect(await controller.getCookies()).toEqual([{ name: 'sid', value: '1' }]);
    expect(await controller.getPage()).toBe(page);
  });

  it('reads all browser cookies through CDP by default', async () => {
    const cdp = {
      send: vi.fn().mockResolvedValue({
        cookies: [
          { name: 'root', value: '1', domain: TEST_HOSTS.root },
          { name: 'cdn', value: '2', domain: TEST_HOSTS.cdn },
        ],
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    page.createCDPSession.mockResolvedValueOnce(cdp);

    await expect(controller.getCookies()).resolves.toEqual([
      { name: 'root', value: '1', domain: TEST_HOSTS.root },
      { name: 'cdn', value: '2', domain: TEST_HOSTS.cdn },
    ]);
    expect(cdp.send).toHaveBeenCalledWith('Network.getAllCookies');
    expect(cdp.detach).toHaveBeenCalledOnce();
    expect(page.cookies).not.toHaveBeenCalled();
  });

  it('uses URL-scoped cookie reads when urls are supplied', async () => {
    await expect(controller.getCookies({ urls: [TEST_URLS.root] })).resolves.toEqual([
      { name: 'sid', value: '1' },
    ]);

    expect(page.cookies).toHaveBeenCalledWith(TEST_URLS.root);
    expect(page.createCDPSession).not.toHaveBeenCalled();
  });

  it('evaluates inside a resolved frame with the same CDP health check as top-level evaluate', async () => {
    const frame = {
      evaluate: vi.fn().mockResolvedValue('frame-title'),
      url: vi.fn().mockReturnValue(buildTestUrl('sandbox', { suffix: 'local', path: 'frame' })),
    };
    page.frames.mockReturnValue([frame]);
    page.createCDPSession = vi.fn().mockResolvedValue({
      send: vi.fn().mockResolvedValue({}),
      detach: vi.fn().mockResolvedValue(undefined),
    });

    const result = await controller.evaluate<string>('document.title', {
      frameUrl: 'sandbox.local',
    });

    expect(result).toBe('frame-title');
    expect(frame.evaluate).toHaveBeenCalledWith('document.title');
    expect(page.createCDPSession).toHaveBeenCalledTimes(1);
  });

  it('times out frame evaluation after 30000ms', async () => {
    vi.useFakeTimers();
    try {
      const frame = {
        evaluate: vi.fn(() => new Promise(() => {})),
        url: vi.fn().mockReturnValue(buildTestUrl('sandbox', { suffix: 'local', path: 'frame' })),
      };
      page.frames.mockReturnValue([frame]);
      page.createCDPSession = vi.fn().mockResolvedValue({
        send: vi.fn().mockResolvedValue({}),
        detach: vi.fn().mockResolvedValue(undefined),
      });

      const evaluation = controller.evaluate('document.title', { frameUrl: 'sandbox.local' });
      const rejection = expect(evaluation).rejects.toThrow('page.evaluate timed out after 30000ms');
      await vi.advanceTimersByTimeAsync(30_000);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it('executes browser-side callbacks for selector, metrics, storage, links, script injection, and evaluate helpers', async () => {
    const button = {
      tagName: 'BUTTON',
      id: 'submit',
      className: 'primary',
      textContent: 'Submit',
      attributes: [
        { name: 'id', value: 'submit' },
        { name: 'class', value: 'primary' },
      ],
    };
    const links = [
      {
        textContent: 'Home',
        href: TEST_URLS.root,
      },
    ];
    const headChildren: any[] = [];
    const localStore = new Map<string, string>([['theme', 'dark']]);

    const documentLike = {
      head: {
        appendChild: vi.fn((node: any) => {
          headChildren.push(node);
          return node;
        }),
      },
      querySelector: vi.fn((selector: string) => {
        if (selector === '#submit') {
          return button;
        }
        if (selector === 'a[href]') {
          return null;
        }
        return null;
      }),
      querySelectorAll: vi.fn((selector: string) => {
        if (selector === 'a[href]') {
          return links;
        }
        return [];
      }),
      createElement: vi.fn(() => ({ textContent: '' })),
    };
    const performanceLike = {
      getEntriesByType: vi.fn((type: string) => {
        if (type === 'navigation') {
          return [
            {
              domContentLoadedEventEnd: 9,
              domContentLoadedEventStart: 3,
              loadEventEnd: 25,
              loadEventStart: 10,
              domainLookupEnd: 2,
              domainLookupStart: 1,
              connectEnd: 4,
              connectStart: 2,
              responseStart: 8,
              requestStart: 5,
              responseEnd: 12,
              fetchStart: 1,
            },
          ];
        }
        if (type === 'resource') {
          return [{}, {}];
        }
        return [];
      }),
    };
    const localStorageLike = {
      get length() {
        return localStore.size;
      },
      key: vi.fn((index: number) => Array.from(localStore.keys())[index] ?? null),
      getItem: vi.fn((key: string) => localStore.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        localStore.set(key, value);
      }),
      clear: vi.fn(() => {
        localStore.clear();
      }),
    };
    const windowLike = {
      scrollTo: vi.fn(),
    };
    page.evaluate = vi.fn(async (pageFunction: any, ...args: any[]) => {
      if (typeof pageFunction === 'string') {
        // eslint-disable-next-line no-eval
        return eval(pageFunction);
      }

      return withStubbedGlobals(
        {
          document: documentLike,
          performance: performanceLike,
          localStorage: localStorageLike,
          window: windowLike,
        },
        () => pageFunction(...args),
      );
    });
    page.createCDPSession = vi.fn().mockResolvedValue({
      send: vi.fn().mockResolvedValue({}),
      detach: vi.fn().mockResolvedValue(undefined),
    });

    expect(await controller.waitForSelector('#submit', 1000)).toEqual({
      success: true,
      element: {
        tagName: 'button',
        id: 'submit',
        className: 'primary',
        textContent: 'Submit',
        attributes: {
          id: 'submit',
          class: 'primary',
        },
      },
      message: 'Selector appeared: #submit',
    });

    await controller.scroll({ x: 10, y: 20 });
    expect(windowLike.scrollTo).toHaveBeenCalledWith(10, 20);

    expect(await controller.getPerformanceMetrics()).toEqual({
      domContentLoaded: 6,
      loadComplete: 15,
      dns: 1,
      tcp: 2,
      request: 3,
      response: 4,
      total: 24,
      resources: 2,
    });

    await controller.injectScript('window.__injected = true;');
    expect(documentLike.createElement).toHaveBeenCalledWith('script');
    expect(headChildren[0]?.textContent).toBe('window.__injected = true;');

    expect(await controller.getLocalStorage()).toEqual({ theme: 'dark' });
    await controller.setLocalStorage('mode', 'light');
    expect(localStorageLike.setItem).toHaveBeenCalledWith('mode', 'light');
    await controller.clearLocalStorage();
    expect(localStore.size).toBe(0);
    expect(await controller.getLocalStorage()).toEqual({});
    expect(await controller.getAllLinks()).toEqual([{ text: 'Home', href: TEST_URLS.root }]);

    expect(await controller.evaluate<number>('1 + 1')).toBe(2);
    // The CDP health probe is throttled to one per second per page, so this
    // burst of evaluate-family calls shares a single probe instead of paying
    // one each. Assert the probe ran at least once rather than pinning a count
    // that the throttle is designed to reduce.
    expect(page.createCDPSession).toHaveBeenCalled();
    expect(
      (page.createCDPSession as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBeLessThanOrEqual(3);
  });
});
