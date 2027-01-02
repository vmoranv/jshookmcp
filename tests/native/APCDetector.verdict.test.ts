import { describe, expect, it, vi } from 'vitest';
import { detectApcInjection } from '@native/APCDetector';

const fixture = vi.hoisted(() => ({ count: 0, suspended: false }));
vi.mock('@native/koffi-loader', () => ({
  requireKoffi: () => ({ address: (buffer: Buffer) => buffer }),
}));
vi.mock('@native/Win32API', () => {
  let index = 0;
  const lib = {
    func(signature: string) {
      if (signature.includes('CreateToolhelp32Snapshot'))
        return () => {
          index = 0;
          return 1;
        };
      if (signature.includes('OpenThread')) return () => 2;
      if (signature.includes('Thread32First') || signature.includes('Thread32Next')) {
        return (_: unknown, buffer: Buffer) => {
          if (index >= fixture.count) return 0;
          buffer.writeUInt32LE(10 + index++, 8);
          buffer.writeUInt32LE(88, 12);
          return 1;
        };
      }
      if (signature.includes('NtQuerySystemInformation')) {
        return (_: unknown, buffer: Buffer) => {
          buffer.writeUInt32LE(fixture.count, 4);
          buffer.writeBigUInt64LE(88n, 80);
          for (let i = 0; i < fixture.count; i++) {
            const offset = 256 + 80 * i;
            buffer.writeBigUInt64LE(BigInt(10 + i), offset + 48);
            if (fixture.suspended) {
              buffer.writeUInt32LE(5, offset + 68);
              buffer.writeUInt32LE(6, offset + 72);
            }
          }
          return 0;
        };
      }
      return () => 0;
    },
  };
  return { getKernel32: () => lib, getNtdll: () => lib };
});

describe('APC verdict with unconfirmed thread state evidence', () => {
  it.each([1, 2, 3, 12])('keeps %i suspended threads as unconfirmed signals', (count) => {
    fixture.count = count;
    fixture.suspended = true;
    const result = detectApcInjection(88);
    expect(result).toMatchObject({
      success: true,
      verdict: 'suspicious',
      suspiciousThreads: count,
    });
    expect(result.riskReasons).toHaveLength(count);
    expect(result.apcThreads.every((thread) => thread.userApcCount === null)).toBe(true);
  });
  it('does not flag a large thread count without suspicious state', () => {
    fixture.count = 12;
    fixture.suspended = false;
    expect(detectApcInjection(88)).toMatchObject({
      success: true,
      verdict: 'clean',
      suspiciousThreads: 0,
    });
  });
});
