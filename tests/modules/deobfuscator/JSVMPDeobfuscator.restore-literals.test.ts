import { describe, expect, it, vi } from 'vitest';

const loggerState = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock('@utils/logger', () => ({
  logger: loggerState,
}));

vi.mock('@src/utils/logger', () => ({
  logger: loggerState,
}));

import {
  restoreCustomVMBasic,
  restoreJSVMPCode,
} from '@modules/deobfuscator/JSVMPDeobfuscator.restore';

describe('JSVMPDeobfuscator.restore lexical protection & safe hex bounds', () => {
  it('preserves string literals, templates, and comments while restoring outer obfuscator.io code', async () => {
    const sandbox = {
      execute: vi.fn().mockResolvedValue({ ok: false, output: undefined }),
    };
    const input = [
      'const a = "0x10;;debugger { }";',
      "const b = '0xff;; { }';",
      'const c = `0x20;; ${"0x30"} { }`;',
      '// 0x40;; { }',
      '/* 0x50;; { } */',
      'const outer = 0x10;; if (x) { }',
    ].join('\n');

    const result = await restoreJSVMPCode(
      { sandbox: sandbox as never },
      input,
      'obfuscator.io',
      false,
    );

    expect(result.code).toContain('"0x10;;debugger { }"');
    expect(result.code).toContain("'0xff;; { }'");
    expect(result.code).toContain('`0x20;; ${"0x30"} { }`');
    expect(result.code).toContain('// 0x40;; { }');
    expect(result.code).toContain('/* 0x50;; { } */');
    expect(result.code).toContain('const outer = 16; if (x) {}');
  });

  it('preserves >53-bit hex literals verbatim without IEEE-754 precision loss', async () => {
    const sandbox = {
      execute: vi.fn().mockResolvedValue({ ok: false, output: undefined }),
    };
    const input =
      'const safeMax = 0x1fffffffffffff; const unsafeNext = 0x20000000000000; const huge = 0x1234567890abcdef12;';

    const result = await restoreJSVMPCode(
      { sandbox: sandbox as never },
      input,
      'obfuscator.io',
      false,
    );

    expect(result.code).toContain('const safeMax = 9007199254740991;');
    expect(result.code).toContain('const unsafeNext = 0x20000000000000;');
    expect(result.code).toContain('const huge = 0x1234567890abcdef12;');
  });

  it('protects literals and comments in restoreCustomVMBasic while simplifying outer expressions', () => {
    const warnings: string[] = [];
    const unresolvedParts: Array<{ location: string; reason: string; suggestion: string }> = [];
    const input = [
      'const msg = "0x10;;debugger !!(x) cond ? same : same";',
      "const single = 'debugger; if (a) {}';",
      'const tpl = `debugger; !!(flag)`;',
      '// debugger; !!(comment)',
      '/* debugger; if (b) {} */',
      'debugger; if (empty) { } const a = "" + leftVal; const b = rightVal + \'\'; const c = !!(flag); const d = cond ? same : same;',
    ].join('\n');

    const result = restoreCustomVMBasic(input, true, warnings, unresolvedParts);

    expect(result.code).toContain('"0x10;;debugger !!(x) cond ? same : same"');
    expect(result.code).toContain("'debugger; if (a) {}'");
    expect(result.code).toContain('`debugger; !!(flag)`');
    expect(result.code).toContain('// debugger; !!(comment)');
    expect(result.code).toContain('/* debugger; if (b) {} */');
    expect(result.code).toContain('const a = leftVal;');
    expect(result.code).toContain("const b = rightVal + '';");
    expect(result.code).toContain('const c = Boolean(flag);');
    expect(result.code).toContain('const d = same;');
  });
});
