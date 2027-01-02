import { describe, expect, it, vi } from 'vitest';

vi.mock('@utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    success: vi.fn(),
  },
}));

import {
  MAX_INLINE_SUGGESTED_CODE_CHARS,
  ObfuscationDetector,
} from '@modules/detector/ObfuscationDetector';

describe('ObfuscationDetector inline code cap & JSFuck false-positive guards', () => {
  it('inlines code in suggestedArgs up to MAX_INLINE_SUGGESTED_CODE_CHARS and omits above it', () => {
    const detector = new ObfuscationDetector();

    const exactBoundaryCode = 'const a = 1;'.padEnd(MAX_INLINE_SUGGESTED_CODE_CHARS, ' ');
    const boundaryResult = detector.detect(exactBoundaryCode);
    expect(boundaryResult.toolRecommendations[0]?.suggestedArgs).toMatchObject({
      code: exactBoundaryCode,
    });
    expect(boundaryResult.toolRecommendations[0]?.suggestedArgs?.codeOmitted).toBeUndefined();

    const oversizedCode =
      'function boot(){ return __webpack_require__(0); }\n' +
      ' '.repeat(MAX_INLINE_SUGGESTED_CODE_CHARS);
    expect(oversizedCode.length).toBeGreaterThan(MAX_INLINE_SUGGESTED_CODE_CHARS);

    const oversizedResult = detector.detect(oversizedCode);
    const rec = oversizedResult.toolRecommendations[0];
    expect(rec?.tool).toBe('webcrack_unpack');
    expect(rec?.suggestedArgs).toEqual({
      codeOmitted: true,
      codeLength: oversizedCode.length,
      unpack: true,
      unminify: true,
    });
    expect(rec?.suggestedArgs?.code).toBeUndefined();
  });

  it('does not misclassify empty or whitespace-only input as jsfuck', () => {
    const detector = new ObfuscationDetector();

    expect(detector.detect('').types).not.toContain('jsfuck');
    expect(detector.detect('   \n\t  ').types).not.toContain('jsfuck');
    expect(detector.detect('   \n\t  ').types).toEqual(['unknown']);
    expect(detector.detect('[][(![]+[])[+[]]]').types).toContain('jsfuck');
  });

  it('does not confuse a small Uint8Array followed by distant brackets with large WASM bytecode', () => {
    const detector = new ObfuscationDetector();
    const tinyArrayWithDistantBracket =
      'WebAssembly.instantiate(buf); const small = new Uint8Array([1, 2]);\n' +
      '//'.padEnd(9_000, 'a') +
      '\nconst later = [x];';

    const result = detector.detect(tinyArrayWithDistantBracket);
    expect(result.types).not.toContain('wasm-vm');
  });
});
