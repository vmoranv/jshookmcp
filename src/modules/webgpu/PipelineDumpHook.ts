/**
 * Pipeline Dump — recoverable hook on GPUDevice pipeline/layout factory
 * methods.
 *
 * Captures the full descriptor of every pipeline and bind-group layout an app
 * creates, so an analyst can resolve a captured `bindGroups: [0,1]` to the
 * actual resources a draw/dispatch operated on. Pipeline descriptors are
 * JS-side and fully accessible (unlike command-buffer binary, which CDP cannot
 * expose).
 *
 * Hooks createRenderPipeline / createComputePipeline / createBindGroupLayout
 * (plus their async variants). GPU object references inside a descriptor
 * (GPUShaderModule, GPUBufferLayout-backed objects) are sanitized to a
 * `{ __gpu, label }` placeholder so the captured descriptor is serializable.
 *
 * Uses an independent page state bag (`window.webgpuPipelineHookState`).
 *
 * **Recoverable**: stores originals so uninstall restores prototype methods.
 */
import type { Page } from 'rebrowser-puppeteer-core';

export interface CapturedPipeline {
  kind: 'render' | 'compute' | 'bind-group-layout';
  method: string;
  /** Sanitized descriptor (GPU object references reduced to { __gpu, label }). */
  descriptor: unknown;
  label?: string;
  timestamp: number;
}

export interface PipelineDumpState {
  pipelines: CapturedPipeline[];
  totalCreated: number;
}

interface InPagePipelineState {
  installed: boolean;
  pipelines: CapturedPipeline[];
  totalCreated: number;
  wrapped: Array<{ name: string; orig: (...args: unknown[]) => unknown }>;
}

/** Pages that already have `pipelineHookScript` registered via `evaluateOnNewDocument`. */
const pipelineHookPages = new WeakSet<object>();

/** Page-script payload that initialises the pipeline hook state bag. */
function pipelineHookScript(): void {
  const win = window as unknown as { webgpuPipelineHookState?: InPagePipelineState };
  if (win.webgpuPipelineHookState !== undefined) {
    return;
  }
  win.webgpuPipelineHookState = {
    installed: false,
    pipelines: [],
    totalCreated: 0,
    wrapped: [],
  };
}

/**
 * Ensure the pipeline hook state bag exists on the current and future documents
 * without registering duplicate `evaluateOnNewDocument` scripts on the same `Page`.
 *
 * @param page - Puppeteer page.
 */
async function ensurePipelineHookState(page: Page): Promise<void> {
  const pageKey = page as unknown as object;
  if (!pipelineHookPages.has(pageKey)) {
    await page.evaluateOnNewDocument(pipelineHookScript);
    pipelineHookPages.add(pageKey);
  }
  await page.evaluate(pipelineHookScript);
}

/**
 * Install a recoverable hook on GPUDevice pipeline/layout factory methods.
 *
 * @param page - Puppeteer page.
 * @param maxPipelines - Maximum pipeline descriptors to buffer.
 * @returns Cleanup function that restores the original prototype methods.
 */
export async function installPipelineDumpHook(
  page: Page,
  maxPipelines: number,
): Promise<() => Promise<void>> {
  await ensurePipelineHookState(page);

  await page.evaluate((max: number) => {
    const win = window as unknown as { webgpuPipelineHookState: InPagePipelineState };
    const state = win.webgpuPipelineHookState;

    // Reset capture buffer but keep the hook if already installed.
    state.pipelines = [];
    state.totalCreated = 0;

    if (state.installed) {
      return;
    }

    if (typeof GPUDevice === 'undefined' || !GPUDevice.prototype) {
      throw new Error('WebGPU (GPUDevice.prototype) is not available in this page');
    }

    // Reduce GPU object references to a serializable placeholder so the
    // captured descriptor is JSON-safe. Plain objects/arrays/primitives pass
    // through; anything with a non-trivial constructor (GPUShaderModule, etc.)
    // becomes { __gpu, label }. `seen` tracks only the active recursion path
    // so shared shader modules or layouts are never mislabeled '<circular>'.
    const MAX_DEPTH = 8;
    const seen = new WeakSet<object>();
    const sanitize = (value: unknown, depth = 0): unknown => {
      if (value === null || typeof value !== 'object') {
        return value;
      }
      // Depth must be checked before the array branch, otherwise nested arrays
      // bypass the cutoff and can overflow the stack.
      if (depth > MAX_DEPTH) {
        return '<deep>';
      }
      if (seen.has(value)) {
        return '<circular>';
      }
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          return value.map((v) => sanitize(v, depth + 1));
        }
        const record = value as Record<string, unknown>;
        const ctor = typeof record.constructor === 'function' ? record.constructor.name : '';
        if (ctor !== '' && ctor !== 'Object' && ctor !== 'Array') {
          return {
            __gpu: ctor,
            label: typeof record.label === 'string' ? record.label : undefined,
          };
        }
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(record)) {
          Reflect.set(out, key, sanitize(Reflect.get(record, key), depth + 1));
        }
        return out;
      } finally {
        seen.delete(value);
      }
    };

    const proto = GPUDevice.prototype as unknown as Record<string, unknown>;
    const wrap = (name: string, kind: CapturedPipeline['kind']) => {
      const orig = Reflect.get(proto, name);
      if (typeof orig !== 'function') {
        return;
      }
      const origFn = orig as (...args: unknown[]) => unknown;
      Reflect.set(proto, name, function (this: unknown, ...args: unknown[]) {
        const descriptor = args.at(0) as { label?: unknown } | undefined;
        try {
          state.totalCreated += 1;
          if (state.pipelines.length < max) {
            const entry: CapturedPipeline = {
              kind,
              method: name,
              descriptor: sanitize(descriptor),
              timestamp: performance.now(),
            };
            if (typeof descriptor?.label === 'string') {
              entry.label = descriptor.label;
            }
            state.pipelines.push(entry);
          }
        } catch {
          /* instrumentation must never break the app */
        }
        return origFn.apply(this, args);
      });
      state.wrapped.push({ name, orig: origFn });
    };

    wrap('createRenderPipeline', 'render');
    wrap('createRenderPipelineAsync', 'render');
    wrap('createComputePipeline', 'compute');
    wrap('createComputePipelineAsync', 'compute');
    wrap('createBindGroupLayout', 'bind-group-layout');

    state.installed = true;
  }, maxPipelines);

  return async () => {
    await uninstallPipelineDumpHook(page);
  };
}

/** Restore the original pipeline/layout factory prototype methods. */
export async function uninstallPipelineDumpHook(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as any;
    const state = w.webgpuPipelineHookState;
    if (!state || !state.installed) {
      return;
    }
    const proto: any = GPUDevice.prototype;
    if (Array.isArray(state.wrapped)) {
      for (const entry of state.wrapped) {
        try {
          proto[entry.name] = entry.orig;
        } catch {
          /* ignore */
        }
      }
    }
    state.installed = false;
  });
}

/** Retrieve captured pipelines + total create-call count. */
export async function getCapturedPipelines(page: Page): Promise<PipelineDumpState> {
  const result = await page.evaluate(() => {
    const state = (window as any).webgpuPipelineHookState;
    if (!state) {
      return null;
    }
    return {
      pipelines: state.pipelines,
      totalCreated: state.totalCreated,
    };
  });
  if (!result) {
    return { pipelines: [], totalCreated: 0 };
  }
  return result as PipelineDumpState;
}
