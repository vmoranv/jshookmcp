import type { ObfuscationClassifier, ObfuscationType, VMFeatures } from '@internal-types/index';
import { logger } from '@utils/logger';
import { JSVMPDeobfuscator } from '@modules/deobfuscator/JSVMPDeobfuscator';

/**
 * Maximum source length (64 KiB) inlined into `toolRecommendations[].suggestedArgs.code`.
 * Larger inputs omit the raw source to prevent duplicating multi-megabyte bundles in results.
 */
export const MAX_INLINE_SUGGESTED_CODE_CHARS = 64 * 1024;

/** Minimum interior character span for an embedded WASM bytecode `Uint8Array([...])`. */
const WASM_LARGE_ARRAY_MIN_CHARS = 8_000;

/** Minimum total file size before a generic numeric array counts as embedded WASM bytecode. */
const WASM_LARGE_FILE_MIN_CHARS = 12_000;

/** Character sample length scanned when testing for JSFuck-only syntax. */
const JSFUCK_SAMPLE_MAX_CHARS = 1_000;

/** Bounded lookahead window (chars) for two-part structural heuristics to avoid ReDoS. */
const MAX_PATTERN_WINDOW_CHARS = 16_384;

/** Maximum start-marker occurrences inspected per bounded two-part heuristic. */
const MAX_PATTERN_START_CHECKS = 64;

/**
 * Count regex hits, bailing out as soon as `threshold` is exceeded. `match`
 * with a /g regex materialises every hit just to answer a boolean.
 *
 * @param code - Source text to scan.
 * @param regex - Global regular expression to execute.
 * @param threshold - Exclusive count threshold.
 * @returns `true` if the regex matches strictly more than `threshold` times.
 */
function exceedsMatchThreshold(code: string, regex: RegExp, threshold: number): boolean {
  let count = 0;
  for (let m = regex.exec(code); m !== null; m = regex.exec(code)) {
    if (++count > threshold) return true;
  }
  return false;
}

/**
 * Check whether `endRe` appears within `maxWindowChars` after a match of `startRe`
 * without using unbounded `[\s\S]*?` backtracking across large files.
 *
 * @param code - Source text to inspect.
 * @param startRe - Global regular expression matching the opening marker.
 * @param endRe - Regular expression matching the follow-up marker inside the window.
 * @param maxWindowChars - Maximum distance (in characters) to search after each start hit.
 * @returns `true` if a bounded pair is found within the check limit.
 */
function hasBoundedSequence(
  code: string,
  startRe: RegExp,
  endRe: RegExp,
  maxWindowChars: number = MAX_PATTERN_WINDOW_CHARS,
): boolean {
  let checks = 0;
  for (let m = startRe.exec(code); m !== null; m = startRe.exec(code)) {
    const startIdx = m.index + m[0].length;
    const windowSlice = code.slice(startIdx, startIdx + maxWindowChars);
    if (endRe.test(windowSlice)) {
      return true;
    }
    if (++checks >= MAX_PATTERN_START_CHECKS) {
      break;
    }
  }
  return false;
}

/**
 * Build `suggestedArgs` for code-bearing tool recommendations, omitting raw source
 * above `MAX_INLINE_SUGGESTED_CODE_CHARS` to avoid duplicating multi-MB bundles.
 *
 * @param code - Analyzed JavaScript source string.
 * @param extraArgs - Additional tool-specific arguments to include.
 * @returns Suggested arguments payload with either inline `code` or omission metadata.
 */
function buildCodeSuggestedArgs(
  code: string,
  extraArgs?: Record<string, unknown>,
): Record<string, unknown> {
  if (code.length <= MAX_INLINE_SUGGESTED_CODE_CHARS) {
    return { code, ...extraArgs };
  }
  return {
    codeOmitted: true,
    codeLength: code.length,
    ...extraArgs,
  };
}

export interface DetectionResult {
  types: ObfuscationType[];
  confidence: Record<ObfuscationType, number>;
  features: string[];
  recommendations: string[];
  toolRecommendations: Array<{
    tool: string;
    reason: string;
    suggestedArgs?: Record<string, unknown>;
  }>;
  classifier: ObfuscationClassifier;
  vmFeatures?: VMFeatures;
}

