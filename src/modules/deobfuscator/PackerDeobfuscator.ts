import { logger } from '@utils/logger';
import { PACKER_SANDBOX_TIMEOUT_MS } from '@src/constants';
import { ExecutionSandbox } from '@modules/security/ExecutionSandbox';

/** Minimum valid Dean Edwards Packer base radix. */
const MIN_PACKER_RADIX = 2;

/** Maximum valid Dean Edwards Packer base radix (`0-9a-zA-Z`). */
const MAX_PACKER_RADIX = 62;

/** Digit alphabet used by Dean Edwards Packer base encoding. */
const PACKER_DIGITS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Matches maximal ASCII word tokens equivalent to `\\b<token>\\b` boundaries. */
const ASCII_WORD_RE = /[0-9a-zA-Z_]+/gu;

/** Matches the Dean Edwards Packer `eval(function(p,a,c,k,e,d){` header. */
const PACKER_HEADER_RE =
  /eval\s*\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*[dr]\s*\)\s*\{/;

/**
 * Scan from an opening delimiter (`{` or `(`) to its matching closer while
 * skipping string literals and JS comments so `)` inside payloads never truncates.
 *
 * @param text - Source code containing the delimiter pair.
 * @param openIdx - Index of the opening delimiter.
 * @param open - Opening delimiter character.
 * @param close - Closing delimiter character.
 * @returns Index of the matching closing delimiter, or `-1` if unbalanced.
 */
function scanBalancedDelimiter(text: string, openIdx: number, open: string, close: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '/' && text.charAt(i + 1) === '/') {
      const nl = text.indexOf('\n', i + 2);
      if (nl === -1) return -1;
      i = nl;
    } else if (ch === '/' && text.charAt(i + 1) === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) return -1;
      i = end + 1;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Extract the argument list passed to the Dean Edwards Packer IIFE without
 * truncating on `)` characters embedded inside quoted payload strings.
 *
 * @param code - Packed JavaScript source.
 * @returns Raw argument list substring, or `null` if no valid wrapper is found.
 */
function extractPackerArgs(code: string): string | null {
  const headerMatch = PACKER_HEADER_RE.exec(code);
  if (!headerMatch) {
    return null;
  }
  const openBraceIdx = headerMatch.index + headerMatch[0].length - 1;
  const closeBraceIdx = scanBalancedDelimiter(code, openBraceIdx, '{', '}');
  if (closeBraceIdx === -1) {
    return null;
  }
  let openParenIdx = closeBraceIdx + 1;
  while (openParenIdx < code.length && /\s/.test(code.charAt(openParenIdx))) {
    openParenIdx++;
  }
  if (code.charAt(openParenIdx) !== '(') {
    return null;
  }
  const closeParenIdx = scanBalancedDelimiter(code, openParenIdx, '(', ')');
  if (closeParenIdx === -1) {
    return null;
  }
  const args = code.slice(openParenIdx + 1, closeParenIdx);
  return args.length > 0 ? args : null;
}

export interface PackerDeobfuscatorOptions {
  code: string;
  maxIterations?: number;
}

export interface PackerDeobfuscatorResult {
  code: string;
  success: boolean;
  iterations: number;
  warnings: string[];
}

export class PackerDeobfuscator {
  private readonly sandbox = new ExecutionSandbox();

  static detect(code: string): boolean {
    const packerPattern =
      /eval\s*\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*[dr]\s*\)/;
    return packerPattern.test(code);
  }

  async deobfuscate(options: PackerDeobfuscatorOptions): Promise<PackerDeobfuscatorResult> {
    const { code, maxIterations = 5 } = options;

    logger.info(' Packer...');

    const warnings: string[] = [];
    let currentCode = code;
    let iterations = 0;

    try {
      while (PackerDeobfuscator.detect(currentCode) && iterations < maxIterations) {
        const unpacked = await this.unpack(currentCode);

        if (!unpacked || unpacked === currentCode) {
          warnings.push('Packer unpack produced no change, stopping early');
          break;
        }

        currentCode = unpacked;
        iterations++;
        logger.info(`  ${iterations} `);
      }

      logger.info(`Packer deobfuscation complete in ${iterations} iterations`);

      return {
        code: currentCode,
        success: true,
        iterations,
        warnings,
      };
    } catch (error) {
      logger.error('Packer', error);
      return {
        code: currentCode,
        success: false,
        iterations,
        warnings: [...warnings, String(error)],
      };
    }
  }

  private async unpack(code: string): Promise<string> {
    const args = extractPackerArgs(code);
    if (!args) {
      return code;
    }

    const params = await this.parsePackerParams(args);
    if (!params) {
      return code;
    }

    try {
      const unpacked = this.executeUnpacker(params);
      return unpacked || code;
    } catch (error) {
      logger.warn('', error);
      return code;
    }
  }

  private async parsePackerParams(argsString: string): Promise<{
    p: string;
    a: number;
    c: number;
    k: string[];
    e: Function;
    d: Function;
  } | null> {
    try {
      const sandboxResult = await this.sandbox.execute({
        code: `(() => [${argsString}])()`,
        timeoutMs: PACKER_SANDBOX_TIMEOUT_MS,
      });
      if (!sandboxResult.ok) return null;
      const params = sandboxResult.output as unknown[];

      if (!Array.isArray(params) || params.length < 4) {
        return null;
      }

      return {
        p: typeof params[0] === 'string' ? params[0] : '',
        a: typeof params[1] === 'number' && Number.isFinite(params[1]) ? params[1] : 0,
        c: typeof params[2] === 'number' && Number.isFinite(params[2]) ? params[2] : 0,
        k: Array.isArray(params[3])
          ? params[3].map((word: unknown) => (typeof word === 'string' ? word : ''))
          : (typeof params[3] === 'string' ? params[3] : '').split('|'),
        e:
          (params[4] as Function) ||
          function (c: unknown) {
            return c;
          },
        d:
          (params[5] as Function) ||
          function () {
            return '';
          },
      };
    } catch {
      return null;
    }
  }

  private executeUnpacker(params: {
    p: string;
    a: number;
    c: number;
    k: string[];
    e: Function;
    d: Function;
  }): string {
    const { p, a, k } = params;
    let { c } = params;

    // `c` is attacker-controlled packer input. A non-integer/negative value
    // makes `while (c--)` never terminate; cap the count at the token table.
    if (!Number.isInteger(c) || c < 0) {
      return p;
    }
    c = Math.min(c, k.length);

    let result = p;

    // Fast path: one O(n) tokenising pass over the payload instead of `c`
    // full-string scans. `\b<token>\b` is ASCII-word based, so a maximal
    // [0-9a-zA-Z_] run that equals the token is exactly an occurrence.
    //
    // To stay 100% consistent with the descending `while (c--)` loop even under
    // illegal radices (< 2, > 62, or non-integer, where every index maps to `'0'`),
    // only the highest-index non-empty replacement claims a token, and we fall back
    // to the sequential loop whenever a higher-index replacement re-introduces a
    // token that a lower-index active entry would subsequently rewrite.
    const tokens: string[] = [];
    const lowestActiveIndexByToken = new Map<string, number>();
    for (let i = 0; i < c; i++) {
      const token = this.base(i, a);
      tokens.push(token);
      if (k.at(i) && !lowestActiveIndexByToken.has(token)) {
        lowestActiveIndexByToken.set(token, i);
      }
    }

    const replacements = new Map<string, string>();
    let singlePassSafe = true;
    for (let i = c - 1; i >= 0; i--) {
      const replacement = k.at(i);
      if (!replacement) {
        continue;
      }
      const token = tokens.at(i) ?? '0';
      if (replacements.has(token)) {
        continue;
      }
      replacements.set(token, replacement);
      for (const word of replacement.match(ASCII_WORD_RE) ?? []) {
        const lowestIdx = lowestActiveIndexByToken.get(word);
        if (lowestIdx !== undefined && lowestIdx < i) {
          singlePassSafe = false;
          break;
        }
      }
      if (!singlePassSafe) {
        break;
      }
    }

    if (singlePassSafe) {
      return p.replace(ASCII_WORD_RE, (word) => replacements.get(word) ?? word);
    }

    while (c--) {
      const replacement = k.at(c);
      if (replacement) {
        const token = this.base(c, a);
        result = result.replace(ASCII_WORD_RE, (word) => (word === token ? replacement : word));
      }
    }

    return result;
  }

  private base(num: number, radix: number): string {
    // Packer-supplied radix: radix < 2, > 62, or non-integers make the reduction
    // loop diverge or exceed the digit table; return `'0'` deterministically.
    if (!Number.isInteger(radix) || radix < MIN_PACKER_RADIX || radix > MAX_PACKER_RADIX) {
      return '0';
    }
    if (!Number.isFinite(num) || num <= 0) {
      return '0';
    }
    let remaining = Math.floor(num);

    if (remaining === 0) {
      return '0';
    }

    let result = '';
    while (remaining > 0) {
      result = PACKER_DIGITS.charAt(remaining % radix) + result;
      remaining = Math.floor(remaining / radix);
    }

    return result || '0';
  }

  beautify(code: string): string {
    let result = code;

    result = result.replace(/;/g, ';\n');
    result = result.replace(/{/g, '{\n');
    result = result.replace(/}/g, '\n}\n');

    result = result.replace(/\n\n+/g, '\n\n');

    return result.trim();
  }
}

