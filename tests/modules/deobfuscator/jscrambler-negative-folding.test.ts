import { describe, expect, it } from 'vitest';
import { JScramberDeobfuscator } from '@modules/deobfuscator/JscramblerDeobfuscator';

describe('JScramberDeobfuscator negative and non-finite constant folding', () => {
  it('folds negative arithmetic results without throwing and leaves non-finite divisions intact', async () => {
    const deobfuscator = new JScramberDeobfuscator();
    const result = await deobfuscator.deobfuscate({
      code: 'const neg = 1 - 5; const mul = 3 * 4; const inf = 1 / 0;',
    });

    expect(result.success).toBe(true);
    expect(result.code).toContain('-4');
    expect(result.code).toContain('12');
    expect(result.code).toContain('1 / 0');
    expect(result.transformations.some((item) => item.includes('Simplified'))).toBe(true);
  });
});