export class ObfuscationDetector {
  private jsvmpDetector: JSVMPDeobfuscator;

  constructor() {
    this.jsvmpDetector = new JSVMPDeobfuscator();
  }

  detect(code: string): DetectionResult {
    const types: ObfuscationType[] = [];
    const confidence: Partial<Record<ObfuscationType, number>> = {};
    const features: string[] = [];
    const recommendations: string[] = [];
    let vmFeatures: VMFeatures | undefined;

    if (this.detectJavaScriptObfuscator(code)) {
      types.push('javascript-obfuscator');
      confidence['javascript-obfuscator'] = 0.9;
      features.push('String array with rotation');
      features.push('Control flow flattening');
      recommendations.push('Use deobfuscate(engine="webcrack") for aggressive webcrack cleanup');
    }

    if (this.detectWebpack(code)) {
      types.push('webpack');
      confidence['webpack'] = 0.85;
      features.push('__webpack_require__');
      recommendations.push('Use deobfuscate(engine="webcrack", unpack=true) to recover modules');
    }

    if (this.detectEsbuild(code)) {
      if (this.detectBunBuild(code)) {
        types.push('bun-build');
        confidence['bun-build'] = 0.85;
        features.push(
          'Bun bundler signals (// @bun pragma / import.meta.require) alongside esbuild-family helpers',
        );
        recommendations.push(
          'webcrack does not support Bun.build module-boundary recovery (webpack/browserify only); ' +
            'use deobfuscate(engine="webcrack", unpack=false, unminify=true) to clean up formatting only',
        );
      } else {
        types.push('esbuild');
        confidence['esbuild'] = 0.8;
        features.push('esbuild runtime helpers (__commonJS/__toESM/__toCommonJS/__esm/...)');
        recommendations.push(
          'webcrack does not support esbuild module-boundary recovery (webpack/browserify only); ' +
            'use deobfuscate(engine="webcrack", unpack=false, unminify=true) to clean up formatting only. ' +
            'Note: these helper names are also produced by Bun.build with target:"browser" — this ' +
            'classification cannot distinguish the two without a Bun-specific pragma.',
        );
      }
    }

    if (this.detectUglify(code)) {
      types.push('uglify');
      confidence['uglify'] = 0.7;
      features.push('Minified variable names');
      recommendations.push('Use prettier or beautifier');
    }

    const vmDetectionResult = this.detectVMProtectionDetailed(code);
    if (vmDetectionResult) {
      types.push('vm-protection');
      confidence['vm-protection'] = 0.95;
      vmFeatures = vmDetectionResult;
      features.push(`JSVMP with ${vmDetectionResult.instructionCount} instructions`);
      features.push(`Complexity: ${vmDetectionResult.complexity}`);
      recommendations.push('Use JSVMPDeobfuscator for advanced deobfuscation');
    }

    if (this.detectWasmVM(code)) {
      types.push('wasm-vm');
      confidence['wasm-vm'] = 0.9;
      features.push('WebAssembly VM with embedded bytecode');
      recommendations.push('Use wasm_disassemble / wasm_string_extract to inspect the .wasm blob');
    }

    if (this.detectInvisibleUnicode(code)) {
      types.push('invisible-unicode');
      confidence['invisible-unicode'] = 1.0;
      features.push('Zero-width characters');
      recommendations.push('Use AdvancedDeobfuscator.decodeInvisibleUnicode()');
    }

    if (this.detectControlFlowFlattening(code)) {
      types.push('control-flow-flattening');
      confidence['control-flow-flattening'] = 0.8;
      features.push('Switch-case state machine');
      recommendations.push('Requires symbolic execution');
    }

    if (this.detectStringArrayRotation(code)) {
      types.push('string-array-rotation');
      confidence['string-array-rotation'] = 0.85;
      features.push('Rotated string array');
      recommendations.push('Extract and derotate string array');
    }

    if (this.detectDeadCodeInjection(code)) {
      types.push('dead-code-injection');
      confidence['dead-code-injection'] = 0.75;
      features.push('Unreachable code blocks');
      recommendations.push('Use AST-based dead code elimination');
    }

    if (this.detectOpaquePredicates(code)) {
      types.push('opaque-predicates');
      confidence['opaque-predicates'] = 0.7;
      features.push('Always-true/false conditions');
      recommendations.push('Use constant folding');
    }

    if (this.detectJSFuck(code)) {
      types.push('jsfuck');
      confidence['jsfuck'] = 1.0;
      features.push('Only uses []()!+');
      recommendations.push('Use jsfuck decoder');
    }

    if (this.detectAAEncode(code)) {
      types.push('aaencode');
      confidence['aaencode'] = 1.0;
      features.push('Japanese emoticons');
      recommendations.push('Use aaencode decoder');
    }

    if (this.detectJJEncode(code)) {
      types.push('jjencode');
      confidence['jjencode'] = 1.0;
      features.push('$={___:++$');
      recommendations.push('Use jjencode decoder');
    }

    if (this.detectPacker(code)) {
      types.push('packer');
      confidence['packer'] = 0.95;
      features.push('eval(function(p,a,c,k,e,d)');
      recommendations.push('Use unpacker tools');
    }

    if (this.detectEvalObfuscation(code)) {
      types.push('eval-obfuscation');
      confidence['eval-obfuscation'] = 0.8;
      features.push('Multiple eval() calls');
      recommendations.push('Hook eval() and log arguments');
    }

    if (this.detectBase64Encoding(code)) {
      types.push('base64-encoding');
      confidence['base64-encoding'] = 0.9;
      features.push('atob() or Base64 strings');
      recommendations.push('Decode Base64 strings');
    }

    if (this.detectHexEncoding(code)) {
      types.push('hex-encoding');
      confidence['hex-encoding'] = 0.85;
      features.push('\\x hex sequences');
      recommendations.push('Decode hex strings');
    }

    if (this.detectSelfModifying(code)) {
      types.push('self-modifying');
      confidence['self-modifying'] = 0.9;
      features.push('Dynamic code generation');
      recommendations.push('Requires runtime analysis');
    }

    if (this.detectJScrambler(code)) {
      types.push('jscrambler');
      confidence['jscrambler'] = 0.85;
      features.push('Control flow flattening + Self-defending');
      recommendations.push('Use JScrambler deobfuscator');
    }

    if (this.detectURLEncode(code)) {
      types.push('urlencoded');
      confidence['urlencoded'] = 0.95;
      features.push('URL encoded strings');
      recommendations.push('Decode URL encoding');
    }

    if (types.length === 0) {
      types.push('unknown');
      confidence['unknown'] = 0.5;
      recommendations.push('Code may be clean or use custom obfuscation');
    }

    const classifier = this.buildClassifier(code, types, confidence);

    logger.info(`Detected obfuscation types: ${types.join(', ')}`);

    return {
      types,
      confidence: confidence as Record<ObfuscationType, number>,
      features,
      recommendations,
      toolRecommendations: this.buildToolRecommendations(types, code),
      classifier,
      vmFeatures,
    };
  }

