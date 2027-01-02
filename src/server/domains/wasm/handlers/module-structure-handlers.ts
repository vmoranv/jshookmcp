/** Shared binary reader for wasm_inspect and wasm_feature_matrix. */
import { readFile } from 'node:fs/promises';
import { argBool, argStringRequired } from '@server/domains/shared/parse-args';
import { ExternalToolHandlersBase } from './external-base';
import {
  buildExternalToolProbes,
  buildRuntimeSupport,
  inferBinaryFeatures,
} from './feature-matrix';
import { inspectModuleStructure } from './module-structure';

export class ModuleStructureHandlers extends ExternalToolHandlersBase {
  handleWasmInspect(args: Record<string, unknown>) {
    return this.inspectFile(args, 'structure');
  }

  handleWasmFeatureMatrix(args: Record<string, unknown>) {
    return this.inspectFile(args, 'features');
  }

  private async inspectFile(args: Record<string, unknown>, view: 'structure' | 'features') {
    const inputPath = argStringRequired(args, 'inputPath');
    let bytes: Buffer;
    try {
      bytes = await readFile(inputPath);
    } catch (error) {
      return this.fail(
        'Failed to read wasm file: ' + (error instanceof Error ? error.message : String(error)),
      );
    }

    try {
      const structure = inspectModuleStructure(bytes);
      const file = { inputPath, byteSize: bytes.length };
      if (view === 'structure') return this.ok({ ...file, ...structure });

      const probeRuntime = argBool(args, 'probeRuntime', true);
      const includeExternalTools = argBool(args, 'includeExternalTools', false);
      return this.ok({
        ...file,
        ...inferBinaryFeatures(structure),
        runtimeSupported: buildRuntimeSupport(bytes, probeRuntime),
        externalTools: await buildExternalToolProbes(this.state.registry, includeExternalTools),
        limitations: [
          'binaryUsed covers recognized structural features only. Function bodies are skipped.',
          'target_features records compiler declarations, including feature prohibitions.',
          'runtimeSupported reports whole-module validation in local Node. Invalid binaries can also fail validation.',
          'External probes check tool versions only. The module is never instantiated or passed to a CLI.',
        ],
      });
    } catch (error) {
      return this.fail(error instanceof Error ? error.message : String(error));
    }
  }
}
