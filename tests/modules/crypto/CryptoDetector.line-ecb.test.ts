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

import { CryptoDetector } from '@modules/crypto/CryptoDetector';

describe('CryptoDetector case-insensitive line reporting, ECB MemberExpression, and cache cleanup', () => {
  it('reports accurate 1-based line numbers for lowercase keywords and ignores non-word substrings', async () => {
    const detector = new CryptoDetector();
    const code = [
      'const myAESHelper = 1;',
      'const padding = 2;',
      'const digest = sha256(payload);',
      'const cipher = aes(block);',
    ].join('\n');

    const result = await detector.detect({ code });
    const shaAlgo = result.algorithms.find((a) => a.name.toUpperCase() === 'SHA256');
    const aesAlgo = result.algorithms.find((a) => a.name.toUpperCase() === 'AES');

    expect(shaAlgo?.location?.line).toBe(3);
    expect(aesAlgo?.location?.line).toBe(4);
    expect(Reflect.get(detector, 'lineStartsCode')).toBeUndefined();
    expect(Reflect.get(detector, 'lineStarts')).toBeUndefined();
  });

  it('flags ECB mode configured via CryptoJS.mode.ECB MemberExpression', async () => {
    const detector = new CryptoDetector();
    const code = `
      const encrypted = CryptoJS.AES.encrypt(data, key, {
        mode: CryptoJS.mode.ECB,
        padding: CryptoJS.pad.Pkcs7,
      });
    `;

    const result = await detector.detect({ code });
    const hasEcbIssue = result.securityIssues?.some(
      (sec) => sec.ruleName === 'ecb-mode' || sec.issue.toUpperCase().includes('ECB'),
    );
    expect(hasEcbIssue).toBe(true);
  });
});
