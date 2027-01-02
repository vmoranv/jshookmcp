/**
 * GPU Memory Tracking — CDP-based metrics + WeakRef allocation pool.
 *
 * Resolves `usedHeapSize` from the most accurate available source:
 * 1. `Performance.getMetrics` → `GPUMemoryUsedKB` (memorySource='cdp')
 * 2. Sum of live WeakRef-tracked allocations          (memorySource='tracked')
 * 3. Conservative zero fallback                       (memorySource='estimated')
 */

import type { Page } from 'rebrowser-puppeteer-core';
import type { GPUMemoryAllocation, GPUMemoryStats } from '@server/domains/webgpu/types';
import type { PageHookState } from './CDPTypes';

const BYTES_PER_KIB = 1024;
const MIN_ESTIMATED_HEAP_BYTES = 256 * 1024 * 1024;
const HEAP_ESTIMATE_MULTIPLIER = 2;

/** Pages that already have `installAllocationTrackerScript` registered for future navigations. */
const allocationTrackerPages = new WeakSet<object>();

interface PerformanceMetricEntry {
  name: string;
  value: number;
}

// ─────────────────────────────────────────────────────────────────────────────

/**
 * Get GPU memory statistics via CDP and page-script tracking.
 *
 * @param page - Puppeteer page.
 * @returns Memory stats with provenance in `memorySource`.
 */
export async function getGPUMemoryStats(page: Page): Promise<GPUMemoryStats> {
  const cdp = await page.createCDPSession();

  try {
    // Enable Memory domain (ensures counters are collected)
    await cdp.send('Memory.getDOMCounters');

    // Get performance metrics (includes GPU metrics on some platforms)
    const metrics = (await cdp.send('Performance.getMetrics')) as {
      metrics: PerformanceMetricEntry[];
    };

    // Extract GPU-related metrics
    const gpuMemoryMetric = metrics.metrics.find(
      (metric: PerformanceMetricEntry) => metric.name === 'GPUMemoryUsedKB',
    );
    const cdpUsedBytes = gpuMemoryMetric ? gpuMemoryMetric.value * BYTES_PER_KIB : 0;
    const hasCdpMetric = Boolean(gpuMemoryMetric);

    // Ensure page-script allocation tracker is installed
    await ensureAllocationTracker(page);

    // Query live allocations from page context and compact dead WeakRefs in-place
    const allocations = await page.evaluate(() => {
      const win = window as unknown as { webgpuHookState?: PageHookState };
      const state = win.webgpuHookState;
      if (!state) {
        return [] as GPUMemoryAllocation[];
      }

      const usageNames: Record<number, string> = {
        0x01: 'MAP_READ',
        0x02: 'MAP_WRITE',
        0x04: 'COPY_SRC',
        0x08: 'COPY_DST',
        0x10: 'INDEX',
        0x20: 'VERTEX',
        0x40: 'UNIFORM',
        0x80: 'STORAGE',
        0x100: 'INDIRECT',
        0x200: 'QUERY_RESOLVE',
      };

      function decodeBufferUsage(usage: number): string {
        const parts: string[] = [];
        for (const [bit, name] of Object.entries(usageNames)) {
          if (usage & Number(bit)) {
            parts.push(name);
          }
        }
        return parts.length > 0 ? parts.join(' | ') : String(usage);
      }

      // Filter dead refs, compact state.allocations in place, and build live allocation list
      const alive: GPUMemoryAllocation[] = [];
      const retained: typeof state.allocations = [];
      for (const record of state.allocations) {
        if (record.ref.deref() !== undefined) {
          retained.push(record);
          alive.push({
            size: record.size,
            usage:
              record.type === 'buffer'
                ? decodeBufferUsage(record.usage)
                : `textureUsage:${record.usage}`,
            label: record.label,
            type: record.type,
            alive: true,
          });
        }
      }
      state.allocations.splice(0, state.allocations.length, ...retained);

      return alive;
    });

    // trackedBytes is always the sum of live tracked allocation sizes.
    const trackedBytes = allocations.reduce((sum, a) => sum + a.size, 0);

    // Resolve usedHeapSize + memorySource using the precedence ladder.
    let usedHeapSize: number;
    let memorySource: GPUMemoryStats['memorySource'];
    if (hasCdpMetric) {
      usedHeapSize = cdpUsedBytes;
      memorySource = 'cdp';
    } else if (trackedBytes > 0) {
      usedHeapSize = trackedBytes;
      memorySource = 'tracked';
    } else {
      usedHeapSize = 0;
      memorySource = 'estimated';
    }

    // Estimate total heap size (conservative: max of 2x used or 256MB).
    const heapBase = memorySource === 'tracked' ? trackedBytes : usedHeapSize;
    const heapSize = Math.max(heapBase * HEAP_ESTIMATE_MULTIPLIER, MIN_ESTIMATED_HEAP_BYTES);

    return {
      heapSize,
      usedHeapSize,
      allocations,
      memorySource,
      trackedBytes,
    };
  } finally {
    try {
      await cdp.detach();
    } catch {
      // The target may have closed while reading its metrics.
    }
  }
}

/**
 * Page-script payload that wraps createBuffer/createTexture with a WeakRef
 * allocation pool. Shared by evaluateOnNewDocument (future documents) and
 * evaluate (the already-loaded document); the latter is required because
 * evaluateOnNewDocument alone never runs until the next navigation.
 */
