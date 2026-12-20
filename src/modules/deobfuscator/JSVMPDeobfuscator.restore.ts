import type { UnresolvedPart, VMType } from '@internal-types/index';
import { logger } from '@utils/logger';
import { type ExecutionSandbox } from '@modules/security/ExecutionSandbox';
import { int } from '@src/constants/helpers';
import { DEOBF_JSFUCK_MAX_CODE_SIZE } from '@src/constants/transform';

/**
 * Sandbox budget (ms) for statically evaluating an obfuscator.io string
 * array — a bounded array literal, so a short timeout suffices.
 *
 * @env JSVMP_STRING_ARRAY_SANDBOX_TIMEOUT_MS
 * @default 3000
 */
const STRING_ARRAY_SANDBOX_TIMEOUT_MS = int('JSVMP_STRING_ARRAY_SANDBOX_TIMEOUT_MS', 3_000);

/**
 * Sandbox budget (ms) for executing whole-program evaluations (JSFuck /
 * JJEncode payloads), which can be arbitrarily large.
 *
 * @env JSVMP_EVAL_SANDBOX_TIMEOUT_MS
 * @default 5000
 */
const EVAL_SANDBOX_TIMEOUT_MS = int('JSVMP_EVAL_SANDBOX_TIMEOUT_MS', 5_000);

/**
 * JSFuck payloads larger than this are not evaluated locally — decoding is
 * quadratic-ish in practice and risks long sandbox runs.
 */
const JSFUCK_MAX_CODE_SIZE = DEOBF_JSFUCK_MAX_CODE_SIZE;

/**
 * Upper bound for converting hexadecimal integer literals to decimal without
 * losing IEEE-754 double precision (`Number.MAX_SAFE_INTEGER`).
 */
const MAX_SAFE_HEX_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/** Minimum character length of a non-empty quoted string literal (`"x"`). */
const EMPTY_QUOTED_LITERAL_LEN = 2;

/** Matches standalone hex literals with full JS identifier boundaries. */
const HEX_LITERAL_RE = /(?<![A-Za-z0-9_$])0x([0-9a-f]+)(?![A-Za-z0-9_$])/gi;

/** Matches identical-branch ternaries with a side-effect-free identifier test. */
const REDUNDANT_IDENT_TERNARY_RE =
  /(?<![A-Za-z0-9_$.])(?:[A-Za-z_$][A-Za-z0-9_$]*)\s*\?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*\1(?![A-Za-z0-9_$])/g;

type RestoreResult = {
  code: string;
  confidence: number;
  warnings: string[];
  unresolvedParts?: UnresolvedPart[];
};

type RestoreContext = {
  llm?: unknown;
  sandbox: ExecutionSandbox;
};

export interface RestoreBudget {
  /** Sandbox evaluation timeout in ms (applies to every sandbox.execute). */
  timeoutMs?: number;
  /** Iteration cap for loop-based restore passes. */
  maxIterations?: number;
}

/**
 * Escape regex metacharacters in an extracted identifier name.
 *
 * @param value - Raw JavaScript identifier name.
 * @returns Escaped string safe for embedding inside a `RegExp`.
 */
function escapeRegexIdent(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Advance past a single- or double-quoted JavaScript string literal.
 *
 * @param code - Source text being scanned.
 * @param start - Index of the opening quote character.
 * @param quote - Opening quote (`'` or `"`).
 * @returns Index immediately after the closing quote, or `code.length` if unterminated.
 */
function scanQuotedLiteral(code: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < code.length) {
    const ch = code.charAt(i);
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    if (ch === '\n' || ch === '\r') {
      return i;
    }
    i++;
  }
  return code.length;
}

/**
 * Advance past a single-line (`//...`) or block (`/*...*\/`) comment.
 *
 * @param code - Source text being scanned.
 * @param start - Index of the leading `/` character.
 * @returns Index immediately after the comment, or `-1` if `start` does not begin a comment.
 */
function scanComment(code: string, start: number): number {
  const next = code.charAt(start + 1);
  if (next === '/') {
    const nl = code.indexOf('\n', start + 2);
    return nl === -1 ? code.length : nl;
  }
  if (next === '*') {
    const end = code.indexOf('*/', start + 2);
    return end === -1 ? code.length : end + 2;
  }
  return -1;
}

/**
 * Advance past a `${ ... }` template interpolation, respecting nested braces,
 * quoted strings, template literals, and comments.
 *
 * @param code - Source text being scanned.
 * @param start - Index immediately after `${`.
 * @returns Index immediately after the matching `}`, or `code.length` if unterminated.
 */
