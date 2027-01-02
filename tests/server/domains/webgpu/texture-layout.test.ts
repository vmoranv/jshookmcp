import { describe, expect, it } from 'vitest';
import { textureLayout, MAX_TEXTURE_DIMENSION } from '@modules/webgpu/TextureLayout';
import { WebGPUHandlers } from '@server/domains/webgpu/index';
import { ResponseBuilder } from '@server/domains/shared/ResponseBuilder';
import type { MCPServerContext } from '@server/domains/shared/registry';

describe('textureLayout', () => {
  it('plans uncompressed array layers with aligned rows and an unpadded final row', () => {
    const result = textureLayout({ width: 17, height: 3, arrayLayers: 2 });
    const mip = result.mips[0];

    expect(mip).toMatchObject({
      width: 17,
      height: 3,
      copyWidth: 17,
      copyHeight: 3,
      blocksPerRow: 17,
      rowsPerImage: 3,
      tightBytesPerRow: 68,
      bytesPerRow: 256,
      requiredBytes: 1348,
      offset: 0,
    });
    expect(result.requiredFeatures).toEqual([]);
    expect(result.texelBytes).toBe(408);
    expect(result.bufferBytes).toBe(1348);
    expect(result.paddingBytes).toBe(940);
  });

  it('uses compressed block rows and advertises unaligned compressed copies', () => {
    const result = textureLayout({
      width: 7,
      height: 5,
      format: 'bc7-rgba-unorm',
      arrayLayers: 2,
    });
    const mip = result.mips[0];

    expect(result.requiredFeatures).toEqual([
      'texture-compression-bc',
      'texture-compression-unaligned',
    ]);
    expect(mip).toMatchObject({
      copyWidth: 7,
      copyHeight: 5,
      blocksPerRow: 2,
      rowsPerImage: 2,
      tightBytesPerRow: 32,
      bytesPerRow: 256,
      requiredBytes: 800,
    });
    expect(result.texelBytes).toBe(128);
    expect(result.paddingBytes).toBe(672);
  });

  it('checks every mip for compressed alignment and keeps required features unique', () => {
    const result = textureLayout({
      width: 8,
      height: 8,
      format: 'bc7-rgba-unorm',
      mipLevelCount: 4,
    });

    expect(result.mips.map((mip) => [mip.width, mip.height])).toEqual([
      [8, 8],
      [4, 4],
      [2, 2],
      [1, 1],
    ]);
    expect(result.requiredFeatures).toEqual([
      'texture-compression-bc',
      'texture-compression-unaligned',
    ]);
    expect(new Set(result.requiredFeatures).size).toBe(result.requiredFeatures.length);
  });

  it('chains mip offsets using each copy footprint', () => {
    const result = textureLayout({ width: 4, height: 4, arrayLayers: 2, mipLevelCount: 3 });

    expect(
      result.mips.map((mip) => ({ offset: mip.offset, requiredBytes: mip.requiredBytes })),
    ).toEqual([
      { offset: 0, requiredBytes: 1808 },
      { offset: 1808, requiredBytes: 776 },
      { offset: 2584, requiredBytes: 260 },
    ]);
    expect(result.bufferBytes).toBe(2844);
    expect(result.mips.every((mip) => mip.offset % result.blockBytes === 0)).toBe(true);
  });

  it('rejects invalid dimensions, format and mip count', () => {
    expect(() => textureLayout({ width: 0, height: 1 })).toThrow(/width/);
    expect(() => textureLayout({ width: 1.5, height: 1 })).toThrow(/width/);
    expect(() => textureLayout({ width: 1, height: 1, format: 'depth24plus' })).toThrow(/format/i);
    expect(() => textureLayout({ width: 1, height: 1, mipLevelCount: 2 })).toThrow(/mipLevelCount/);
    expect(() => textureLayout({ width: MAX_TEXTURE_DIMENSION + 1, height: 1 })).toThrow(/width/);
  });
});

describe('webgpu_texture_layout handler', () => {
  it('is callable without a browser because it is an offline plan', async () => {
    const handlers = new WebGPUHandlers({} as MCPServerContext);
    const response = await handlers.webgpu_texture_layout({ width: 2, height: 2 });
    const result = ResponseBuilder.parse(response);

    expect(result.success).toBe(true);
    expect(result.format).toBe('rgba8unorm');
    expect(result.mips[0].bytesPerRow).toBe(256);
  });
});
