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

const sandboxState = vi.hoisted(() => ({
  execute: vi.fn(async () => ({ ok: false, output: undefined })),
}));

vi.mock('@modules/security/ExecutionSandbox', () => ({
  ExecutionSandbox: class {
    execute = sandboxState.execute;
  },
}));

vi.mock('@src/modules/security/ExecutionSandbox', () => ({
  ExecutionSandbox: class {
    execute = sandboxState.execute;
  },
}));

import { PackerDeobfuscator } from '@modules/deobfuscator/PackerDeobfuscator';

describe('PackerDeobfuscator radix consistency, literal $ handling, and balanced arg extraction', () => {
  it('matches descending replacement order for illegal radices (< 2, > 62, non-integer)', () => {
    const deobfuscator = new PackerDeobfuscator();
    const run = (a: number, k: string[], p = '0'): string =>
      (
        deobfuscator as unknown as {
          executeUnpacker: (params: {
            p: string;
            a: number;
            c: number;
            k: string[];
            e: () => string;
            d: () => string;
          }) => string;
        }
      ).executeUnpacker({
        p,
        a,
        c: k.length,
        k,
        e: () => '',
        d: () => '',
      });

    expect(run(1, ['low', 'mid', 'high'])).toBe('high');
    expect(run(0, ['low', 'mid', 'high'])).toBe('high');
    expect(run(63, ['low', 'mid', 'high'])).toBe('high');
    expect(run(2.5, ['low', 'mid', 'high'])).toBe('high');
    expect(run(Number.NaN, ['low', 'mid', 'high'])).toBe('high');
    expect(run(1, ['fallback', 'inner', 'wrap(0)'])).toBe('wrap(inner)');
  });

  it('preserves literal $ sequences without String#replace pattern injection and decodes base 62', () => {
    const deobfuscator = new PackerDeobfuscator();
    const dict = Array.from({ length: 62 }, (_, idx) => `tok${idx}`);
    dict[0] = '$&';
    dict[1] = '$$price';
    dict[61] = 'finalArg';
    const result = (
      deobfuscator as unknown as {
        executeUnpacker: (params: {
          p: string;
          a: number;
          c: number;
          k: string[];
          e: () => string;
          d: () => string;
        }) => string;
      }
    ).executeUnpacker({
      p: '0 1 Z',
      a: 62,
      c: 62,
      k: dict,
      e: () => '',
      d: () => '',
    });

    expect(result).toBe('$& $$price finalArg');
  });

  it('extracts packer arguments even when payload contains parentheses and newlines', async () => {
    const deobfuscator = new PackerDeobfuscator();
    sandboxState.execute.mockResolvedValueOnce({
      ok: true,
      output: ['0(1)\n2', 10, 3, ['alert', '42', 'done']] as never,
    });

    const packed =
      "eval(function(p,a,c,k,e,d){return p;}('0(1)\\n2',10,3,'alert|42|done'.split('|'),0,{}))";
    const result = await deobfuscator.deobfuscate({ code: packed, maxIterations: 1 });

    expect(result.success).toBe(true);
    expect(result.iterations).toBe(1);
    expect(result.code).toBe('alert(42)\ndone');
  });
});
