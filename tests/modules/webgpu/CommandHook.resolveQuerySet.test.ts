import { describe, expect, it, vi } from 'vitest';
import { getGPUCommandTrace, installGPUCommandHook } from '@modules/webgpu/CommandHook';
import type { Page } from 'rebrowser-puppeteer-core';

describe('CommandHook timestamp query resolution', () => {
  it('resolves timestamp queries via GPUCommandEncoder and destroys staging buffers', async () => {
    const destroyedUsages: number[] = [];
    const createdUsages: number[] = [];
    const mappedTicks = new BigUint64Array([100n, 350n]).buffer;
    const resolveQuerySetSpy = vi.fn();
    const copyBufferToBufferSpy = vi.fn();
    const submittedCommandBuffers: unknown[] = [];
    let readbackEncoder: { submitted: boolean } | null = null;

    class MockGPUQueue {
      submit(commandBuffers: unknown[]): void {
        for (const commandBuffer of commandBuffers) {
          submittedCommandBuffers.push(commandBuffer);
          if (commandBuffer === readbackEncoder) {
            readbackEncoder.submitted = true;
          }
        }
      }

      onSubmittedWorkDone(): Promise<void> {
        return Promise.resolve();
      }
    }

    class MockGPUDevice {
      readonly queue = new MockGPUQueue();
      readonly features = new Set(['timestamp-query']);
      readonly limits = { timestampPeriod: 1 };

      createQuerySet(): { destroy: () => void } {
        return { destroy: vi.fn() };
      }

      createBuffer(desc: { size: number; usage: number }): {
        mapAsync: () => Promise<void>;
        getMappedRange: () => ArrayBuffer;
        unmap: () => void;
        destroy: () => void;
      } {
        createdUsages.push(desc.usage);
        return {
          mapAsync: vi.fn(async () => undefined),
          getMappedRange: () => {
            // Only a command buffer that was actually submitted can have
            // resolved the queries; an unsubmitted readback yields zero ticks.
            return readbackEncoder?.submitted ? mappedTicks : new BigUint64Array(2).buffer;
          },
          unmap: vi.fn(),
          destroy: vi.fn(() => {
            destroyedUsages.push(desc.usage);
          }),
        };
      }

      createCommandEncoder(): {
        beginRenderPass: (desc?: Record<string, unknown>) => {
          draw: (count: number) => void;
          end: () => void;
        };
        beginComputePass: () => { end: () => void };
        resolveQuerySet: typeof resolveQuerySetSpy;
        copyBufferToBuffer: typeof copyBufferToBufferSpy;
        finish: () => { label: string };
      } {
        return {
          beginRenderPass: vi.fn(() => ({ draw: vi.fn(), end: vi.fn() })),
          beginComputePass: vi.fn(() => ({ end: vi.fn() })),
          resolveQuerySet: resolveQuerySetSpy,
          copyBufferToBuffer: copyBufferToBufferSpy,
          finish: vi.fn(() => {
            const commandBuffer = { label: 'cmdBuf' };
            if (resolveQuerySetSpy.mock.calls.length > 0) {
              readbackEncoder = { submitted: false };
              readbackEncoder = Object.assign(commandBuffer, readbackEncoder);
            }
            return commandBuffer;
          }),
        };
      }
    }

    const fakeDevice = new MockGPUDevice();
    const env: Record<string, unknown> = {
      __webgpuDeviceCache: { device: fakeDevice, lost: false },
    };

    const prevWin = Reflect.get(globalThis, 'window');
    const prevQueue = Reflect.get(globalThis, 'GPUQueue');
    const prevDevice = Reflect.get(globalThis, 'GPUDevice');
    Reflect.set(globalThis, 'window', env);
    Reflect.set(globalThis, 'GPUQueue', MockGPUQueue);
    Reflect.set(globalThis, 'GPUDevice', MockGPUDevice);

    try {
      const fakePage = {
        evaluateOnNewDocument: vi.fn(async () => undefined),
        evaluate: vi.fn(async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) =>
          fn(...args),
        ),
      } as unknown as Page;

      await installGPUCommandHook(fakePage, 16);

      const encoder = fakeDevice.createCommandEncoder();
      const pass = encoder.beginRenderPass({});
      pass.draw(6);
      pass.end();
      const cmdBuf = encoder.finish();
      fakeDevice.queue.submit([cmdBuf]);

      await new Promise((resolve) => {
        setTimeout(resolve, 30);
      });

      expect(resolveQuerySetSpy).toHaveBeenCalledTimes(1);
      expect(copyBufferToBufferSpy).toHaveBeenCalledTimes(1);
      expect(submittedCommandBuffers.length).toBeGreaterThanOrEqual(2);
      expect(readbackEncoder?.submitted).toBe(true);
      expect(createdUsages).toEqual([0x0204, 0x0009]);
      expect(destroyedUsages).toEqual([0x0204, 0x0009]);

      const trace = await getGPUCommandTrace(fakePage);
      expect(trace.commands.at(0)?.gpuElapsedNs).toBe(250);
    } finally {
      Reflect.set(globalThis, 'window', prevWin);
      Reflect.set(globalThis, 'GPUQueue', prevQueue);
      Reflect.set(globalThis, 'GPUDevice', prevDevice);
    }
  });
});