  private buildClassifier(
    code: string,
    types: ObfuscationType[],
    confidence: Partial<Record<ObfuscationType, number>>,
  ): ObfuscationClassifier {
    const withConfidence = (type: ObfuscationType, fallback: number) =>
      confidence[type] ?? fallback;

    if (types.includes('javascript-obfuscator')) {
      const branded = /obfuscator\.io/i.test(code);
      return {
        name: branded ? 'obfuscator.io' : 'javascript-obfuscator',
        version: 'unknown',
        confidence: withConfidence('javascript-obfuscator', 0.9),
        deobfuscateStrategy:
          'Start with deobfuscate(engine="webcrack"), then use analysis_deflat_control_flow when dispatcher-based control flow is present.',
      };
    }

    if (types.includes('jsfuck')) {
      return {
        name: 'jsfuck',
        version: 'unknown',
        confidence: withConfidence('jsfuck', 1),
        deobfuscateStrategy:
          'Decode the JSFuck payload first, then run deobfuscate for secondary cleanup if needed.',
      };
    }

    if (types.includes('aaencode')) {
      return {
        name: 'aaencode',
        version: 'unknown',
        confidence: withConfidence('aaencode', 1),
        deobfuscateStrategy:
          'Decode AAEncode first, then run deobfuscate or understand_code on the decoded output.',
      };
    }

    if (types.includes('jjencode')) {
      return {
        name: 'jjencode',
        version: 'unknown',
        confidence: withConfidence('jjencode', 1),
        deobfuscateStrategy:
          'Decode JJEncode first, then run deobfuscate or understand_code on the decoded output.',
      };
    }

    if (types.includes('packer')) {
      return {
        name: 'packer',
        version: 'unknown',
        confidence: withConfidence('packer', 0.95),
        deobfuscateStrategy:
          'Unpack the wrapper first, then run deobfuscate on the extracted inner payload.',
      };
    }

    if (types.includes('jscrambler')) {
      return {
        name: 'jscrambler',
        version: 'unknown',
        confidence: withConfidence('jscrambler', 0.85),
        deobfuscateStrategy:
          'Prioritize control-flow cleanup and runtime-assisted analysis; static deobfuscation alone is often insufficient.',
      };
    }

    return {
      name: 'generic',
      version: 'unknown',
      confidence: Math.max(
        ...types.map((type) => confidence[type] ?? 0),
        confidence.unknown ?? 0.5,
      ),
      deobfuscateStrategy:
        'Use the standard webcrack-backed deobfuscation path first, then escalate to targeted transforms based on detected techniques.',
    };
  }

