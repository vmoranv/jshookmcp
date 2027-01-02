import { describe, expect, it, vi } from 'vitest';
import { DevtoolsToolHandlers } from '@server/domains/devtools/handlers';
import { gpuToolDefinitions } from '@server/domains/devtools/definitions.cdp-gpu';
import type { DevtoolsCdpSession, DevtoolsPage } from '@server/domains/devtools/cdp';
import { getResponseText, parseJson } from '@tests/test-utils';
import { TEST_URLS } from '@tests/shared/test-urls';

const gpu = {
  devices: [
    {
      vendorId: 1234,
      deviceId: 5678,
      vendorString: 'Acme',
      deviceString: 'GPU One',
      driverVendor: 'Acme',
      driverVersion: '1.0',
    },
  ],
  auxAttributes: { glRenderer: 'Acme Renderer', displayType: 'ANGLE' },
  featureStatus: { webgl: 'enabled', webgpu: 'unavailable_software' },
  driverBugWorkarounds: ['disable_yuv444_for_10bit'],
  videoDecoding: [
    {
      profile: 'VP9 Profile 2',
      maxResolution: { width: 1920, height: 1080 },
      minResolution: { width: 16, height: 16 },
    },
  ],
  videoEncoding: [
    {
      profile: 'H264 Main',
      maxResolution: { width: 1920, height: 1080 },
      maxFramerateNumerator: 24000,
      maxFramerateDenominator: 1001,
    },
  ],
};

function setup(send: DevtoolsCdpSession['send']) {
  const session: DevtoolsCdpSession = { send, on: vi.fn(), detach: vi.fn(async () => undefined) };
  const page: DevtoolsPage = {
    url: () => TEST_URLS.root,
    createCDPSession: vi.fn(),
    evaluate: async () => undefined,
    browser: () => ({ target: () => ({ createCDPSession: async () => session }) }),
  };
  const handlers = new DevtoolsToolHandlers({ getPage: async () => page });
  async function call(args: Record<string, unknown> = {}) {
    const response = await handlers.handleDevtoolsGpuInfo(args);
    return parseJson<Record<string, unknown>>(getResponseText(response));
  }
  return { call, page, session };
}