function scanTemplateInterpolation(code: string, start: number): number {
  let i = start;
  let depth = 1;
  while (i < code.length && depth > 0) {
    const ch = code.charAt(i);
    if (ch === "'" || ch === '"') {
      i = scanQuotedLiteral(code, i, ch);
      continue;
    }
    if (ch === '`') {
      i = scanTemplateLiteral(code, i);
      continue;
    }
    if (ch === '/') {
      const commentEnd = scanComment(code, i);
      if (commentEnd !== -1) {
        i = commentEnd;
        continue;
      }
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
    }
    i++;
  }
  return i;
}

/**
 * Advance past a JavaScript template literal (`` `...` ``), handling escapes
 * and nested `${...}` interpolations in linear time.
 *
 * @param code - Source text being scanned.
 * @param start - Index of the opening backtick.
 * @returns Index immediately after the closing backtick, or `code.length` if unterminated.
 */
function scanTemplateLiteral(code: string, start: number): number {
  let i = start + 1;
  while (i < code.length) {
    const ch = code.charAt(i);
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      return i + 1;
    }
    if (ch === '$' && code.charAt(i + 1) === '{') {
      i = scanTemplateInterpolation(code, i + 2);
      continue;
    }
    i++;
  }
  return code.length;
}

/**
 * Apply a string-based code transform strictly to executable code segments,
 * leaving non-empty string literals, template literals, and comments verbatim.
 *
 * Empty quoted string literals (`""` / `''`) remain inside code segments so
 * empty-string concatenation simplifications (`"" + x`, `x + ''`) continue to work.
 *
 * @param code - Full JavaScript source string.
 * @param transform - Pure transform applied only to unprotected code slices.
 * @returns Reassembled source string with literals and comments preserved.
 */
function transformCodeSegments(code: string, transform: (segment: string) => string): string {
  const parts: string[] = [];
  let codeStart = 0;
  let i = 0;

  while (i < code.length) {
    const ch = code.charAt(i);
    if (ch === "'" || ch === '"') {
      const end = scanQuotedLiteral(code, i, ch);
      if (end - i > EMPTY_QUOTED_LITERAL_LEN) {
        if (i > codeStart) {
          parts.push(transform(code.slice(codeStart, i)));
        }
        parts.push(code.slice(i, end));
        codeStart = end;
      }
      i = end;
      continue;
    }
    if (ch === '`') {
      const end = scanTemplateLiteral(code, i);
      if (i > codeStart) {
        parts.push(transform(code.slice(codeStart, i)));
      }
      parts.push(code.slice(i, end));
      codeStart = end;
      i = end;
      continue;
    }
    if (ch === '/') {
      const end = scanComment(code, i);
      if (end !== -1) {
        if (i > codeStart) {
          parts.push(transform(code.slice(codeStart, i)));
        }
        parts.push(code.slice(i, end));
        codeStart = end;
        i = end;
        continue;
      }
    }
    i++;
  }

  if (codeStart < code.length) {
    parts.push(transform(code.slice(codeStart)));
  }
  return parts.join('');
}

/**
 * Convert hexadecimal numeric literals within a code segment to decimal only
 * when their exact value fits within `Number.MAX_SAFE_INTEGER`.
 *
 * @param segment - Unprotected JavaScript code slice.
 * @returns Code slice with safe hex literals converted to decimal.
 */
function convertSafeHexLiterals(segment: string): string {
  return segment.replace(HEX_LITERAL_RE, (fullMatch, hex: string) => {
    const value = BigInt(`0x${hex}`);
    if (value <= MAX_SAFE_HEX_BIGINT) {
      return value.toString(10);
    }
    return fullMatch;
  });
}

export async function restoreJSVMPCode(
  context: RestoreContext,
  code: string,
  vmType: VMType,
  aggressive: boolean,
  budget?: RestoreBudget,
): Promise<RestoreResult> {
  const warnings: string[] = [];
  const unresolvedParts: UnresolvedPart[] = [];

  if (vmType === 'obfuscator.io') {
    return restoreObfuscatorIO(context, code, aggressive, warnings, unresolvedParts, budget);
  }
  if (vmType === 'jsfuck') {
    return restoreJSFuck(context, code, warnings, budget);
  }
  if (vmType === 'jjencode') {
    return restoreJJEncode(context, code, warnings, budget);
  }
  return restoreCustomVM(context, code, aggressive, warnings, unresolvedParts, budget);
}

