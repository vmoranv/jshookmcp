import { describe, expect, it } from 'vitest';
import { batchMemoryWrite } from '@modules/process/memory/writer';

describe('batchMemoryWrite 64-bit BigInt overlap detection', () => {
  it('serializes overlapping patches above 2^53 so the later patch deterministically wins', async () => {
    const targetMemory = new Map<string, string>();
    const executionOrder: string[] = [];

    const result = await batchMemoryWrite(
      4242,
      [
        { address: '0x7fff000000000000', data: 'aa', encoding: 'hex' },
        { address: '0x7fff000000000000', data: 'bb', encoding: 'hex' },
      ],
      async (_pid, address, data) => {
        if (data === 'aa') {
          await new Promise((resolve) => {
            setTimeout(resolve, 35);
          });
        }
        executionOrder.push(data);
        targetMemory.set(address, data);
        return { success: true, bytesWritten: 1 };
      },
    );

    expect(result.success).toBe(true);
    expect(executionOrder).toEqual(['aa', 'bb']);
    expect(targetMemory.get('0x7fff000000000000')).toBe('bb');
  });

  it('detects byte-level overlap at high 64-bit addresses separated by 1 byte', async () => {
    const completionOrder: string[] = [];

    await batchMemoryWrite(
      4242,
      [
        { address: '0x1000000000000000', data: '11223344', encoding: 'hex' },
        { address: '0x1000000000000001', data: 'ff', encoding: 'hex' },
      ],
      async (_pid, _address, data) => {
        if (data === '11223344') {
          await new Promise((resolve) => {
            setTimeout(resolve, 30);
          });
        }
        completionOrder.push(data);
        return { success: true, bytesWritten: data.length / 2 };
      },
    );

    expect(completionOrder).toEqual(['11223344', 'ff']);
  });
});
