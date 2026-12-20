import { describe, expect, it, vi } from 'vitest';
import type { Page } from 'rebrowser-puppeteer-core';
import { StealthScripts } from '@modules/stealth/StealthScripts';

function captureMockCanvasCallback(): Promise<() => void> {
  return (async () => {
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
  })();
}

describe('StealthScripts.mockCanvas single-pass XOR noise and 0x0/tainted canvas guards', () => {
  it('applies 1-LSB noise once in toDataURL without double-XOR self-cancellation and guards 0x0/tainted canvases', async () => {
    const patchFn = await captureMockCanvasCallback();

    const g = globalThis as Record<string, unknown>;
    const savedCanvas = g.HTMLCanvasElement;
    const savedCtx2d = g.CanvasRenderingContext2D;

    function TestCanvas() {}
    function TestContext2D() {}

    const backingPixels = new Uint8ClampedArray([10, 20, 30, 255]);
    let putPixels: Uint8ClampedArray | undefined;

    TestContext2D.prototype.getImageData = function () {
      return { data: new Uint8ClampedArray(backingPixels) };
    };
    TestContext2D.prototype.putImageData = function (img: { data: Uint8ClampedArray }) {
      putPixels = new Uint8ClampedArray(img.data);
    };
    TestCanvas.prototype.toDataURL = function () {
      return 'data:image/png;base64,ok';
    };

    g.HTMLCanvasElement = TestCanvas;
    g.CanvasRenderingContext2D = TestContext2D;

    try {
      patchFn();

      const ctxInstance = new (TestContext2D as unknown as new () => Record<string, unknown>)();
      const canvasInstance = Object.assign(
        new (TestCanvas as unknown as new () => { toDataURL: () => string })(),
        {
          width: 1,
          height: 1,
          getContext: () => ctxInstance,
        },
      );

      const dataUrl = canvasInstance.toDataURL();
      expect(dataUrl).toBe('data:image/png;base64,ok');
      expect(Array.from(putPixels ?? [])).toEqual([10 ^ 1, 20 ^ 1, 30 ^ 1, 255]);

      const zeroCanvas = Object.assign(
        new (TestCanvas as unknown as new () => { toDataURL: () => string })(),
        {
          width: 0,
          height: 0,
          getContext: () => ({
            getImageData: () => {
              throw new Error('IndexSizeError: width is 0');
            },
            putImageData: () => undefined,
          }),
        },
      );
      expect(zeroCanvas.toDataURL()).toBe('data:image/png;base64,ok');

      TestContext2D.prototype.getImageData = function () {
        throw new Error('SecurityError: tainted canvas');
      };
      const taintedPatch = await captureMockCanvasCallback();
      taintedPatch();
      expect(canvasInstance.toDataURL()).toBe('data:image/png;base64,ok');
    } finally {
      g.HTMLCanvasElement = savedCanvas;
      g.CanvasRenderingContext2D = savedCtx2d;
    }
  });
});