async function restoreObfuscatorIO(
  context: RestoreContext,
  code: string,
  aggressive: boolean,
  warnings: string[],
  unresolvedParts: UnresolvedPart[],
  budget?: RestoreBudget,
): Promise<RestoreResult> {
  let restored = code;
  let confidence = 0.5;

  try {
    const stringArrayMatch = code.match(
      /(?:var|let|const)\s+(_0x[a-f0-9]+)(?![A-Za-z0-9_$])\s*=\s*(\[.*?\]);/s,
    );
    if (stringArrayMatch) {
      const arrayName = stringArrayMatch[1] ?? '';
      const arrayContent = stringArrayMatch[2];

      logger.info(` : ${arrayName}`);

      try {
        const sandboxResult = await context.sandbox.execute({
          code: `return ${arrayContent || '[]'};`,
          timeoutMs: budget?.timeoutMs ?? STRING_ARRAY_SANDBOX_TIMEOUT_MS,
        });
        const stringArray = sandboxResult.ok ? sandboxResult.output : undefined;

        if (!sandboxResult.ok) {
          // Surface the failure instead of silently returning a half-restored
          // result that looks as if the array had been resolved.
          const reason =
            typeof sandboxResult.error === 'string'
              ? sandboxResult.error
              : 'string-array sandbox evaluation failed';
          warnings.push(`String array unresolved: ${reason}`);
          unresolvedParts.push({
            location: 'String Array',
            reason,
            suggestion: 'The string array could not be evaluated lazily; review it manually.',
          });
        }

        if (Array.isArray(stringArray) && arrayName.length > 0) {
          logger.info(`String array detected, ${stringArray.length} strings found`);

          // Anchor the array name on full JS identifier boundaries (`A-Za-z0-9_$`)
          // and scan around literals/comments so string contents are never rewritten.
          const escapedArrayName = escapeRegexIdent(arrayName);
          const refPattern = new RegExp(
            `(?<![A-Za-z0-9_$])${escapedArrayName}(?![A-Za-z0-9_$])\\[(\\d+)\\]`,
            'g',
          );
          restored = transformCodeSegments(restored, (segment) =>
            segment.replace(refPattern, (fullMatch, index: string) => {
              const idx = Number.parseInt(index, 10);
              if (idx < stringArray.length) {
                return JSON.stringify(stringArray.at(idx));
              }
              return fullMatch;
            }),
          );

          confidence += 0.2;
        }
      } catch (e) {
        warnings.push(`: ${e}`);
        unresolvedParts.push({
          location: 'String Array',
          reason: '',
          suggestion: '',
        });
      }
    }

    restored = restored.replace(
      /\(function\s*\(_0x[a-f0-9]+,\s*_0x[a-f0-9]+\)\s*\{[\s\S]*?\}\((?:_0x[a-f0-9]+|0x[a-f0-9]+),\s*0x[a-f0-9]+\)\);?/g,
      '',
    );

    if (aggressive) {
      restored = restored.replace(/\(function\s*\(\)\s*\{([\s\S]*)\}\(\)\);?/g, '$1');
      confidence += 0.1;
    }

    // Protect non-empty string literals, template literals, and comments so hex
    // conversion and punctuation cleanup never corrupt embedded text.
    restored = transformCodeSegments(restored, (segment) =>
      convertSafeHexLiterals(segment)
        .replace(/;\s*;/g, ';')
        .replace(/\{\s*\}/g, '{}'),
    );

    warnings.push('obfuscator.io detected, may need special handling');

    return {
      code: restored,
      confidence: Math.min(confidence, 1.0),
      warnings,
      unresolvedParts: unresolvedParts.length > 0 ? unresolvedParts : undefined,
    };
  } catch (error) {
    warnings.push(`obfuscator.io: ${error}`);
    return {
      code,
      confidence: 0.2,
      warnings,
      unresolvedParts,
    };
  }
}

async function restoreJSFuck(
  context: RestoreContext,
  code: string,
  warnings: string[],
  budget?: RestoreBudget,
): Promise<RestoreResult> {
  try {
    logger.info('JSFuck detected, attempting deobfuscation...');

    try {
      if (code.length > JSFUCK_MAX_CODE_SIZE) {
        warnings.push('JSFuck code detected, file too large to process directly.');
        warnings.push('Consider using an online JSFuck decoder tool.');
        return {
          code,
          confidence: 0.1,
          warnings,
        };
      }

      const sandboxResult = await context.sandbox.execute({
        code: `return ${code};`,
        timeoutMs: budget?.timeoutMs ?? EVAL_SANDBOX_TIMEOUT_MS,
      });
      const result = sandboxResult.ok ? sandboxResult.output : undefined;

      if (typeof result === 'string') {
        logger.info(' JSFuck');
        return {
          code: result,
          confidence: 0.9,
          warnings: ['JSFuck'],
        };
      }

      warnings.push('JSFuck');
      return {
        code,
        confidence: 0.2,
        warnings,
      };
    } catch (execError) {
      warnings.push(`JSFuck: ${execError}`);
      warnings.push('Consider using an online JSFuck decoder tool.');
      return {
        code,
        confidence: 0.1,
        warnings,
      };
    }
  } catch (error) {
    warnings.push(`JSFuck: ${error}`);
    return {
      code,
      confidence: 0.1,
      warnings,
    };
  }
}