  private buildToolRecommendations(
    types: ObfuscationType[],
    code: string,
  ): DetectionResult['toolRecommendations'] {
    const recommendations = new Map<
      string,
      {
        tool: string;
        reason: string;
        suggestedArgs?: Record<string, unknown>;
      }
    >();

    const addRecommendation = (
      tool: string,
      reason: string,
      suggestedArgs?: Record<string, unknown>,
    ) => {
      if (!recommendations.has(tool)) {
        recommendations.set(tool, { tool, reason, suggestedArgs });
      }
    };

    if (types.includes('webpack') || types.includes('packer')) {
      addRecommendation(
        'webcrack_unpack',
        'Bundle or wrapper markers detected; unpacking modules is likely the highest-value first step.',
        buildCodeSuggestedArgs(code, { unpack: true, unminify: true }),
      );
    }

    if (types.includes('esbuild')) {
      addRecommendation(
        'deobfuscate',
        'esbuild runtime helpers detected; webcrack does not support esbuild module-boundary ' +
          'recovery (only webpack/browserify unpack is implemented), so only unminify formatting ' +
          'cleanup is recommended here — do not expect unpack=true to split this into modules. ' +
          'Note: Bun.build with target:"browser" produces the same helper names; this signal alone ' +
          'cannot distinguish the two.',
        buildCodeSuggestedArgs(code, { engine: 'webcrack', unpack: false, unminify: true }),
      );
    }

    if (types.includes('bun-build')) {
      addRecommendation(
        'deobfuscate',
        'Bun bundler pragma/API detected alongside esbuild-family helpers; webcrack does not support ' +
          'Bun.build module-boundary recovery, so only unminify formatting cleanup is recommended here.',
        buildCodeSuggestedArgs(code, { engine: 'webcrack', unpack: false, unminify: true }),
      );
    }

    if (
      types.some((type) =>
        [
          'javascript-obfuscator',
          'string-array-rotation',
          'hex-encoding',
          'base64-encoding',
          'urlencoded',
          'unknown',
        ].includes(type),
      )
    ) {
      addRecommendation(
        'deobfuscate',
        'Static cleanup is likely sufficient; start with the standard webcrack-backed deobfuscation path.',
        buildCodeSuggestedArgs(code, { unminify: true }),
      );
    }

    if (
      types.some((type) =>
        [
          'vm-protection',
          'control-flow-flattening',
          'dead-code-injection',
          'opaque-predicates',
          'invisible-unicode',
          'jscrambler',
          'jsfuck',
          'aaencode',
          'jjencode',
        ].includes(type),
      )
    ) {
      addRecommendation(
        'deobfuscate',
        'Complex protections detected; use the advanced webcrack-backed flow for deeper cleanup.',
        buildCodeSuggestedArgs(code, { engine: 'webcrack', detectOnly: false, unminify: true }),
      );
    }

    if (types.includes('eval-obfuscation') || types.includes('self-modifying')) {
      addRecommendation(
        'ai_hook',
        'Runtime-generated code is present; capture or hook execution points before static cleanup if analysis stalls.',
        { action: 'inject', target: 'eval', type: 'function' },
      );
    }

    if (recommendations.size === 0) {
      addRecommendation(
        'deobfuscate',
        'No strong signature matched; start with the standard webcrack-backed path.',
        buildCodeSuggestedArgs(code),
      );
    }

    return Array.from(recommendations.values());
  }

