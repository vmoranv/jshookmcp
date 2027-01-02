/**
 * Coverage tests for ErrorCaptureHook — page-eval wrappers with a mocked page.
 * The injected browser-side scripts are exercised end-to-end in the e2e suite;
 * here we verify the Node-side wrappers call page.evaluate and propagate state.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  getCapturedErrors,
  installErrorCaptureHook,
  uninstallErrorCaptureHook,
} from '@modules/webgpu/ErrorCaptureHook';

function mockPage(returnValue: unknown = undefined) {
  return {
    evaluate: vi.fn().mockResolvedValue(returnValue),
    evaluateOnNewDocument: vi.fn().mockResolvedValue(undefined),
  };
}

describe('ErrorCaptureHook page-eval wrappers', () => {
  it('installErrorCaptureHook calls evaluate and returns a cleanup function', async () => {
    const page = mockPage();
    const cleanup = await installErrorCaptureHook(page as never, { captureCount: 5 });
    expect(page.evaluate).toHaveBeenCalled();
    expect(typeof cleanup).toBe('function');
    await cleanup();
    // ensureState (1) + install (1) + uninstall via cleanup (1) = 3 evaluate calls.
    expect(page.evaluate).toHaveBeenCalledTimes(3);
  });

  it('installErrorCaptureHook threads wrapAllocations through to the page script', async () => {
    const page = mockPage();
    await installErrorCaptureHook(page as never, { captureCount: 3, wrapAllocations: true });
    const call = (page.evaluate as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => typeof c[0] === 'function' && String(c[0]).includes('uncapturederror'),
    );
    expect(call).toBeDefined();
    // The second arg is the options payload.
    expect(call![1]).toMatchObject({ captureCount: 3, wrapAllocations: true });
  });

  it('getCapturedErrors returns the page.evaluate state', async () => {
    const state = {
      errors: [{ type: 'validation', message: 'bad descriptor', timestamp: 1 }],
      deviceLost: null,
      totalErrors: 1,
    };
    const page = mockPage(state);
    const r = await getCapturedErrors(page as never);
    expect(r.errors).toHaveLength(1);
    expect(r.totalErrors).toBe(1);
    expect(r.deviceLost).toBeNull();
  });

  it('getCapturedErrors returns an empty state when the page yields null', async () => {
    const page = mockPage(null);
    const r = await getCapturedErrors(page as never);
    expect(r.errors).toEqual([]);
    expect(r.totalErrors).toBe(0);
    expect(r.deviceLost).toBeNull();
  });

  it('uninstallErrorCaptureHook calls page.evaluate', async () => {
    const page = mockPage();
    await uninstallErrorCaptureHook(page as never);
    expect(page.evaluate).toHaveBeenCalled();
  });

  it('install script re-binds lost observation and balances error scopes', async () => {
    const page = mockPage();
    await installErrorCaptureHook(page as never, { captureCount: 3, wrapAllocations: true });
    const call = (page.evaluate as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => typeof c[0] === 'function' && String(c[0]).includes('uncapturederror'),
    );
    const source = String(call?.[0] ?? '');

    expect(source).toContain('lostDevice');
    expect(source).toContain('scopePushed');
    expect(source).toContain('state.wrapped = []');
  });

  it('counts allocation-scoped errors while keeping the captured buffer bounded', async () => {
    const root = globalThis as Record<string, unknown>;
    const previousWindow = root.window;
    const previousGPUDevice = root.GPUDevice;

    class FakeGPUDevice {
      createBuffer(descriptor: unknown) {
        return descriptor;
      }

      createTexture(descriptor: unknown) {
        return descriptor;
      }
    }

    const device = Object.create(FakeGPUDevice.prototype) as Record<string, unknown>;
    device.pushErrorScope = vi.fn();
    device.popErrorScope = vi
      .fn()
      .mockResolvedValue({ type: 'validation', message: 'invalid allocation' });
    device.addEventListener = vi.fn();
    device.removeEventListener = vi.fn();
    device.lost = Promise.resolve({ reason: 'unknown', message: '' });

    root.GPUDevice = FakeGPUDevice;
    root.window = { __webgpuDeviceCache: { device } };

    const page = {
      evaluateOnNewDocument: vi.fn(async (fn: () => unknown) => fn()),
      evaluate: vi.fn(async (fn: (...args: unknown[]) => unknown, arg?: unknown) => fn(arg)),
    };

    try {
      await installErrorCaptureHook(page as never, { captureCount: 1, wrapAllocations: true });

      (device.createBuffer as (descriptor: unknown) => unknown)({ label: 'buffer-a' });
      await Promise.resolve();
      (device.createTexture as (descriptor: unknown) => unknown)({ label: 'texture-b' });
      await Promise.resolve();

      const state = (
        root.window as {
          webgpuErrorHookState: { totalErrors: number; errors: Array<Record<string, unknown>> };
        }
      ).webgpuErrorHookState;
      expect(state.totalErrors).toBe(2);
      expect(state.errors).toHaveLength(1);
      expect(state.errors[0]).toMatchObject({ source: 'createBuffer', label: 'buffer-a' });

      await uninstallErrorCaptureHook(page as never);
    } finally {
      if (previousWindow === undefined) {
        delete root.window;
      } else {
        root.window = previousWindow;
      }
      if (previousGPUDevice === undefined) {
        delete root.GPUDevice;
      } else {
        root.GPUDevice = previousGPUDevice;
      }
    }
  });
});
