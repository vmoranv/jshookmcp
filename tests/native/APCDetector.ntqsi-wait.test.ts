import { describe, expect, it } from 'vitest';
import { parseSystemProcessThreadsX64 } from '@native/APCDetector';

function buildSystemProcessBuffer(
  entries: Array<{
    pid: number;
    threads: Array<{ tid: number; state: number; waitReason: number; startAddress: bigint }>;
  }>,
): Buffer {
  const SYS_PROC_SIZE = 256;
  const SYS_THREAD_SIZE = 80;
  const chunks: Buffer[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries.at(i);
    if (!entry) continue;
    const blockSize = SYS_PROC_SIZE + entry.threads.length * SYS_THREAD_SIZE;
    const buf = Buffer.alloc(blockSize);
    const isLast = i === entries.length - 1;
    buf.writeUInt32LE(isLast ? 0 : blockSize, 0);
    buf.writeUInt32LE(entry.threads.length, 4);
    buf.writeBigUInt64LE(BigInt(entry.pid), 80);
    for (let t = 0; t < entry.threads.length; t++) {
      const th = entry.threads.at(t);
      if (!th) continue;
      const off = SYS_PROC_SIZE + t * SYS_THREAD_SIZE;
      buf.writeBigUInt64LE(th.startAddress, off + 32);
      buf.writeBigUInt64LE(BigInt(th.tid), off + 48);
      buf.writeUInt32LE(th.state, off + 68);
      buf.writeUInt32LE(th.waitReason, off + 72);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

describe('APCDetector parseSystemProcessThreadsX64', () => {
  it('extracts per-thread wait states and start addresses for the target PID', () => {
    const raw = buildSystemProcessBuffer([
      {
        pid: 1001,
        threads: [{ tid: 10, state: 2, waitReason: 0, startAddress: 0x1000n }],
      },
      {
        pid: 4242,
        threads: [
          { tid: 201, state: 5, waitReason: 6, startAddress: 0x7ff700010000n },
          { tid: 202, state: 5, waitReason: 5, startAddress: 0x7ff700020000n },
        ],
      },
    ]);

    const threads = parseSystemProcessThreadsX64(raw, 4242);
    expect(threads.size).toBe(2);
    expect(threads.get(201)).toEqual({
      threadId: 201,
      threadState: 5,
      waitReason: 6,
      startAddress: 0x7ff700010000n,
    });
    expect(threads.get(202)).toEqual({
      threadId: 202,
      threadState: 5,
      waitReason: 5,
      startAddress: 0x7ff700020000n,
    });
  });

  it('returns an empty map when the target PID is absent', () => {
    const raw = buildSystemProcessBuffer([
      {
        pid: 555,
        threads: [{ tid: 99, state: 5, waitReason: 13, startAddress: 0x1234n }],
      },
    ]);
    expect(parseSystemProcessThreadsX64(raw, 9999).size).toBe(0);
  });

  it('does not let a corrupt count read thread data from the next record', () => {
    const raw = Buffer.alloc(512);
    raw.writeUInt32LE(256, 0);
    raw.writeUInt32LE(1, 4);
    raw.writeBigUInt64LE(1n, 80);
    raw.writeBigUInt64LE(31n, 304);
    raw.writeBigUInt64LE(2n, 336);
    expect(parseSystemProcessThreadsX64(raw, 1).size).toBe(0);
  });
});