describe('devtools_gpu_info', () => {
  it('uses browser CDP, preserves codec capabilities and filters processes before limiting', async () => {
    const gpuProcess = { type: 'GPU', id: 4321, cpuTime: 0.1 };
    const renderers = Array.from({ length: 130 }, (_, id) => ({
      type: 'renderer',
      id,
      cpuTime: 1,
    }));
    const send = vi.fn(async (method: string) => {
      if (method === 'SystemInfo.getInfo')
        return { gpu, modelName: '', modelVersion: '', commandLine: 'private' };
      return { processInfo: [...renderers, gpuProcess] };
    });
    const { call, page, session } = setup(send);
    const payload = await call();
    expect(payload).toEqual({
      success: true,
      source: 'CDP SystemInfo',
      scope: 'browser',
      gpu,
      featureState: { queried: false, available: null },
      processInfo: { queried: true, available: true, value: [gpuProcess] },
      unavailable: [],
      truncated: [],
    });
    expect(send.mock.calls).toEqual([['SystemInfo.getInfo'], ['SystemInfo.getProcessInfo']]);
    expect(page.createCDPSession).not.toHaveBeenCalled();
    expect(session.detach).toHaveBeenCalledTimes(1);
  });

  it('queries each distinct name once and preserves false alongside unsupported features', async () => {
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'SystemInfo.getInfo') return { gpu };
      if (params?.featureState === 'Unsupported') throw new Error('Unknown feature');
      return { featureEnabled: params?.featureState === 'Enabled' };
    });
    const { call } = setup(send);
    const payload = await call({
      featureNames: ['Disabled', 'Unsupported', ' Disabled ', 'Enabled'],
      includeProcessInfo: false,
    });
    expect(send.mock.calls).toEqual([
      ['SystemInfo.getInfo'],
      ['SystemInfo.getFeatureState', { featureState: 'Disabled' }],
      ['SystemInfo.getFeatureState', { featureState: 'Unsupported' }],
      ['SystemInfo.getFeatureState', { featureState: 'Enabled' }],
    ]);
    expect(payload.featureState).toEqual({
      queried: true,
      available: true,
      value: [
        { featureState: 'Disabled', available: true, featureEnabled: false },
        { featureState: 'Unsupported', available: false, reason: 'Unknown feature' },
        { featureState: 'Enabled', available: true, featureEnabled: true },
      ],
    });
    expect(payload.unavailable).toEqual(['featureState.Unsupported']);
  });

  it('keeps the snapshot when optional methods fail or return malformed responses', async () => {
    const { call } = setup(async (method) => {
      if (method === 'SystemInfo.getInfo') return { gpu };
      if (method === 'SystemInfo.getFeatureState') return { featureEnabled: 'false' };
      throw new Error('Method not found');
    });
    expect(await call({ featureNames: ['Example'] })).toMatchObject({
      success: true,
      gpu,
      featureState: { queried: true, available: false },
      processInfo: { queried: true, available: false, reason: 'Method not found' },
      unavailable: ['featureState.Example', 'processInfo'],
    });
  });

  it('distinguishes skipped probes and absent fields from empty data', async () => {
    const send = vi.fn(async () => ({
      gpu: { ...gpu, devices: [], auxAttributes: undefined, featureStatus: [] },
    }));
    const { call } = setup(send);
    expect(
      await call({ featureNames: ['A'], includeFeatureState: false, includeProcessInfo: false }),
    ).toMatchObject({
      success: true,
      gpu: { devices: [], auxAttributes: null, featureStatus: null },
      featureState: { queried: false, available: null },
      processInfo: { queried: false, available: null },
      unavailable: ['gpu.auxAttributes', 'gpu.featureStatus'],
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('identifies truncated fields while preserving data in other fields', async () => {
    const { call } = setup(async () => ({
      gpu: {
        ...gpu,
        devices: Array.from({ length: 130 }, () => ({ vendorId: 1 })),
        auxAttributes: { glRenderer: 'x'.repeat(513), a: { b: { c: { d: {} } } } },
        featureStatus: Object.fromEntries(
          Array.from({ length: 70 }, (_, index) => [index, 'enabled']),
        ),
      },
    }));
    const payload = await call({ includeProcessInfo: false });
    expect(payload.truncated).toEqual(['gpu.devices', 'gpu.auxAttributes', 'gpu.featureStatus']);
    const data = payload.gpu as typeof gpu;
    expect(data.devices).toHaveLength(128);
    expect(data.auxAttributes.glRenderer).toHaveLength(512);
    expect(data.auxAttributes).toMatchObject({ a: { b: { c: { d: '[truncated]' } } } });
    expect(Object.keys(data.featureStatus)).toHaveLength(64);
    expect(data.videoEncoding).toEqual(gpu.videoEncoding);
  });

  it('rejects invalid feature names before querying the browser', async () => {
    const send = vi.fn();
    const { call } = setup(send);
    for (const featureNames of ['a', [' '], ['a'.repeat(129)], Array(65).fill('a')]) {
      expect(await call({ featureNames })).toMatchObject({ success: false, code: 'VALIDATION' });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('classifies a failed primary SystemInfo query and always detaches', async () => {
    const { call, session } = setup(async () => {
      throw new Error('browser closed');
    });
    expect(await call()).toMatchObject({ success: false, code: 'RUNTIME' });
    expect(session.detach).toHaveBeenCalledTimes(1);
  });

  it('defines a read-only idempotent tool with optional state flags', () => {
    expect(gpuToolDefinitions[0]).toMatchObject({
      name: 'devtools_gpu_info',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        properties: {
          featureNames: {
            type: 'array',
            maxItems: 64,
            default: [],
            items: { type: 'string', minLength: 1, maxLength: 128 },
          },
          includeFeatureState: { type: 'boolean', default: true },
          includeProcessInfo: { type: 'boolean', default: true },
        },
      },
    });
  });
});
