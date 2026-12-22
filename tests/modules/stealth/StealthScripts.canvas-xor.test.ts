import { describe, expect, it, vi } from 'vitest';
import type { Page } from 'rebrowser-puppeteer-core';
import { StealthScripts } from '@modules/stealth/StealthScripts';

interface FakeImageData {
  data: Uint8ClampedArray;
}

interface FakeCanvasInstance {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
  putCalls: number;
  getContext: (type: string) => FakeContext2DInstance | null;
  toDataURL: (...args: unknown[]) => string;
}

interface FakeContext2DInstance {
  canvas: FakeCanvasInstance;
  getImageData: (x: number, y: number, w: number, h: number) => FakeImageData;
  putImageData: (img: FakeImageData, x: number, y: number) => void;
}

async function captureMockCanvasCallback(): Promise<() => void> {
  let captured: (() => void) | undefined;
  const page = {
    evaluateOnNewDocument: vi.fn(async (fn: () => void) => {
      captured = fn;
    }),
  } as unknown as Page;
  await StealthScripts.mockCanvas(page);
  if (!captured) {
    throw new Error('Expected evaluateOnNewDocument callback');
  }
  return captured;
}

function createFakeCanvasEnv(options: { withDocument: boolean; tainted?: boolean }) {
  function TestContext2D(this: FakeContext2DInstance, canvas: FakeCanvasInstance) {
    this.canvas = canvas;
  }

  const nativeGetImageData = vi.fn(function (this: FakeContext2DInstance): FakeImageData {
    if (options.tainted) {
      throw new Error('SecurityError: tainted canvas');
    }
    return { data: new Uint8ClampedArray(this.canvas.pixels) };
  });

  const nativePutImageData = vi.fn(function (this: FakeContext2DInstance, img: FakeImageData) {
    this.canvas.putCalls += 1;
    this.canvas.pixels = new Uint8ClampedArray(img.data);
  });

  TestContext2D.prototype.getImageData = nativeGetImageData;
  TestContext2D.prototype.putImageData = nativePutImageData;

  function TestCanvas(
    this: FakeCanvasInstance,
    width = 1,
    height = 1,
    initialPixels = new Uint8ClampedArray([10, 20, 30, 255]),
  ) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(initialPixels);
    this.putCalls = 0;
    const ctx = new (TestContext2D as unknown as new (
      canvas: FakeCanvasInstance,
    ) => FakeContext2DInstance)(this);
    this.getContext = (type: string) => (type === '2d' ? ctx : null);
  }

  // Serializer observes actual canvas pixels so exporting before noise fails the assertion.
  const nativeToDataURL = vi.fn(function (this: FakeCanvasInstance): string {
    return `data:image/png;pixels=${Array.from(this.pixels).join(',')}`;
  });
  TestCanvas.prototype.toDataURL = nativeToDataURL;

  const createCanvas = (width: number, height: number, pixels: number[]) =>
    new (TestCanvas as unknown as new (
      w: number,
      h: number,
      p: Uint8ClampedArray,
    ) => FakeCanvasInstance)(width, height, new Uint8ClampedArray(pixels));

  const fakeDocument = options.withDocument
    ? {
        createElement: vi.fn((tag: string) => {
          if (tag !== 'canvas') {
            throw new Error(`Unexpected tag: ${tag}`);
          }
          return createCanvas(0, 0, [0, 0, 0, 0]);
        }),
      }
    : undefined;

  return {
    TestCanvas,
    TestContext2D,
    fakeDocument,
    nativeGetImageData,
    nativePutImageData,
    nativeToDataURL,
    createCanvas,
  };
}

