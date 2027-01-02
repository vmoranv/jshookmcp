import type { Tool } from '@modelcontextprotocol/server';
import {
  MAX_ARRAY_LAYERS,
  MAX_MIP_LEVELS,
  MAX_TEXTURE_DIMENSION,
  TEXTURE_FORMATS,
} from '@modules/webgpu/TextureLayout';

export const webgpuTools: Tool[] = [
  {
    name: 'webgpu_adapter_info',
    description:
      'Get WebGPU adapter information and optionally compare adapter and enabled device features and limits, WGSL extensions and preferred canvas format.',
    inputSchema: {
      type: 'object',
      properties: {
        includeCapabilities: {
          type: 'boolean',
          default: false,
          description:
            'Include adapter features and limits, the cached device’s enabled features and limits, WGSL language features and preferred canvas format.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'webgpu_shader_compile',
    description:
      'Compile a WGSL shader and report validation errors, compiler messages with source locations, entry points and bindings. Also supports offline SPIR-V reflection.',
    inputSchema: {
      type: 'object',
      properties: {
        shaderCode: {
          type: 'string',
          description: 'WGSL shader source code',
        },
        format: {
          type: 'string',
          enum: ['wgsl', 'spirv'],
          description:
            'Shader format. "wgsl": compiled and validated on the real GPU via the browser WebGPU API. "spirv": static reflection only (browsers cannot compile SPIR-V directly; metadata is extracted by a zero-dependency binary parser). Provide SPIR-V as a hex or base64-encoded string.',
        },
      },
      required: ['shaderCode'],
      additionalProperties: false,
    },
  },
  {
    name: 'webgpu_shader_disassemble',
    description:
      'Parse WGSL or SPIR-V shader into AST and generate human-readable disassembly. Used for reverse engineering shader logic. SPIR-V input (hex/base64) is reflected into entry points, bindings, structs, and locations without compilation.',
    inputSchema: {
      type: 'object',
      properties: {
        shaderCode: {
          type: 'string',
          description:
            'Shader source code (WGSL text) or SPIR-V binary (hex/base64-encoded string)',
        },
        format: {
          type: 'string',
          enum: ['wgsl', 'spirv'],
          description: 'Shader format',
        },
      },
      required: ['shaderCode'],
      additionalProperties: false,
    },
  },
  {
    name: 'webgpu_timing_analysis',
    description:
      'GPU timing analysis for side-channel detection. Measures GPU command execution time variance to detect cache-based side-channel attacks (Graz University 2025 research).',
    inputSchema: {
      type: 'object',
      properties: {
        iterations: {
          type: 'number',
          description: 'Number of timing samples to collect',
          minimum: 1,
          maximum: 10000,
        },
        detectAnomalies: {
          type: 'boolean',
          description: 'Detect timing anomalies that may indicate side-channel attacks',
        },
      },
      required: ['iterations'],
      additionalProperties: false,
    },
  },
  {
    name: 'webgpu_frame_timing',
    description:
      'Measure per-frame CPU and GPU cost over a rAF loop using GPU timestamp queries (device.limits.timestampPeriod conversion). Answers "how long did the GPU take" and "CPU-bound vs GPU-bound". Degrades to CPU round-trip timing with precision=cpu-roundtrip when the timestamp-query feature is unavailable.',
    inputSchema: {
      type: 'object',
      properties: {
        frameCount: {
          type: 'number',
          description: 'Number of frames to measure (default 60)',
          minimum: 1,
          maximum: 10000,
        },
        includeTimestamps: {
          type: 'boolean',
          description: 'Include per-frame timing breakdown (default true)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'webgpu_memory_layout',
    description:
      'Analyze GPU memory allocations and buffer usage. Identifies memory layout patterns that may be vulnerable to side-channel attacks. With track=true, snapshots are stored on the shared state board (webgpu_memory_<canvasId>) and the response includes the delta vs the previous snapshot plus the growth rate in KB/s.',
    inputSchema: {
      type: 'object',
      properties: {
        track: {
          type: 'boolean',
          description:
            'Store a memory snapshot and report delta/growth-rate vs the previous reading (default false)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'webgpu_texture_layout',
    description:
      'Plan a 2D texture or array copy offline. Reports mip offsets, compressed blocks, 256-byte buffer row pitch, required features and padding for copyTextureToBuffer or copyBufferToTexture. Sizes describe linear copies, not GPU heap usage.',
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        width: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_TEXTURE_DIMENSION,
          description: 'Base width in texels.',
        },
        height: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_TEXTURE_DIMENSION,
          description: 'Base height in texels.',
        },
        format: {
          type: 'string',
          enum: TEXTURE_FORMATS,
          default: 'rgba8unorm',
          description: 'WebGPU color texture format.',
        },
        arrayLayers: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_ARRAY_LAYERS,
          default: 1,
          description: 'Number of 2D layers per mip.',
        },
        mipLevelCount: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_MIP_LEVELS,
          default: 1,
          description: 'Levels starting at mip 0, up to the full chain for the base dimensions.',
        },
      },
      required: ['width', 'height'],
      additionalProperties: false,
    },
  },
  {
    name: 'webgpu_capture_commands',
    description:
      'Capture GPU command queue submissions (render passes, compute dispatches). Used for analyzing GPU workload and detecting malicious shader behavior.',
    inputSchema: {
      type: 'object',
      properties: {
        captureCount: {
          type: 'number',
          description: 'Number of command submissions to capture',
          minimum: 1,
          maximum: 10000,
        },
      },
      required: ['captureCount'],
      additionalProperties: false,
    },
  },
  {
    name: 'webgpu_shader_source_capture',
    description:
      'Capture WGSL shader sources a running app compiles via GPUDevice.createShaderModule — the only artifact revealing what a compute/render pipeline computes (e.g. physics vs. cryptominer). Pairs with webgpu_capture_commands to reconstruct what data each draw/dispatch operated on.',
    inputSchema: {
      type: 'object',
      properties: {
        captureCount: {
          type: 'number',
          description: 'Number of shader compilations to capture before returning',
          minimum: 1,
          maximum: 10000,
        },
        timeoutMs: {
          type: 'number',
          description:
            'Max wait in ms (returns early once captureCount shaders are captured). Default 5000.',
          minimum: 100,
          maximum: 120000,
        },
      },
      required: ['captureCount'],
      additionalProperties: false,
    },
  },
  {
    name: 'webgpu_error_capture',
    description:
      'Capture WebGPU validation/out-of-memory/internal errors the target app swallows (via device uncapturederror), plus the current device.lost state. Optionally wraps createBuffer/createTexture in error scopes to attribute failures to specific calls. Surfaces the real diagnostics behind "empty buffer" / "zero draw call" symptoms.',
    inputSchema: {
      type: 'object',
      properties: {
        captureCount: {
          type: 'number',
          description: 'Maximum number of errors to capture before returning',
          minimum: 1,
          maximum: 10000,
        },
        timeoutMs: {
          type: 'number',
          description:
            'Max wait in ms (returns early once captureCount errors are captured). Default 5000.',
          minimum: 100,
          maximum: 120000,
        },
        wrapAllocations: {
          type: 'boolean',
          description:
            'Wrap createBuffer/createTexture in push/pop error scopes to attribute validation failures to specific calls',
        },
      },
      required: ['captureCount'],
      additionalProperties: false,
    },
  },
  {
    name: 'webgpu_pipeline_dump',
    description:
      'Enumerate active render/compute pipelines, bind-group layouts, and render-pass descriptors by hooking GPUDevice createRenderPipeline / createComputePipeline / createBindGroupLayout (plus async variants). Captures the full descriptor (vertex/fragment entry points, buffer stride/attributes, bind-group layout entries, visibility) so a captured bindGroups index can be resolved to actual resources.',
    inputSchema: {
      type: 'object',
      properties: {
        captureCount: {
          type: 'number',
          description: 'Number of pipeline/layout creations to capture before returning',
          minimum: 1,
          maximum: 10000,
        },
        timeoutMs: {
          type: 'number',
          description:
            'Max wait in ms (returns early once captureCount pipelines are captured). Default 5000.',
          minimum: 100,
          maximum: 120000,
        },
      },
      required: ['captureCount'],
      additionalProperties: false,
    },
  },
];
