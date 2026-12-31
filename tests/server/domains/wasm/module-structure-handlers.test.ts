import { beforeEach, describe, expect, it, vi } from 'vitest';

const readFileMock = vi.fn();
vi.mock('node:fs/promises', () => ({
  readFile: (...args: unknown[]) => readFileMock(...(args as never[])),
}));

import { ExternalToolHandlers } from '@server/domains/wasm/handlers/external-tool-handlers';
import { WasmToolHandlers } from '@server/domains/wasm/index';
import { probeCommand } from '@modules/external/ToolProbe';

import type { WasmSharedState } from '@server/domains/wasm/handlers/shared';
import { parseJson } from '@tests/server/domains/shared/mock-factories';

vi.mock('@modules/external/ToolProbe', () => ({ probeCommand: vi.fn() }));

const WASM_HEADER = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

function leb128(n: number): Buffer {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return Buffer.from(out);
}

function makeSection(id: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([id]), leb128(body.length), body]);
}

/** A minimal but non-trivial module: 1 export + 1 memory. */
function minimalModule(): Buffer {
  const memBody = Buffer.concat([leb128(1), Buffer.from([0x00]), leb128(1)]); // 1 mem, min 1
  const exportName = Buffer.from('memory', 'utf8');
  const exportBody = Buffer.concat([
    leb128(1),
    leb128(exportName.length),
    exportName,
    Buffer.from([0x02]), // memory kind
    leb128(0),
  ]);
  return Buffer.concat([WASM_HEADER, makeSection(5, memBody), makeSection(7, exportBody)]);
}

function targetFeaturesSection(features: string[]): Buffer {
  const sectionName = Buffer.from('target_features');
  const parts = [leb128(sectionName.length), sectionName, leb128(features.length)];
  for (const feature of features) {
    const name = Buffer.from(feature.slice(1));
    parts.push(Buffer.from(feature[0]!), leb128(name.length), name);
  }
  return makeSection(0, Buffer.concat(parts));
}

function createHandlers(): ExternalToolHandlers {
  const state: WasmSharedState = {
    collector: {} as never,
    runner: { run: vi.fn(), probeAll: vi.fn() },
  } as unknown as WasmSharedState;
  return new ExternalToolHandlers(state);
}

describe('ExternalToolHandlers — wasm_inspect', () => {
  it('returns structured module surface for a valid wasm binary', async () => {
    readFileMock.mockResolvedValueOnce(minimalModule());
    const handlers = createHandlers();
    const body = parseJson<{
      success: boolean;
      byteSize: number;
      exportCount: number;
      exports: Array<{ name: string; kind: string; index: number }>;
      memories: Array<{ limits: { min: number; shared: boolean } }>;
      honestBoundary: string;
    }>(await handlers.handleWasmInspect({ inputPath: 'mod.wasm' }));

    expect(body.success).toBe(true);
    expect(body.byteSize).toBe(minimalModule().length);
    expect(body.exportCount).toBe(1);
    expect(body.exports[0]).toMatchObject({ name: 'memory', kind: 'memory', index: 0 });
    expect(body.memories[0]!.limits).toEqual({ min: 1, shared: false });
    expect(body.honestBoundary).toContain('Structure only');
  });

  it('fails cleanly when the file cannot be read', async () => {
    readFileMock.mockRejectedValueOnce(new Error('ENOENT: no such file'));
    const handlers = createHandlers();
    const body = parseJson<{ success: boolean; error: string }>(
      await handlers.handleWasmInspect({ inputPath: 'missing.wasm' }),
    );
    expect(body.success).toBe(false);
    expect(body.error).toContain('Failed to read wasm file');
  });

  it('fails cleanly when the bytes are not a wasm binary', async () => {
    readFileMock.mockResolvedValueOnce(Buffer.from('not wasm'));
    const handlers = createHandlers();
    const body = parseJson<{ success: boolean; error: string }>(
      await handlers.handleWasmInspect({ inputPath: 'bad.bin' }),
    );
    expect(body.success).toBe(false);
    expect(body.error).toContain('magic header');
  });
});

