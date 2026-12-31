import { handleSafe, R, type ToolResponse } from '@server/domains/shared/ResponseBuilder';
import { argString } from '@server/domains/shared/parse-args';
import { getPageLockManager } from '@modules/webgpu/PageLockManager';
import { getShaderCompileCache } from '@modules/webgpu/ShaderCache';
import { extractShaderMetadata, extractShaderCostEstimate } from '@modules/webgpu/WgslParser';
import {
  isSpirv,
  decodeSpirvInput,
  parseSpirv,
  computeSpirvStats,
} from '@modules/webgpu/SpirvParser';
import { ensureDevice } from '@modules/webgpu/CDPIntegration';
import type { Page } from 'rebrowser-puppeteer-core';
import type { MCPServerContext } from '@server/domains/shared/registry';
import type { WebGPUDomainDependencies, ShaderMetadata } from '../types';

/** Runs in the page. Return plain data because WebIDL fields are prototype accessors. */
async function compileWgsl(code: string) {
  const cache = (window as Window & { __webgpuDeviceCache?: { device?: GPUDevice } })
    .__webgpuDeviceCache;
  const device = cache?.device;
  if (!device) throw new Error('WebGPU device cache unavailable.');

  // Keep these helpers inside the page function because page.evaluate serializes only this function.
  // oxlint-disable-next-line unicorn/consistent-function-scoping
  const stringifyError = (value: unknown): string => {
    if (value instanceof Error) return value.message.slice(0, 2048);
    return String(value).slice(0, 2048);
  };
  // oxlint-disable-next-line unicorn/consistent-function-scoping
  const emptyCompilationInfo = () => ({
    available: false,
    messageCount: 0,
    truncated: false,
    messages: [],
  });

  // Keep the validation scope short-lived so another user of this shared device
  // cannot accidentally receive this tool's validation error.
  const scoped =
    typeof device.pushErrorScope === 'function' && typeof device.popErrorScope === 'function';
  let scopePushed = false;
  let shader: GPUShaderModule | null = null;
  let creationError: string | null = null;
  let validationError: string | null = null;

  try {
    if (scoped) {
      device.pushErrorScope('validation');
      scopePushed = true;
    }
    shader = device.createShaderModule({ code });
  } catch (error) {
    creationError = stringifyError(error);
  } finally {
    if (scopePushed) {
      try {
        const error = await device.popErrorScope();
        validationError = error ? stringifyError(error.message ?? error) : null;
      } catch (error) {
        validationError = validationError ?? stringifyError(error);
      }
    }
  }

  if (!shader) {
    const error = creationError ?? validationError ?? 'GPUShaderModule creation failed.';
    return {
      compiled: false,
      validationError,
      compilationInfo: emptyCompilationInfo(),
      error,
    };
  }

  const getCompilationInfo = shader.getCompilationInfo;
  if (typeof getCompilationInfo !== 'function') {
    const error = creationError ?? validationError;
    return {
      compiled: scoped ? error === null : null,
      validationError,
      compilationInfo: emptyCompilationInfo(),
      error,
    };
  }

  let messages: Array<{
    type: string;
    message: string;
    lineNum: number;
    linePos: number;
    offset: number;
    length: number;
  }> = [];
  let compilationInfoError: string | null = null;
  try {
    const info = await shader.getCompilationInfo();
    messages = Array.from(info?.messages ?? [], (entry) => ({
      type: String(entry.type),
      message: String(entry.message),
      lineNum: Number(entry.lineNum),
      linePos: Number(entry.linePos),
      offset: Number(entry.offset),
      length: Number(entry.length),
    }));
  } catch (error) {
    compilationInfoError = stringifyError(error);
  }

  const firstError = messages.find((entry) => entry.type === 'error');
  const error = firstError?.message.slice(0, 2048) ?? compilationInfoError ?? validationError;
  return {
    compiled: error === null,
    validationError,
    compilationInfo: {
      available: compilationInfoError === null,
      messageCount: messages.length,
      truncated: messages.length > 64 || messages.some((entry) => entry.message.length > 2048),
      messages: messages.slice(0, 64).map((entry) => ({
        type: entry.type,
        message: entry.message.slice(0, 2048),
        lineNum: entry.lineNum,
        linePos: entry.linePos,
        offset: entry.offset,
        length: entry.length,
      })),
    },
    error,
  };
}

/**
 * Handler for webgpu_shader_compile tool
 * Compiles WGSL shader and extracts metadata (entry points, bindings, attributes)
 *
 * Supports two formats:
 *  - `wgsl`:  Compiled and validated on the real GPU via the browser WebGPU API.
 *             Metadata is extracted by the enhanced WGSL parser.
 *  - `spirv`: Static reflection only. Browsers cannot compile SPIR-V directly
 *             (WebGPU accepts only WGSL), so the SPIR-V binary is parsed for
 *             metadata and compilation is reported as skipped with a guidance
 *             note. Use an external tool (e.g. spirv-cross) to convert SPIR-V
 *             to WGSL when GPU-side validation is required.
 */
export class ShaderCompileHandler {
  private deps: WebGPUDomainDependencies;
  private pageLockManager = getPageLockManager();
  private compileCache = getShaderCompileCache();

