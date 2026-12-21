import { describe, expect, it } from 'vitest';
import { decodeStrings, removeDeadCode } from '@modules/deobfuscator/AdvancedDeobfuscator.ast';

describe('AdvancedDeobfuscator hoisted declaration preservation and chunked fromCharCode', () => {
  it('preserves hoisted function and var declarations following return/throw during dead-code removal', () => {
    const src = `
      function compute() {
        return helper();
        const unreachable = 123;
        function helper() {
          return 42;
        }
        var hoistedVar;
      }
    `;
    const cleaned = removeDeadCode(src);
    expect(cleaned).toContain('function helper()');
    expect(cleaned).toContain('var hoistedVar');
    expect(cleaned).not.toContain('unreachable');
  });

  it('decodes String.fromCharCode calls with >10,000 arguments without stack overflow', () => {
    const codes = Array.from({ length: 150_000 }, () => 65).join(',');
    const src = `const big = String.fromCharCode(${codes});`;
    const decoded = decodeStrings(src);
    expect(decoded).toContain('A'.repeat(100));
    expect(decoded).not.toContain('String.fromCharCode');
  });
});
