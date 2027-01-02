/**
 * CDP Integration for WebGPU — backward-compatible re-export hub.
 *
 * **Module layout** (Phase 3 refactor, 2026-06-27):
 * - `CDPTypes.ts`     — Internal types (PageHookState, PageAllocationRecord)
 * - `MemoryTracking.ts` — `getGPUMemoryStats` + allocation tracker
 * - `CommandHook.ts`  — `installGPUCommandHook`, `uninstallGPUCommandHook`,
 *                        `getGPUCommandTrace`, `analyzeCommandTrace`,
 *                        `resetGPUCommandTrace`
 * - `CDPIntegration.ts` (this file) — `ensureDevice` / `releaseDevice` +
 *                                      re-exports for backward compatibility
 *
 * **Capabilities**:
 * 1. GPU Memory Tracking — via `WeakRef` pool of `GPUBuffer`/`GPUTexture` objects
 * 2. Command Queue Capture — via recoverable page-script hooks on `GPUQueue.submit`,
 *    `GPUDevice.createCommandEncoder`, and pass encoders
 * 3. Multi-adapter/device cache — `ensureDevice`/`releaseDevice` with `device.lost` recovery
 */

import type { Page } from 'rebrowser-puppeteer-core';
import type { GPUAdapterCapabilities, GPUAdapterInfo } from '@server/domains/webgpu/types';

// ─────────────────────────────────────────────────────────────────────────────
// Re-exports (backward-compatible — consumers only import from CDPIntegration)
// ─────────────────────────────────────────────────────────────────────────────

// Types
export type { GPUMemoryStats } from '@server/domains/webgpu/types';
export type { GPUCommandTrace } from './CommandHook';
export type { PageHookState, PageAllocationRecord } from './CDPTypes';

// Memory tracking
export { getGPUMemoryStats } from './MemoryTracking';

// Command hooks
export {
  installGPUCommandHook,
  uninstallGPUCommandHook,
  getGPUCommandTrace,
  analyzeCommandTrace,
} from './CommandHook';

// ─────────────────────────────────────────────────────────────────────────────
// Multi-adapter / device cache (defect #5)
// ─────────────────────────────────────────────────────────────────────────────

/** Handle returned by `ensureDevice` — adapter/device are page-context objects. */
export interface DeviceHandle {
  /**
   * GPUAdapter / GPUDevice are page-context platform objects with no
   * structured-clone serializer: returning them across page.evaluate throws
   * DataCloneError. The real handles live in the in-page cache
   * (window.__webgpuDeviceCache); consumers reach them via evaluate. Only
   * serializable metadata crosses the boundary.
   */
  fresh: boolean;
  adapterInfo: GPUAdapterInfo;
  capabilities?: GPUAdapterCapabilities;
}

/** In-page cache shape stored on `window.__webgpuDeviceCache`. */
interface PageDeviceCache {
  adapter: any;
  device: any;
  adapterInfo: GPUAdapterInfo;
  lost: boolean;
}

/**
 * Get or create a cached `GPUAdapter` + `GPUDevice` in the page context.
 *
 * On a dual-GPU system, repeated `requestAdapter()` calls can return different
 * adapters depending on power state. This cache pins a single adapter+device
 * pair for the page lifetime and transparently rebuilds it after `device.lost`.
 */
