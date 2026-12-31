import { ToolError } from '@errors/ToolError';

// Offline calculation bounds. Actual device limits are available via webgpu_adapter_info.
export const MAX_TEXTURE_DIMENSION = 32768;
export const MAX_ARRAY_LAYERS = 2048;
export const MAX_MIP_LEVELS = Math.floor(Math.log2(MAX_TEXTURE_DIMENSION)) + 1;

type Block = readonly [width: number, height: number, bytes: number, feature?: string];

// Color formats with a defined texel block copy footprint. Depth/stencil copies
// require an aspect-specific layout and are deliberately outside this table.
const blocks = new Map<string, Block>([
  ['r8unorm', [1, 1, 1]],
  ['rg8unorm', [1, 1, 2]],
  ['r16float', [1, 1, 2]],
  ['rgba8unorm', [1, 1, 4]],
  ['rgba8unorm-srgb', [1, 1, 4]],
  ['bgra8unorm', [1, 1, 4]],
  ['bgra8unorm-srgb', [1, 1, 4]],
  ['rgb10a2unorm', [1, 1, 4]],
  ['rg16float', [1, 1, 4]],
  ['r32float', [1, 1, 4]],
  ['rgba16float', [1, 1, 8]],
  ['rg32float', [1, 1, 8]],
  ['rgba32float', [1, 1, 16]],
  ['bc1-rgba-unorm', [4, 4, 8, 'texture-compression-bc']],
  ['bc1-rgba-unorm-srgb', [4, 4, 8, 'texture-compression-bc']],
  ['bc3-rgba-unorm', [4, 4, 16, 'texture-compression-bc']],
  ['bc3-rgba-unorm-srgb', [4, 4, 16, 'texture-compression-bc']],
  ['bc5-rg-unorm', [4, 4, 16, 'texture-compression-bc']],
  ['bc7-rgba-unorm', [4, 4, 16, 'texture-compression-bc']],
  ['bc7-rgba-unorm-srgb', [4, 4, 16, 'texture-compression-bc']],
  ['etc2-rgb8unorm', [4, 4, 8, 'texture-compression-etc2']],
  ['etc2-rgba8unorm', [4, 4, 16, 'texture-compression-etc2']],
  ['astc-4x4-unorm', [4, 4, 16, 'texture-compression-astc']],
  ['astc-6x6-unorm', [6, 6, 16, 'texture-compression-astc']],
  ['astc-8x8-unorm', [8, 8, 16, 'texture-compression-astc']],
]);

export const TEXTURE_FORMATS = [...blocks.keys()];

function positiveInteger(name: string, value: unknown, maximum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maximum) {
    throw new ToolError('VALIDATION', name + ' must be an integer between 1 and ' + maximum + '.');
  }
  return value;
}

/** One copy per mip, with all array layers in a single copy. No GPU allocation. */
export function textureLayout(args: Record<string, unknown>) {
  const { format = 'rgba8unorm', arrayLayers = 1, mipLevelCount = 1 } = args;
  const block = typeof format === 'string' ? blocks.get(format) : undefined;
  if (!block) throw new ToolError('VALIDATION', 'Unsupported WebGPU color format.');
  const [blockWidth, blockHeight, blockBytes, feature] = block;
  const width = positiveInteger('width', args.width, MAX_TEXTURE_DIMENSION);
  const height = positiveInteger('height', args.height, MAX_TEXTURE_DIMENSION);
  const layers = positiveInteger('arrayLayers', arrayLayers, MAX_ARRAY_LAYERS);
  const maxLevels = 1 + Math.floor(Math.log2(Math.max(width, height)));
  const levelCount = positiveInteger('mipLevelCount', mipLevelCount, maxLevels);
  const requiredFeatures = new Set<string>();
  if (feature) requiredFeatures.add(feature);

  const mips = [];
  let bufferBytes = 0;
  let texelBytes = 0;
  for (let level = 0; level < levelCount; level++) {
    const mipWidth = Math.max(1, Math.floor(width / 2 ** level));
    const mipHeight = Math.max(1, Math.floor(height / 2 ** level));
    const blocksPerRow = Math.ceil(mipWidth / blockWidth);
    const rowsPerImage = Math.ceil(mipHeight / blockHeight);
    const tightBytesPerRow = blocksPerRow * blockBytes;
    const bytesPerRow = Math.ceil(tightBytesPerRow / 256) * 256;
    if (feature && (mipWidth % blockWidth || mipHeight % blockHeight)) {
      requiredFeatures.add('texture-compression-unaligned');
    }
    // WebGPU requires no trailing padding after the last block row of a copy.
    // The first term advances between array layers, the second advances between
    // block rows in the last layer, and the final term is the unpadded last row.
    const requiredBytes =
      bytesPerRow * rowsPerImage * (layers - 1) +
      bytesPerRow * (rowsPerImage - 1) +
      tightBytesPerRow;
    mips.push({
      level,
      width: mipWidth,
      height: mipHeight,
      copyWidth: mipWidth,
      copyHeight: mipHeight,
      blocksPerRow,
      rowsPerImage,
      tightBytesPerRow,
      bytesPerRow,
      offset: bufferBytes,
      requiredBytes,
    });
    bufferBytes += requiredBytes;
    texelBytes += layers * rowsPerImage * tightBytesPerRow;
  }
  return {
    format,
    arrayLayers: layers,
    blockWidth,
    blockHeight,
    blockBytes,
    requiredFeatures: [...requiredFeatures],
    mips,
    texelBytes,
    bufferBytes,
    paddingBytes: bufferBytes - texelBytes,
  };
}