  constructor(_ctx: MCPServerContext, deps: WebGPUDomainDependencies) {
    this.deps = deps;
  }

  async handle(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleSafe(async () => {
      const shaderCode = argString(args, 'shaderCode');
      if (!shaderCode) {
        throw new Error('Missing required argument: shaderCode');
      }

      const format = argString(args, 'format', 'wgsl');
      if (format !== 'wgsl' && format !== 'spirv') {
        throw new Error(`Unsupported format: "${format}". Only "wgsl" and "spirv" are supported.`);
      }

      if (format === 'spirv') {
        return this.handleSpirv(shaderCode);
      }

      const page = await this.getActivePage();
      if (!page) {
        throw new Error('No active page. Call browser_launch or browser_attach first.');
      }

      const pageId = page.url();

      // Acquire page lock to prevent concurrent GPU context access
      const result = await this.pageLockManager.withLock(pageId, async () => {
        // Ensure a cached adapter/device exists (shared across WebGPU tools).
        await ensureDevice(page);

        return page.evaluate(compileWgsl, shaderCode);
      });
      const { error, ...diagnostics } = result;
      if (error !== null) return R.fail(error, 'Shader compilation failed: ').json(diagnostics);

      // Only parsed source data is portable across device loss and page changes.
      const cacheKey = 'wgsl:' + shaderCode;
      const cached = this.compileCache.get(cacheKey);
      if (cached) return { ...cached, ...diagnostics, _cached: true };

      // Extract metadata from shader source (pure parsing, no GPU needed)
      const metadata = extractShaderMetadata(shaderCode);

      // Instruction-cost estimate (Fix 3) — static analysis, no GPU needed.
      const wgslCost = extractShaderCostEstimate(shaderCode);
      const costEstimate = {
        totalInstructions: wgslCost.totalInstructions,
        textureSamples: wgslCost.textureSamples,
        controlFlowComplexity: wgslCost.controlFlowComplexity,
        costScore: wgslCost.costScore,
        basis: 'wgsl-estimate',
      } as const;

      this.compileCache.set(cacheKey, { metadata, costEstimate });
      return { ...diagnostics, metadata, costEstimate };
    });
  }

  /**
   * SPIR-V path: pure static reflection (browsers cannot compile SPIR-V).
   * Validates the magic, parses reflection metadata, and reports compilation
   * as skipped with a conversion hint.
   */
  private handleSpirv(input: string): Record<string, unknown> {
    const decoded = decodeSpirvInput(input);
    if (decoded.format === 'invalid') {
      throw new Error(
        'SPIR-V input could not be decoded. Provide a hex string (e.g. "07230203..."), a base64 string, or ensure the magic number 0x07230203 is present.',
      );
    }

    if (!isSpirv(decoded.bytes)) {
      throw new Error(
        'Input is not a valid SPIR-V binary: magic 0x07230203 not found at offset 0.',
      );
    }

    const reflect = parseSpirv(decoded.bytes);

    // Instruction stats + cost estimate (Fix 3) from the decoded module.
    const stats = computeSpirvStats(reflect.instructions ?? []);
    const costEstimate = {
      totalInstructions: stats.totalInstructions,
      byOpcode: stats.byOpcode,
      textureSamples: stats.textureSamples,
      controlFlowComplexity: stats.controlFlowComplexity,
      costScore: stats.costScore,
      basis: 'spirv-opcode',
    } as const;

    // Map SPIR-V reflection into the ShaderMetadata shape so consumers get a
    // uniform structure regardless of input format. SPIR-V has many more
    // execution models than WebGPU's three shader stages; collapse the extras
    // to 'compute' (closest analog) so the WGSL-shaped entry point union holds.
    const metadata: ShaderMetadata = {
      entryPoints: reflect.entryPoints.map((ep) => ({
        name: ep.name,
        stage: ep.stage === 'vertex' ? 'vertex' : ep.stage === 'fragment' ? 'fragment' : 'compute',
      })),
      uniforms: reflect.bindings.map((b) => ({ name: b.name, binding: b.binding, group: b.group })),
      attributes: reflect.locations.map((l) => ({ name: l.name, location: l.location })),
      structs: reflect.structs.map((s) => ({ name: s.name, fields: s.fields })),
      bindingsByType: {},
      parseWarnings: reflect.warnings,
      format: 'spirv',
    };

    return {
      compiled: false,
      compilationSkippedReason:
        'Browsers cannot compile SPIR-V directly (WebGPU accepts only WGSL). Use spirv-cross or spirv-tools to convert SPIR-V to WGSL for GPU-side compilation.',
      reflected: true,
      spirvInfo: {
        versionMajor: reflect.versionMajor,
        versionMinor: reflect.versionMinor,
        generator: reflect.generator,
        bound: reflect.bound,
      },
      metadata,
      costEstimate,
    };
  }

  private async getActivePage(): Promise<Page | null> {
    if (!this.deps.pageController) {
      return null;
    }

    try {
      return await this.deps.pageController.getActivePage();
    } catch {
      return null;
    }
  }
}
