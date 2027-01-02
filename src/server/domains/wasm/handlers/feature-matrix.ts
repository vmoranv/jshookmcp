import { probeCommand, type ProbeResult } from '@modules/external/ToolProbe';
import type { ToolRegistry } from '@modules/external/ToolRegistry';
import type { WasmModuleStructure } from './module-structure';

type WasmFeatureEvidence = {
  feature: string;
  source: 'target_features' | 'structure';
  detail: string;
};

const TARGET_FEATURE_ALIASES = new Map([
  ['simd128', 'simd'],
  ['simd', 'simd'],
  ['atomics', 'threads'],
  ['threads', 'threads'],
  ['reference-types', 'reference-types'],
  ['exception-handling', 'exceptions'],
  ['exceptions', 'exceptions'],
  ['gc', 'gc'],
  ['memory64', 'memory64'],
  ['multi-memory', 'multi-memory'],
  ['multimemory', 'multi-memory'],
  ['bulk-memory', 'bulk-memory'],
  ['relaxed-simd', 'relaxed-simd'],
  ['tail-call', 'tail-call'],
  ['component-model', 'component-model'],
]);

export function inferBinaryFeatures(structure: WasmModuleStructure) {
  const targetFeatures = structure.customSections.flatMap(
    (section) => section.targetFeatures ?? [],
  );
  const binaryEvidence: WasmFeatureEvidence[] = [];
  const declared = new Set<string>();
  for (const target of targetFeatures) {
    const feature = TARGET_FEATURE_ALIASES.get(target.name);
    if (target.prefix !== '+' || !feature || declared.has(feature)) continue;
    declared.add(feature);
    binaryEvidence.push({
      feature,
      source: 'target_features',
      detail: `target_features declared +${target.name}`,
    });
  }

  function recordUsage(feature: string, detail: string) {
    binaryEvidence.push({ feature, source: 'structure', detail });
  }

  const importedMemories = structure.imports.filter((entry) => entry.kind === 'memory');
  const memoryCount = structure.memories.length + importedMemories.length;
  if (
    structure.memories.some((memory) => memory.limits.shared) ||
    importedMemories.some((memory) => memory.limits?.shared)
  ) {
    recordUsage('threads', 'module declares or imports a shared memory');
  }
  if (memoryCount > 1) {
    recordUsage('multi-memory', `module declares or imports ${memoryCount} memories`);
  }
  if (structure.imports.some((entry) => entry.kind === 'tag')) {
    recordUsage('exceptions', 'module imports an exception tag');
  }

  const valueTypes = [
    ...structure.types.flatMap((type) => [...type.params, ...type.results]),
    ...structure.globals.map((global) => global.valueType),
    ...structure.tables.map((table) => table.elementType),
    ...structure.imports.flatMap((entry) => [entry.elementType, entry.valueType]),
  ];
  if (valueTypes.some((type) => type?.name === 'v128')) {
    recordUsage('simd', 'module surface contains the v128 value type');
  }
  if (valueTypes.some((type) => type?.name === 'externref')) {
    recordUsage('reference-types', 'module surface contains externref');
  }

  return {
    binaryUsed: binaryEvidence
      .filter((entry) => entry.source === 'structure')
      .map((entry) => entry.feature)
      .toSorted(),
    binaryEvidence,
    targetFeatures,
    parser: {
      sectionCount: structure.sectionCount,
      parseErrors: structure.parseErrors,
      importCount: structure.importCount,
      exportCount: structure.exportCount,
      memoryCount,
      functionCount: structure.functionCountTotal,
    },
  };
}

export function buildRuntimeSupport(bytes: Buffer, probeRuntime: boolean) {
  if (!probeRuntime || typeof WebAssembly === 'undefined') {
    return {
      engine: 'node',
      probed: false,
      supported: null,
      reason: probeRuntime
        ? 'WebAssembly unavailable in Node.'
        : 'Runtime probe disabled by caller.',
    };
  }

  try {
    const supported = WebAssembly.validate(bytes);
    return {
      engine: 'node',
      probed: true,
      supported,
      ...(supported ? {} : { reason: 'Node WebAssembly.validate returned false.' }),
    };
  } catch (error) {
    return {
      engine: 'node',
      probed: true,
      supported: null,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

const WASM_TOOLS = [
  'wabt.wasm2wat',
  'wabt.wasm-decompile',
  'wabt.wasm-objdump',
  'binaryen.wasm-opt',
  'runtime.wasmtime',
  'runtime.wasmer',
] as const;

export async function buildExternalToolProbes(
  registry: ToolRegistry,
  includeExternalTools: boolean,
) {
  if (!includeExternalTools) return { probed: false, tools: {} };

  const probes = await Promise.all(
    WASM_TOOLS.map(async (name): Promise<[string, ProbeResult]> => {
      try {
        const spec = registry.getSpec(name);
        return [name, await probeCommand(spec.command, spec.versionArgs)];
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return [name, { available: false, reason }];
      }
    }),
  );
  return { probed: true, tools: Object.fromEntries(probes) };
}
