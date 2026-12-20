import { parse } from '@babel/parser';
import { describe, expect, it } from 'vitest';
import { HookCodeGenerator } from '@modules/binary-instrument/HookCodeGenerator';

describe('HookCodeGenerator block scoping, escaping, and precomputed hints', () => {
  it('wraps colliding sanitized function names in separate blocks and escapes quotes/newlines', () => {
    const gen = new HookCodeGenerator();
    const templates = gen.generateHooks({
      binaryPath: '/tmp/app.so',
      functions: [
        { name: 'aes::encrypt', address: '0x1000', size: 32, parameters: [], returnType: 'void' },
        { name: 'aes_encrypt', address: '0x2000', size: 32, parameters: [], returnType: 'void' },
        {
          name: 'Java_com_example_"quoted"\nLine',
          address: '0x3000',
          size: 48,
          parameters: [],
          returnType: 'void',
        },
      ],
      imports: ['EVP_AES_encrypt'],
      strings: ['obfuscation_table'],
      callGraph: [],
      pseudocode: {},
    });

    expect(templates).toHaveLength(3);
    const script = gen.exportScript(templates, 'frida');
    expect(() => parse(script, { sourceType: 'script' })).not.toThrow();
    expect(script).not.toContain('Java_com_example_"quoted"\nLine');
  });
});