async function restoreJJEncode(
  context: RestoreContext,
  code: string,
  warnings: string[],
  budget?: RestoreBudget,
): Promise<RestoreResult> {
  try {
    logger.info('JJEncode detected, attempting deobfuscation...');

    try {
      const lines = code.split('\n').filter((line) => line.trim());
      const lastLine = lines.length > 0 ? lines[lines.length - 1] : '';

      if (lastLine?.includes('$$$$')) {
        const sandboxResult = await context.sandbox.execute({
          code: `(() => { ${code}; return $$$$(); })()`,
          timeoutMs: budget?.timeoutMs ?? EVAL_SANDBOX_TIMEOUT_MS,
        });
        const result = sandboxResult.ok ? sandboxResult.output : undefined;

        if (typeof result === 'string') {
          logger.info(' JJEncode');
          return {
            code: result,
            confidence: 0.9,
            warnings: ['JJEncode'],
          };
        }
      }

      const sandboxResult = await context.sandbox.execute({
        code,
        timeoutMs: budget?.timeoutMs ?? EVAL_SANDBOX_TIMEOUT_MS,
      });
      if (!sandboxResult.ok) {
        logger.warn('JJEncode sandbox execution failed:', sandboxResult.error);
      }

      warnings.push('JJEncode deobfuscation may be incomplete');
      warnings.push('Result may still contain JJEncode fragments');
      return {
        code,
        confidence: 0.2,
        warnings,
      };
    } catch (execError) {
      warnings.push(`JJEncode: ${execError}`);
      warnings.push('Result may contain evaluation artifacts');
      return {
        code,
        confidence: 0.1,
        warnings,
      };
    }
  } catch (error) {
    warnings.push(`JJEncode: ${error}`);
    return {
      code,
      confidence: 0.1,
      warnings,
    };
  }
}

async function restoreCustomVM(
  unusedContext: RestoreContext,
  code: string,
  aggressive: boolean,
  warnings: string[],
  unresolvedParts: UnresolvedPart[],
  unusedBudget?: RestoreBudget,
): Promise<RestoreResult> {
  void unusedContext;
  void unusedBudget;
  warnings.push('AI-assisted deobfuscation removed, using fallback directly.');
  return restoreCustomVMBasic(code, aggressive, warnings, unresolvedParts);
}

export function restoreCustomVMBasic(
  code: string,
  aggressive: boolean,
  warnings: string[],
  unresolvedParts: UnresolvedPart[],
): RestoreResult {
  let restored = code;
  let confidence = 0.3;

  try {
    restored = transformCodeSegments(restored, (segment) => {
      let next = segment
        .replace(/if\s*\([^)]*\)\s*\{\s*\}/g, '')
        .replace(/!!\s*\(/g, 'Boolean(')
        .replace(/(?:""|'')\s*\+\s*/g, '')
        .replace(/\s*\+\s*(?:""|'')/g, '');

      if (aggressive) {
        next = next
          .replace(/(?<![A-Za-z0-9_$])debugger(?![A-Za-z0-9_$])\s*;?/g, '')
          .replace(REDUNDANT_IDENT_TERNARY_RE, '$1');
      }
      return next;
    });

    if (aggressive) {
      confidence += 0.1;
      confidence += 0.05;
    }

    warnings.push('Analysis incomplete, partial results may be returned');
    warnings.push('For better results, configure an LLM API key');

    unresolvedParts.push({
      location: 'Custom VM',
      reason: 'VM',
      suggestion: 'VM protection detected, LLM-assisted analysis recommended',
    });

    return {
      code: restored,
      confidence,
      warnings,
      unresolvedParts: unresolvedParts.length > 0 ? unresolvedParts : undefined,
    };
  } catch (error) {
    warnings.push(`: ${error}`);
    return {
      code,
      confidence: 0.1,
      warnings,
      unresolvedParts,
    };
  }
}
