import { describe, expect, it, vi } from 'vitest';
import type { Browser, CDPSession, Page } from 'rebrowser-puppeteer-core';
import { CodeCollector } from '@modules/collector/CodeCollector';

describe('CodeCollector uncached collect browser resolution', () => {
  it('resolves browser via getBrowser() when no own browser field exists on collector', async () => {
    const fakeCdp = {
      send: vi.fn(async () => ({})),
      on: vi.fn(),
      off: vi.fn(),
      detach: vi.fn(async () => undefined),
    } as unknown as CDPSession;

    const fakePage = {
      setDefaultTimeout: vi.fn(),
      setUserAgent: vi.fn(async () => undefined),
      createCDPSession: vi.fn(async () => fakeCdp),
      goto: vi.fn(async () => null),
      evaluate: vi.fn(async () => []),
      title: vi.fn(async () => 'Example'),
      url: vi.fn(() => 'https://example.com/'),
      close: vi.fn(async () => undefined),
      isClosed: vi.fn(() => false),
    } as unknown as Page;

    const fakeBrowser = {
      newPage: vi.fn(async () => fakePage),
    } as unknown as Browser;

    const collector = new CodeCollector({ headless: true, timeout: 30_000 });
    collector.cacheEnabled = false;
    expect(Object.prototype.hasOwnProperty.call(collector, 'browser')).toBe(false);

    vi.spyOn(collector, 'init').mockResolvedValue(undefined);
    vi.spyOn(collector, 'getBrowser').mockReturnValue(fakeBrowser);
    vi.spyOn(collector, 'listPages').mockResolvedValue([]);
    vi.spyOn(collector, 'applyAntiDetection').mockResolvedValue(undefined);

    expect(collector.browser).toBe(fakeBrowser);

    const result = await collector.collect({
      url: 'https://example.com/',
      includeInline: false,
      includeDynamic: false,
      includeServiceWorker: false,
      includeWebWorker: false,
    });

    expect(fakeBrowser.newPage).toHaveBeenCalledTimes(1);
    expect(result.files).toEqual([]);
  });

  it('throws Browser not initialized when getBrowser() returns null after init()', async () => {
    const collector = new CodeCollector({ headless: true, timeout: 30_000 });
    collector.cacheEnabled = false;
    vi.spyOn(collector, 'init').mockResolvedValue(undefined);
    vi.spyOn(collector, 'getBrowser').mockReturnValue(null);

    await expect(collector.collect({ url: 'https://example.com/' })).rejects.toThrow(
      'Browser not initialized',
    );
  });
});