describe('WasmToolHandlers — wasm_feature_matrix', () => {
  beforeEach(() => {
    vi.mocked(probeCommand).mockReset();
  });

  async function inspect(bytes: Buffer, options: Record<string, unknown> = {}) {
    readFileMock.mockResolvedValueOnce(bytes);
    const handlers = new WasmToolHandlers({} as never);
    return parseJson(
      await handlers.handleWasmFeatureMatrixTool({ inputPath: 'features.wasm', ...options }),
    );
  }

  it('keeps declarations and prohibited features separate from structural usage', async () => {
    const bytes = Buffer.concat([
      WASM_HEADER,
      targetFeaturesSection(['+simd128', '-gc', '+constructor', '+__proto__']),
    ]);
    expect(await inspect(bytes)).toMatchObject({
      success: true,
      binaryUsed: [],
      binaryEvidence: [{ feature: 'simd', source: 'target_features' }],
      targetFeatures: [
        { name: 'simd128', prefix: '+' },
        { name: 'gc', prefix: '-' },
        { name: 'constructor', prefix: '+' },
        { name: '__proto__', prefix: '+' },
      ],
      runtimeSupported: { probed: true, supported: true },
      externalTools: { probed: false, tools: {} },
    });
    expect(probeCommand).not.toHaveBeenCalled();
  });

  it('counts shared imported memory after an imported global together with defined memory', async () => {
    const imports = Buffer.concat([
      leb128(2),
      Buffer.from([1, 0x6d, 1, 0x67, 3, 0x6f, 0]), // m.g: immutable externref
      Buffer.from([1, 0x6d, 1, 0x61, 2, 3, 1, 2]), // m.a: shared memory, 1 to 2 pages
    ]);
    const bytes = Buffer.concat([
      WASM_HEADER,
      makeSection(2, imports),
      makeSection(5, Buffer.from([1, 0, 1])),
    ]);
    expect(await inspect(bytes, { probeRuntime: false })).toMatchObject({
      success: true,
      binaryUsed: ['multi-memory', 'reference-types', 'threads'],
      parser: { importCount: 2, memoryCount: 2, parseErrors: [] },
      runtimeSupported: { probed: false, supported: null },
    });
  });

  it('checks only the selected Wasm tool versions and isolates failed checks', async () => {
    vi.mocked(probeCommand).mockImplementation(async (command) => {
      if (command === 'wasmtime') throw new Error('version check failed');
      if (command === 'wasm2wat') return { available: true, version: '1.0' };
      return { available: false, reason: 'missing' };
    });
    const bytes = Buffer.concat([
      WASM_HEADER,
      makeSection(1, Buffer.from([1, 0x60, 1, 0x7b, 0])), // (v128) -> ()
      makeSection(5, Buffer.from([1, 3, 1, 2])),
      targetFeaturesSection(['+simd128']),
    ]);
    expect(await inspect(bytes, { includeExternalTools: true })).toMatchObject({
      success: true,
      binaryUsed: ['simd', 'threads'],
      binaryEvidence: expect.arrayContaining([
        expect.objectContaining({ feature: 'simd', source: 'structure' }),
        expect.objectContaining({ feature: 'simd', source: 'target_features' }),
      ]),
      runtimeSupported: { probed: true, supported: true },
      externalTools: {
        probed: true,
        tools: {
          'wabt.wasm2wat': { available: true, version: '1.0' },
          'runtime.wasmtime': { available: false, reason: 'version check failed' },
          'binaryen.wasm-opt': { available: false, reason: 'missing' },
        },
      },
    });
    expect(vi.mocked(probeCommand).mock.calls).toEqual([
      ['wasm2wat', ['--version']],
      ['wasm-decompile', ['--version']],
      ['wasm-objdump', ['--version']],
      ['wasm-opt', ['--version']],
      ['wasmtime', ['--version']],
      ['wasmer', ['--version']],
    ]);
  });

  it('keeps the parser result when Node rejects the module', async () => {
    const bytes = Buffer.from(WASM_HEADER);
    bytes[4] = 2;
    expect(await inspect(bytes)).toMatchObject({
      success: true,
      binaryUsed: [],
      runtimeSupported: { probed: true, supported: false },
    });
  });

  it('returns a file error before any optional external probes', async () => {
    expect(await inspect(Buffer.from('bad'), { includeExternalTools: true })).toMatchObject({
      success: false,
      error: expect.stringContaining('magic header'),
    });
    expect(probeCommand).not.toHaveBeenCalled();
  });
});