describe('StealthScripts.mockCanvas single-pass XOR noise and 0x0/tainted canvas guards', () => {
  it('exports consistent single-pass noised pixels via clone canvas without mutating source pixels', async () => {
    const patchFn = await captureMockCanvasCallback();
    const g = globalThis as Record<string, unknown>;
    const savedCanvas = g.HTMLCanvasElement;
    const savedCtx2d = g.CanvasRenderingContext2D;
    const savedDocument = g.document;

    const env = createFakeCanvasEnv({ withDocument: true });
    g.HTMLCanvasElement = env.TestCanvas;
    g.CanvasRenderingContext2D = env.TestContext2D;
    g.document = env.fakeDocument;

    try {
      patchFn();

      const canvas = env.createCanvas(1, 1, [10, 20, 30, 255]);
      const expectedNoised = 'data:image/png;pixels=11,21,31,255';

      // Repeated exports must reflect perturbed pixels and never alternate back to clean pixels.
      expect(canvas.toDataURL()).toBe(expectedNoised);
      expect(canvas.toDataURL()).toBe(expectedNoised);
      expect(Array.from(canvas.pixels)).toEqual([10, 20, 30, 255]);
      expect(canvas.putCalls).toBe(0);

      // Direct getImageData read after export still sees single-pass noise, not double-XOR.
      const ctx = canvas.getContext('2d');
      expect(Array.from(ctx?.getImageData(0, 0, 1, 1).data ?? [])).toEqual([11, 21, 31, 255]);
    } finally {
      g.HTMLCanvasElement = savedCanvas;
      g.CanvasRenderingContext2D = savedCtx2d;
      g.document = savedDocument;
    }
  });

  it('restores original source pixels after serialization when document.createElement is unavailable', async () => {
    const patchFn = await captureMockCanvasCallback();
    const g = globalThis as Record<string, unknown>;
    const savedCanvas = g.HTMLCanvasElement;
    const savedCtx2d = g.CanvasRenderingContext2D;
    const savedDocument = g.document;

    const env = createFakeCanvasEnv({ withDocument: false });
    g.HTMLCanvasElement = env.TestCanvas;
    g.CanvasRenderingContext2D = env.TestContext2D;
    g.document = undefined;

    try {
      patchFn();

      const canvas = env.createCanvas(1, 1, [10, 20, 30, 255]);
      const expectedNoised = 'data:image/png;pixels=11,21,31,255';

      expect(canvas.toDataURL()).toBe(expectedNoised);
      expect(Array.from(canvas.pixels)).toEqual([10, 20, 30, 255]);
      expect(canvas.toDataURL()).toBe(expectedNoised);
      expect(Array.from(canvas.pixels)).toEqual([10, 20, 30, 255]);
    } finally {
      g.HTMLCanvasElement = savedCanvas;
      g.CanvasRenderingContext2D = savedCtx2d;
      g.document = savedDocument;
    }
  });

  it('skips getImageData for 0x0 canvases and delegates directly to native toDataURL', async () => {
    const patchFn = await captureMockCanvasCallback();
    const g = globalThis as Record<string, unknown>;
    const savedCanvas = g.HTMLCanvasElement;
    const savedCtx2d = g.CanvasRenderingContext2D;
    const savedDocument = g.document;

    const env = createFakeCanvasEnv({ withDocument: true });
    g.HTMLCanvasElement = env.TestCanvas;
    g.CanvasRenderingContext2D = env.TestContext2D;
    g.document = env.fakeDocument;

    try {
      patchFn();

      const zeroCanvas = env.createCanvas(0, 0, []);
      const result = zeroCanvas.toDataURL('image/png');

      expect(result).toBe('data:image/png;pixels=');
      expect(env.nativeGetImageData).not.toHaveBeenCalled();
      expect(env.nativeToDataURL).toHaveBeenCalledTimes(1);
      expect(env.nativeToDataURL).toHaveBeenCalledWith('image/png');
    } finally {
      g.HTMLCanvasElement = savedCanvas;
      g.CanvasRenderingContext2D = savedCtx2d;
      g.document = savedDocument;
    }
  });

  it('falls back to the preserved native toDataURL when getImageData throws on a tainted canvas', async () => {
    const patchFn = await captureMockCanvasCallback();
    const g = globalThis as Record<string, unknown>;
    const savedCanvas = g.HTMLCanvasElement;
    const savedCtx2d = g.CanvasRenderingContext2D;
    const savedDocument = g.document;

    // Configure throwing getImageData and native toDataURL BEFORE installing the patch.
    const env = createFakeCanvasEnv({ withDocument: true, tainted: true });
    g.HTMLCanvasElement = env.TestCanvas;
    g.CanvasRenderingContext2D = env.TestContext2D;
    g.document = env.fakeDocument;

    try {
      patchFn();

      const taintedCanvas = env.createCanvas(1, 1, [40, 50, 60, 255]);
      const result = taintedCanvas.toDataURL('image/png', 0.9);

      expect(env.nativeGetImageData).toHaveBeenCalledTimes(1);
      expect(env.nativeToDataURL).toHaveBeenCalledTimes(1);
      expect(env.nativeToDataURL).toHaveBeenCalledWith('image/png', 0.9);
      expect(result).toBe('data:image/png;pixels=40,50,60,255');
    } finally {
      g.HTMLCanvasElement = savedCanvas;
      g.CanvasRenderingContext2D = savedCtx2d;
      g.document = savedDocument;
    }
  });
});
