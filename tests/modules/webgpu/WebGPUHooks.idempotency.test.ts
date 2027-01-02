import { describe, expect, it, vi } from 'vitest';
import type { Page } from 'rebrowser-puppeteer-core';
import { installErrorCaptureHook } from '@modules/webgpu/ErrorCaptureHook';
import { installShaderSourceHook } from '@modules/webgpu/ShaderSourceHook';
import { installPipelineDumpHook } from '@modules/webgpu/PipelineDumpHook';

function createFakePage(): {
  page: Page;
  evalOnNewDoc: ReturnType<typeof vi.fn>;
  evaluate: ReturnType<typeof vi.fn>;
} {
  const evalOnNewDoc = vi.fn(async () => undefined);
  const evaluate = vi.fn(async () => ({
    alreadyInstalled: false,
    installed: true,
    wrappedMethods: ['createShaderModule'],
  }));
  const page = {
    evaluateOnNewDocument: evalOnNewDoc,
    evaluate,
  } as unknown as Page;
  return { page, evalOnNewDoc, evaluate };
}

describe('WebGPU hooks evaluateOnNewDocument idempotency', () => {
  it('registers evaluateOnNewDocument at most once per Page across repeated hook installs', async () => {
    const { page, evalOnNewDoc } = createFakePage();

    await installErrorCaptureHook(page, { captureCount: 8 });
    await installErrorCaptureHook(page, { captureCount: 8 });
    expect(evalOnNewDoc).toHaveBeenCalledTimes(1);

    await installShaderSourceHook(page, 8);
    await installShaderSourceHook(page, 8);
    expect(evalOnNewDoc).toHaveBeenCalledTimes(2);

    await installPipelineDumpHook(page, 8);
    await installPipelineDumpHook(page, 8);
    expect(evalOnNewDoc).toHaveBeenCalledTimes(3);
  });
});