function installAllocationTrackerScript(): void {
  interface BufferDescriptorLike {
    size?: number;
    usage?: number;
    label?: string;
  }

  interface GPUExtent3DDictLike {
    width?: number;
    height?: number;
    depthOrArrayLayers?: number;
  }

  interface TextureDescriptorLike {
    size?: number | number[] | GPUExtent3DDictLike;
    usage?: number;
    label?: string;
  }

  interface TrackerState extends PageHookState {
    allocationsTrackerInstalled?: boolean;
    allocationsSinceCompact?: number;
  }

  const COMPACT_INTERVAL = 128;
  const win = window as unknown as { webgpuHookState?: TrackerState };
  const globals = globalThis as unknown as {
    GPUQueue?: { prototype?: { submit?: PageHookState['originalSubmit'] } };
    GPUDevice?: {
      prototype?: {
        createCommandEncoder?: PageHookState['originalCreateCommandEncoder'];
        createBuffer?: (descriptor: BufferDescriptorLike) => object;
        createTexture?: (descriptor: TextureDescriptorLike) => object;
      };
    };
  };

  // Reuse the state bag created by CommandHook/ErrorCaptureHook if present;
  // the presence of the bag alone must not disable allocation tracking.
  let state = win.webgpuHookState;
  if (!state) {
    const queueProto = globals.GPUQueue && globals.GPUQueue.prototype;
    const deviceProto = globals.GPUDevice && globals.GPUDevice.prototype;
    state = {
      originalSubmit: (queueProto?.submit ?? null) as unknown as PageHookState['originalSubmit'],
      originalCreateCommandEncoder: (deviceProto?.createCommandEncoder ??
        null) as unknown as PageHookState['originalCreateCommandEncoder'],
      hooksInstalled: false,
      commandTrace: null,
      allocations: [],
    };
    win.webgpuHookState = state;
  }

  const hookState = state;
  if (hookState.allocationsTrackerInstalled) {
    return;
  }

  const deviceProto = globals.GPUDevice && globals.GPUDevice.prototype;
  if (!deviceProto) {
    // No WebGPU in this page; leave the flag clear so a later navigation
    // (once WebGPU is available) can install the wrappers.
    return;
  }

  function compactDeadAllocations(): void {
    const retained = hookState.allocations.filter((record) => record.ref.deref() !== undefined);
    hookState.allocations.splice(0, hookState.allocations.length, ...retained);
    hookState.allocationsSinceCompact = 0;
  }

  function recordAllocationAndMaybeCompact(record: PageHookState['allocations'][number]): void {
    hookState.allocations.push(record);
    const count = (hookState.allocationsSinceCompact ?? 0) + 1;
    hookState.allocationsSinceCompact = count;
    if (count >= COMPACT_INTERVAL) {
      compactDeadAllocations();
    }
  }

  function resolveTextureExtentSize(rawSize: TextureDescriptorLike['size']): number {
    if (Array.isArray(rawSize)) {
      if (rawSize.length === 0) {
        return 0;
      }
      return rawSize.reduce((acc: number, dim: number) => acc * dim, 1);
    }
    if (typeof rawSize === 'number') {
      return Number.isFinite(rawSize) && rawSize > 0 ? rawSize : 0;
    }
    if (rawSize !== undefined) {
      const width =
        typeof rawSize.width === 'number' && Number.isFinite(rawSize.width) && rawSize.width > 0
          ? rawSize.width
          : 0;
      const height =
        rawSize.height === undefined
          ? 1
          : typeof rawSize.height === 'number' && Number.isFinite(rawSize.height)
            ? Math.max(0, rawSize.height)
            : 0;
      const depth =
        rawSize.depthOrArrayLayers === undefined
          ? 1
          : typeof rawSize.depthOrArrayLayers === 'number' &&
              Number.isFinite(rawSize.depthOrArrayLayers)
            ? Math.max(0, rawSize.depthOrArrayLayers)
            : 0;
      return width * height * depth;
    }
    return 0;
  }

  const originalCreateBuffer = deviceProto.createBuffer;
  if (typeof originalCreateBuffer === 'function') {
    deviceProto.createBuffer = function (descriptor: BufferDescriptorLike) {
      const buffer = originalCreateBuffer.call(this, descriptor);
      recordAllocationAndMaybeCompact({
        size: descriptor?.size ?? 0,
        usage: descriptor?.usage ?? 0,
        label: descriptor?.label,
        type: 'buffer',
        ref: new WeakRef(buffer),
      });
      return buffer;
    };
  }

  const originalCreateTexture = deviceProto.createTexture;
  if (typeof originalCreateTexture === 'function') {
    deviceProto.createTexture = function (descriptor: TextureDescriptorLike) {
      const texture = originalCreateTexture.call(this, descriptor);
      const size = resolveTextureExtentSize(descriptor?.size);
      recordAllocationAndMaybeCompact({
        size,
        usage: descriptor?.usage ?? 0,
        label: descriptor?.label,
        type: 'texture',
        ref: new WeakRef(texture),
      });
      return texture;
    };
  }

  hookState.allocationsTrackerInstalled = true;
}

/**
 * Install the page-script allocation tracker if not already present.
 * Registers `evaluateOnNewDocument` at most once per `Page` object while still
 * running `evaluate` on the active document.
 *
 * @param page - Puppeteer page.
 */
async function ensureAllocationTracker(page: Page): Promise<void> {
  const pageKey = page as unknown as object;
  if (!allocationTrackerPages.has(pageKey)) {
    await page.evaluateOnNewDocument(installAllocationTrackerScript);
    allocationTrackerPages.add(pageKey);
  }
  await page.evaluate(installAllocationTrackerScript);
}