export async function ensureDevice(
  page: Page,
  opts?: {
    powerPreference?: 'low-power' | 'high-performance' | 'none';
    includeCapabilities?: boolean;
  },
): Promise<DeviceHandle> {
  const pp = opts?.powerPreference ?? 'none';

  const result = await page.evaluate(
    async (powerPreference: string, includeCapabilities: boolean) => {
      const gpu = (navigator as any).gpu;
      if (!gpu) {
        throw new Error('WebGPU not available: navigator.gpu is undefined.');
      }

      const w = window as Window & { __webgpuDeviceCache?: PageDeviceCache };
      const existing = w.__webgpuDeviceCache;
      let cache: PageDeviceCache;
      const fresh = !existing || existing.lost || !existing.adapter || !existing.device;
      if (!fresh) {
        cache = existing;
      } else {
        // Stale cache (lost/device lost) — discard before re-requesting.
        w.__webgpuDeviceCache = undefined;

        const requestAdapterOpts = powerPreference === 'none' ? {} : { powerPreference };
        const adapter = await gpu.requestAdapter(requestAdapterOpts);
        if (!adapter) {
          throw new Error('No suitable GPUAdapter available.');
        }

        // Request timestamp-query when available so the command-capture hook can
        // attach per-pass GPU timings to this shared device. The feature is
        // optional; adapters that lack it still return a device.
        const requiredFeatures: string[] = [];
        if (adapter.features && typeof adapter.features.has === 'function') {
          if (adapter.features.has('timestamp-query')) {
            requiredFeatures.push('timestamp-query');
          }
        }
        const device = await adapter.requestDevice(
          requiredFeatures.length > 0 ? { requiredFeatures } : undefined,
        );

        const info =
          (adapter.info as GPUAdapterInfo | undefined) ??
          (typeof adapter.requestAdapterInfo === 'function'
            ? await adapter.requestAdapterInfo()
            : {});
        const adapterInfo: GPUAdapterInfo = {
          vendor: String(info?.vendor ?? ''),
          architecture: String(info?.architecture ?? ''),
          device: String(info?.device ?? ''),
          description: String(info?.description ?? ''),
        };

        cache = {
          adapter,
          device,
          adapterInfo,
          lost: false,
        };

        // Attach device.lost recovery: clear cache so next ensureDevice rebuilds.
        if (device && typeof device.lost === 'object' && device.lost !== null) {
          (device.lost as Promise<any>).then(() => {
            cache.lost = true;
            cache.adapter = null;
            cache.device = null;
          });
        }

        w.__webgpuDeviceCache = cache;
      }

      const handle: DeviceHandle = { fresh, adapterInfo: cache.adapterInfo };
      if (!includeCapabilities) return handle;

      const { adapter, device } = cache;
      // Inline the two reads so the page function stays self-contained after transpilation.
      const [limits, deviceLimits] = [adapter.limits, device.limits].map((source) => {
        if (!source) return null;
        const values: Record<string, number> = {};
        for (
          let proto = source;
          proto && proto !== Object.prototype;
          proto = Object.getPrototypeOf(proto)
        ) {
          for (const name of Object.getOwnPropertyNames(proto)) {
            if (name === 'constructor' || Object.hasOwn(values, name)) continue;
            try {
              // WebIDL exposes getters on the prototype but requires the instance as receiver.
              const value = source[name];
              if (Number.isFinite(value)) values[name] = value;
            } catch {
              // Skip inaccessible limits individually.
            }
          }
        }
        return values;
      });
      handle.capabilities = {
        features: adapter.features ? Array.from<string>(adapter.features).toSorted() : null,
        limits: limits ?? null,
        deviceFeatures: device.features ? Array.from<string>(device.features).toSorted() : null,
        deviceLimits: deviceLimits ?? null,
        wgslLanguageFeatures: gpu.wgslLanguageFeatures
          ? Array.from<string>(gpu.wgslLanguageFeatures).toSorted()
          : null,
        preferredCanvasFormat: gpu.getPreferredCanvasFormat?.() ?? null,
      };
      return handle;
    },
    pp,
    opts?.includeCapabilities === true,
  );

  return result as DeviceHandle;
}

/**
 * Release the cached adapter/device pair in the page context.
 */
export async function releaseDevice(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as any;
    const cache = w.__webgpuDeviceCache;
    if (!cache) {
      return;
    }
    // Explicitly destroy so GPU resources are released now rather than at GC
    // time; dropping the JS reference alone leaves buffers/command buffers
    // allocated and keeps the device.lost callback closure alive.
    try {
      if (cache.device && typeof cache.device.destroy === 'function') {
        cache.device.destroy();
      }
    } catch {
      // Device may already be lost.
    }
    cache.adapter = null;
    cache.device = null;
    cache.lost = true;
    w.__webgpuDeviceCache = undefined;
  });
}