export class AAEncodeDeobfuscator {
  private readonly sandbox = new ExecutionSandbox();

  static detect(code: string): boolean {
    return code.includes('゜-゜') || code.includes('ω゜') || code.includes('o゜)');
  }

  async deobfuscate(code: string): Promise<string> {
    logger.info(' AAEncode...');

    try {
      const sandboxResult = await this.sandbox.execute({
        code: `(() => (${code}))()`,
        timeoutMs: 5000,
      });
      const decoded = sandboxResult.ok ? sandboxResult.output : undefined;

      if (typeof decoded === 'string') {
        logger.info(' AAEncode');
        return decoded;
      }
      return code;
    } catch (error) {
      logger.error('AAEncode', error);
      return code;
    }
  }
}

export class URLEncodeDeobfuscator {
  static detect(code: string): boolean {
    const percentCount = (code.match(/%[0-9A-Fa-f]{2}/g) || []).length;
    return percentCount > 10;
  }

  async deobfuscate(code: string): Promise<string> {
    logger.info(' URLEncode...');

    try {
      const decoded = decodeURIComponent(code);
      logger.info(' URLEncode');
      return decoded;
    } catch (error) {
      logger.error('URLEncode', error);
      return code;
    }
  }
}

export class UniversalUnpacker {
  private packerDeobfuscator = new PackerDeobfuscator();
  private aaencodeDeobfuscator = new AAEncodeDeobfuscator();
  private urlencodeDeobfuscator = new URLEncodeDeobfuscator();

  async deobfuscate(code: string): Promise<{
    code: string;
    type: string;
    success: boolean;
  }> {
    logger.info(' ...');

    if (PackerDeobfuscator.detect(code)) {
      logger.info(': Packer');
      const result = await this.packerDeobfuscator.deobfuscate({ code });
      return {
        code: result.code,
        type: 'Packer',
        success: result.success,
      };
    }

    if (AAEncodeDeobfuscator.detect(code)) {
      logger.info(': AAEncode');
      const decoded = await this.aaencodeDeobfuscator.deobfuscate(code);
      return {
        code: decoded,
        type: 'AAEncode',
        success: decoded !== code,
      };
    }

    if (URLEncodeDeobfuscator.detect(code)) {
      logger.info(': URLEncode');
      const decoded = await this.urlencodeDeobfuscator.deobfuscate(code);
      return {
        code: decoded,
        type: 'URLEncode',
        success: decoded !== code,
      };
    }

    logger.info('');
    return {
      code,
      type: 'Unknown',
      success: false,
    };
  }
}