  private detectVMProtectionDetailed(code: string): VMFeatures | null {
    try {
      const detector = this.jsvmpDetector as unknown as {
        detectJSVMP: (input: string) => VMFeatures | null;
      };
      const result = detector.detectJSVMP(code);
      return result;
    } catch (error) {
      logger.warn('VM Protection detection failed', error);
      if (this.detectVMProtection(code)) {
        return {
          instructionCount: 0,
          interpreterLocation: 'Unknown',
          complexity: 'medium',
          hasSwitch: true,
          hasInstructionArray: false,
          hasProgramCounter: false,
        };
      }
      return null;
    }
  }

  private detectJavaScriptObfuscator(code: string): boolean {
    const patterns = [
      /_0x[a-f0-9]{4,6}/i,
      /var\s+_0x[a-f0-9]+\s*=\s*\[/i,
      /\(function\s*\(_0x[a-f0-9]+,\s*_0x[a-f0-9]+\)/i,
      /while\s*\(!!\[\]\)/i,
    ];

    return patterns.filter((p) => p.test(code)).length >= 2;
  }

  private detectWebpack(code: string): boolean {
    return (
      code.includes('__webpack_require__') ||
      code.includes('webpackJsonp') ||
      /\/\*\*\*\*\*\*\/\s*\(/m.test(code)
    );
  }

  /**
   * esbuild does not mangle its own runtime helper names by default (unlike
   * webpack's single `__webpack_require__` entry point, esbuild emits several
   * distinct `__`-prefixed helpers depending on which transforms a build
   * needed). Requiring at least 2 of them to co-occur avoids false positives
   * from user code that happens to define one similarly-named identifier —
   * real esbuild output emits these as a set, not in isolation. Names verified
   * against esbuild's own runtime source (internal/runtime/runtime.go).
   *
   * Bun.build() emits near-identical helper names (verified against real
   * Bun-built npm packages: elysia, bunup) because its bundler API and
   * codegen intentionally mirror esbuild's. This method therefore only
   * confirms "esbuild-family helpers present" — callers must additionally
   * check detectBunBuild() to disambiguate the two when target:"bun" pragmas
   * are absent, the two are genuinely indistinguishable from this signal
   * alone and detection honestly reports "esbuild" rather than guessing.
   */
  private detectEsbuild(code: string): boolean {
    const helperNames = [
      '__commonJS',
      '__toESM',
      '__toCommonJS',
      '__esm',
      '__export',
      '__publicField',
    ];
    const hitCount = helperNames.filter((name) => code.includes(name)).length;
    return hitCount >= 2;
  }

  /**
   * Bun-specific signals that esbuild never produces: the `// @bun` pragma
   * (emitted whenever target:"bun" is used, per Bun's own bundler docs — it
   * tells the Bun runtime the file needs no re-transpilation) and
   * `import.meta.require` (a Bun runtime API standing in for CJS require()
   * in ESM output). Verified against real Bun-built packages (bunup's
   * dist/shared/*.js carries both). Absence of these signals does NOT prove
   * esbuild — a Bun.build with target:"browser" (the default) produces
   * helpers indistinguishable from esbuild's; that ambiguity is a known,
   * documented gap rather than a false "esbuild" classification.
   */
  private detectBunBuild(code: string): boolean {
    return code.includes('// @bun') || code.includes('import.meta.require');
  }

  private detectUglify(code: string): boolean {
    return exceedsMatchThreshold(code, /\b[a-z]\b/g, 50);
  }

  private hasVmNumericBytecodeArray(code: string): boolean {
    const declRe = /var\s+\w+\s*=\s*\[([^\]]+)\]/gi;
    let match = declRe.exec(code);
    while (match !== null) {
      const body = match.at(1);
      if (body) {
        const items = body.split(',');
        if (items.length >= 11 && items.every((item) => /^\s*\d+\s*$/.test(item))) {
          return true;
        }
      }
      match = declRe.exec(code);
    }
    return false;
  }

  private detectVMProtection(code: string): boolean {
    const signals = [
      hasBoundedSequence(code, /while\s*\(\s*true\s*\)\s*\{/gi, /switch\s*\(/i),
      this.hasVmNumericBytecodeArray(code),
      /\w+\[pc\+\+\]/i.test(code),
      /stack\.push|stack\.pop/i.test(code),
    ];

    return signals.filter(Boolean).length >= 2;
  }

  /**
   * Detect a thin JS loader that fetches/decodes a .wasm blob and runs a
   * virtual dispatcher inside WebAssembly (jsvmp-wasm, WASM-protected DRM,
   * commercial packers). Signal: WebAssembly.instantiate/Module/Instance/compile
   * plus either the wasm magic bytes (0x00 'a' 's' 'm') embedded as a decimal
   * array / hex escapes / 32-bit word, or a large embedded bytecode array.
   */
  private detectWasmVM(code: string): boolean {
    const hasWasmApi = /\bWebAssembly\s*\.\s*(instantiate|Module|Instance|compile)\b/.test(code);
    if (!hasWasmApi) return false;
    const hasWasmMagic =
      /\[\s*0\s*,\s*97\s*,\s*115\s*,\s*109\b/.test(code) || // new Uint8Array([0,97,115,109,...])
      /\\x00\\x61\\x73\\x6d/.test(code) || // "\x00\x61\x73\x6d"
      /0x6d736100|0x0061736d/i.test(code); // magic as a 32-bit word (LE/BE)
    // Locate the array's own closing `]` rather than skipping 8000 chars ahead
    // so a small `new Uint8Array([1,2])` never matches a distant `]`.
    let hasLargeBytecode = false;
    const arrayStart = /new\s+Uint8Array\s*\(\s*\[/g;
    for (let m = arrayStart.exec(code); m !== null; m = arrayStart.exec(code)) {
      const bodyStart = m.index + m[0].length;
      const closeIdx = code.indexOf(']', bodyStart);
      if (closeIdx !== -1 && closeIdx - bodyStart >= WASM_LARGE_ARRAY_MIN_CHARS) {
        hasLargeBytecode = true;
        break;
      }
    }
    hasLargeBytecode =
      hasLargeBytecode ||
      (/\[\s*(?:0x[0-9a-fA-F]+|\d+)\s*,/.test(code) && code.length > WASM_LARGE_FILE_MIN_CHARS);
    return hasWasmMagic || hasLargeBytecode;
  }

  private detectInvisibleUnicode(code: string): boolean {
    const invisibleChars = ['\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF'];
    return invisibleChars.some((char) => code.includes(char));
  }

  private detectControlFlowFlattening(code: string): boolean {
    return hasBoundedSequence(code, /while\s*\(\s*!!\s*\[\s*\]\s*\)\s*\{/gi, /switch\s*\(/i);
  }

  private detectStringArrayRotation(code: string): boolean {
    return (
      hasBoundedSequence(
        code,
        /var\s+\w+\s*=\s*\[[^\]]*\];/gi,
        /\(\s*function\s*\(\s*\w+,\s*\w+\s*\)/i,
      ) && /\w+\s*=\s*\w+\s*\+\s*0x[0-9a-f]+/i.test(code)
    );
  }

  private detectDeadCodeInjection(code: string): boolean {
    return (
      /if\s*\(\s*false\s*\)\s*\{/i.test(code) || /if\s*\(\s*!!\s*\[\s*\]\s*\)\s*\{/i.test(code)
    );
  }

  private detectOpaquePredicates(code: string): boolean {
    return /if\s*\(\s*\d+\s*[<>!=]+\s*\d+\s*\)/i.test(code);
  }

  private detectJSFuck(code: string): boolean {
    const sample = code.substring(0, JSFUCK_SAMPLE_MAX_CHARS);
    if (sample.trim().length === 0) {
      return false;
    }
    const jsfuckChars = /^[[\]()!+\s]+$/;
    return jsfuckChars.test(sample);
  }

  private detectAAEncode(code: string): boolean {
    return /゚ω゚|ﾟωﾟ/.test(code);
  }

  private detectJJEncode(code: string): boolean {
    return /\$=\{___:\+\+\$/.test(code);
  }

  private detectPacker(code: string): boolean {
    return /eval\s*\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*d\s*\)/i.test(code);
  }

  private detectEvalObfuscation(code: string): boolean {
    return exceedsMatchThreshold(code, /\beval\s*\(/g, 2);
  }

  private detectBase64Encoding(code: string): boolean {
    return code.includes('atob(') || /[A-Za-z0-9+/]{50,}={0,2}/.test(code);
  }

  private detectHexEncoding(code: string): boolean {
    return exceedsMatchThreshold(code, /\\x[0-9a-f]{2}/gi, 20);
  }

  private detectSelfModifying(code: string): boolean {
    return (
      code.includes('Function(') ||
      code.includes('new Function') ||
      /eval\s*\(\s*[^)]*\+/.test(code)
    );
  }

  private detectJScrambler(code: string): boolean {
    let score = 0;

    if (
      /while\s*\(\s*!!\s*\[\s*\]\s*\)/.test(code) ||
      hasBoundedSequence(code, /while\s*\(\s*true\s*\)\s*\{/g, /switch/)
    ) {
      score += 3;
    }

    if (code.includes('debugger') && code.includes('constructor')) {
      score += 2;
    }

    if (
      hasBoundedSequence(
        code,
        /function\s+\w+\s*\([^)]*\)\s*\{/g,
        /charCodeAt[\s\S]{0,2048}fromCharCode/,
      )
    ) {
      score += 2;
    }

    if (code.includes('Function.prototype.toString') || code.includes('.toString.call')) {
      score += 1;
    }

    return score >= 3;
  }

  private detectURLEncode(code: string): boolean {
    return exceedsMatchThreshold(code, /%[0-9A-Fa-f]{2}/g, 10);
  }

  generateReport(result: DetectionResult): string {
    let report = '=== Obfuscation Detection Report ===\n\n';

    report += `Classifier:\n`;
    report += `  - name: ${result.classifier.name}\n`;
    report += `  - version: ${result.classifier.version}\n`;
    report += `  - confidence: ${(result.classifier.confidence * 100).toFixed(0)}%\n`;
    report += `  - strategy: ${result.classifier.deobfuscateStrategy}\n`;

    report += `Detected Types (${result.types.length}):\n`;
    result.types.forEach((type) => {
      const conf = result.confidence[type] || 0;
      report += `  - ${type}: ${(conf * 100).toFixed(0)}% confidence\n`;
    });

    report += `\nFeatures:\n`;
    result.features.forEach((feature) => {
      report += `  - ${feature}\n`;
    });

    report += `\nRecommendations:\n`;
    result.recommendations.forEach((rec) => {
      report += `  - ${rec}\n`;
    });

    if (result.toolRecommendations.length > 0) {
      report += `\nSuggested Tools:\n`;
      result.toolRecommendations.forEach((item) => {
        report += `  - ${item.tool}: ${item.reason}\n`;
        if (item.suggestedArgs) {
          report += `    args: ${JSON.stringify(item.suggestedArgs)}\n`;
        }
      });
    }

    return report;
  }
}
