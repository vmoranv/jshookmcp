import { parseJson } from '@tests/server/domains/shared/mock-factories';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type {
  BrowserLaunchResponse,
  PageInteractionResponse,
} from '@tests/shared/common-test-types';

const mockManager = vi.hoisted(() => ({
  launch: vi.fn(),
  connectToServer: vi.fn(),
  constructorArgs: [] as any[],
}));

vi.mock('@modules/browser/CamoufoxBrowserManager', () => ({
  CamoufoxBrowserManager: class MockCamoufoxBrowserManager {
    constructor(config: any) {
      mockManager.constructorArgs.push(config);
    }

    launch = mockManager.launch;
    connectToServer = mockManager.connectToServer;
  },
}));

import {
  handleCamoufoxLaunchFlow,
  handleCamoufoxNavigateFlow,
} from '@server/domains/browser/handlers/camoufox-flow';
import { TEST_URLS } from '@tests/shared/test-urls';

describe('camoufox-flow', () => {
  beforeEach(() => {
    mockManager.launch.mockResolvedValue(undefined);
    mockManager.connectToServer.mockResolvedValue(undefined);
    mockManager.constructorArgs = [];
  });

  describe('handleCamoufoxLaunchFlow', () => {
    function makeContext() {
      return {
        setCamoufoxManager: vi.fn(),
        setActiveDriver: vi.fn(),
        clearCamoufoxPage: vi.fn(),
      };
    }

    it('launches in default mode with headless=false matching browser_launch schema', async () => {
      const ctx = makeContext();
      const result = await handleCamoufoxLaunchFlow(ctx, {});
      const body = parseJson<BrowserLaunchResponse>(result);
      expect(body.success).toBe(true);
      expect(body.mode).toBe('launch');
      expect(body.driver).toBe('camoufox');
      expect(mockManager.constructorArgs.at(-1)?.headless).toBe(false);
      expect(ctx.setCamoufoxManager).toHaveBeenCalled();
      expect(ctx.setActiveDriver).toHaveBeenCalledWith('camoufox');
      expect(ctx.clearCamoufoxPage).toHaveBeenCalled();
    });

    it('connects in connect mode with wsEndpoint', async () => {
      const ctx = makeContext();
      const result = await handleCamoufoxLaunchFlow(ctx, {
        mode: 'connect',
        wsEndpoint: 'ws://localhost:1234',
      });
      const body = parseJson<BrowserLaunchResponse>(result);
      expect(body.success).toBe(true);
      expect(body.mode).toBe('connect');
      expect(body.wsEndpoint).toBe('ws://localhost:1234');
      expect(ctx.setCamoufoxManager).toHaveBeenCalled();
    });

    it('returns error when connect mode missing wsEndpoint', async () => {
      const ctx = makeContext();
      const result = await handleCamoufoxLaunchFlow(ctx, { mode: 'connect' });
      const body = parseJson<BrowserLaunchResponse>(result);
      expect(body.success).toBe(false);
      expect(body.error).toContain('wsEndpoint is required');
    });

    it('passes headless and os options', async () => {
      const ctx = makeContext();
      await handleCamoufoxLaunchFlow(ctx, { headless: true, os: 'linux' });
      expect(mockManager.constructorArgs.at(-1)).toMatchObject({ headless: true, os: 'linux' });
      expect(ctx.setCamoufoxManager).toHaveBeenCalled();
    });

    it('falls back to headless only when the default headed launch has no X server', async () => {
      mockManager.launch
        .mockRejectedValueOnce(
          new Error(
            'browserType.launch: Looks like you launched a headed browser without having a XServer running.',
          ),
        )
        .mockResolvedValueOnce(undefined);
      const ctx = makeContext();

      const result = await handleCamoufoxLaunchFlow(ctx, {});
      const body = parseJson<BrowserLaunchResponse>(result);

      expect(body.success).toBe(true);
      expect(mockManager.constructorArgs).toHaveLength(2);
      expect(mockManager.constructorArgs[0]).toMatchObject({ headless: false });
      expect(mockManager.constructorArgs[1]).toMatchObject({ headless: true });
      expect(ctx.setCamoufoxManager).toHaveBeenCalledOnce();
    });

    it('does not retry a display error when headless is explicitly false', async () => {
      const displayError = new Error('headed browser without an X server');
      mockManager.launch.mockRejectedValueOnce(displayError);
      const ctx = makeContext();

      const result = await handleCamoufoxLaunchFlow(ctx, { headless: false });
      const body = parseJson<BrowserLaunchResponse>(result);

      expect(body.success).toBe(false);
      expect(body.error).toContain('headed browser without an X server');
      expect(mockManager.constructorArgs).toHaveLength(1);
      expect(mockManager.launch).toHaveBeenCalledOnce();
    });

    it('does not retry a display error when headless is explicitly true', async () => {
      const displayError = new Error('no DISPLAY environment variable specified');
      mockManager.launch.mockRejectedValueOnce(displayError);
      const ctx = makeContext();

      const result = await handleCamoufoxLaunchFlow(ctx, { headless: true });
      const body = parseJson<BrowserLaunchResponse>(result);

      expect(body.success).toBe(false);
      expect(body.error).toContain('no DISPLAY environment variable specified');
      expect(mockManager.constructorArgs).toHaveLength(1);
      expect(mockManager.launch).toHaveBeenCalledOnce();
    });

    it('does not retry non-display launch errors when headless is omitted', async () => {
      mockManager.launch.mockRejectedValueOnce(new Error('Camoufox executable is missing'));
      const ctx = makeContext();

      const result = await handleCamoufoxLaunchFlow(ctx, {});
      const body = parseJson<BrowserLaunchResponse>(result);

      expect(body.success).toBe(false);
      expect(body.error).toContain('Camoufox executable is missing');
      expect(mockManager.constructorArgs).toHaveLength(1);
      expect(mockManager.launch).toHaveBeenCalledOnce();
    });

    it('passes camoufox 0.10.2 config fields to CamoufoxBrowserManager', async () => {
      const ctx = makeContext();
      const result = await handleCamoufoxLaunchFlow(ctx, {
        headless: false,
        os: 'macos',
        geoip: true,
        humanize: true,
        proxy: 'socks5://127.0.0.1:1080',
        blockImages: true,
        blockWebrtc: true,
        blockWebgl: true,
        locale: 'zh-CN',
        addons: ['uBlock'],
        excludeAddons: ['Default Addon'],
        fonts: ['Arial'],
        customFontsOnly: true,
        screen: { width: 1920, height: 1080 },
        window: { width: 1280, height: 720 },
        fingerprint: { vendor: 'Intel', renderer: 'HD 630' },
        webglConfig: { vendor: 'Intel Inc.' },
        firefoxUserPrefs: { 'dom.webdriver.enabled': false },
        mainWorldEval: true,
        enableCache: true,
      });
      const body = parseJson<any>(result);
      const config = mockManager.constructorArgs.at(-1);
      expect(body.success).toBe(true);
      expect(body.config.os).toBe('macos');
      expect(body.config.locale).toBe('zh-CN');
      expect(body.config.blockWebgl).toBe(true);
      expect(body.config.geoip).toBe(true);
      expect(body.config.blockImages).toBe(true);
      expect(body.config.blockWebrtc).toBe(true);
      expect(config.excludeAddons).toEqual(['Default Addon']);
      expect(config.customFontsOnly).toBe(true);
      expect(config.fingerprint).toEqual({ vendor: 'Intel', renderer: 'HD 630' });
      expect(config.webglConfig).toEqual({ vendor: 'Intel Inc.' });
      expect(config.firefoxUserPrefs).toEqual({ 'dom.webdriver.enabled': false });
      expect(config.mainWorldEval).toBe(true);
      expect(config.enableCache).toBe(true);
    });
  });

  describe('handleCamoufoxNavigateFlow', () => {
    function makeContext() {
      const page = {
        goto: vi.fn().mockResolvedValue(undefined),
        url: vi.fn().mockReturnValue(TEST_URLS.root),
        title: vi.fn().mockResolvedValue('Example'),
      };
      return {
        context: {
          getCamoufoxPage: vi.fn().mockResolvedValue(page),
          setConsoleMonitorPage: vi.fn(),
        },
        page,
      };
    }

    it('navigates to URL with default waitUntil', async () => {
      const { context, page } = makeContext();
      const result = await handleCamoufoxNavigateFlow(context, { url: 'https://test.com' });
      const body = parseJson<PageInteractionResponse & { url: string; title: string }>(result);
      expect(body.success).toBe(true);
      expect(body.driver).toBe('camoufox');
      expect(body.url).toBe(TEST_URLS.root);
      expect(body.title).toBe('Example');
      expect(page.goto).toHaveBeenCalledWith('https://test.com', {
        waitUntil: 'networkidle',
        timeout: undefined,
      });
    });

    it('rejects unsupported waitUntil aliases', async () => {
      const { context, page } = makeContext();
      const result = await handleCamoufoxNavigateFlow(context, {
        url: 'https://test.com',
        waitUntil: 'networkidle2',
      });
      const body = parseJson<PageInteractionResponse & { error?: string }>(result);
      expect(body.success).toBe(false);
      expect(body.error).toMatch(/Invalid waitUntil: "networkidle2"/);
      expect(page.goto).not.toHaveBeenCalled();
    });

    it('passes load waitUntil unchanged', async () => {
      const { context, page } = makeContext();
      await handleCamoufoxNavigateFlow(context, { url: 'https://test.com', waitUntil: 'load' });
      expect(page.goto).toHaveBeenCalledWith(
        'https://test.com',
        expect.objectContaining({ waitUntil: 'load' }),
      );
    });

    it('passes domcontentloaded waitUntil', async () => {
      const { context, page } = makeContext();
      await handleCamoufoxNavigateFlow(context, {
        url: 'https://test.com',
        waitUntil: 'domcontentloaded',
      });
      expect(page.goto).toHaveBeenCalledWith(
        'https://test.com',
        expect.objectContaining({ waitUntil: 'domcontentloaded' }),
      );
    });

    it('passes commit waitUntil', async () => {
      const { context, page } = makeContext();
      await handleCamoufoxNavigateFlow(context, { url: 'https://test.com', waitUntil: 'commit' });
      expect(page.goto).toHaveBeenCalledWith(
        'https://test.com',
        expect.objectContaining({ waitUntil: 'commit' }),
      );
    });

    it('rejects unsupported waitUntil values', async () => {
      const { context, page } = makeContext();
      const result = await handleCamoufoxNavigateFlow(context, {
        url: 'https://test.com',
        waitUntil: 'unknown',
      });
      const body = parseJson<PageInteractionResponse & { error?: string }>(result);
      expect(body.success).toBe(false);
      expect(body.error).toMatch(/Invalid waitUntil: "unknown"/);
      expect(page.goto).not.toHaveBeenCalled();
    });

    it('passes timeout option', async () => {
      const { context, page } = makeContext();
      await handleCamoufoxNavigateFlow(context, { url: 'https://test.com', timeout: 5000 });
      expect(page.goto).toHaveBeenCalledWith(
        'https://test.com',
        expect.objectContaining({ timeout: 5000 }),
      );
    });

    it('sets console monitor page after navigation', async () => {
      const { context, page } = makeContext();
      await handleCamoufoxNavigateFlow(context, { url: 'https://test.com' });
      expect(context.setConsoleMonitorPage).toHaveBeenCalledWith(page);
    });
  });
});
