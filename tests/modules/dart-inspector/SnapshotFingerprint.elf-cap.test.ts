import { describe, expect, it, vi } from 'vitest';
import { DART_SNAPSHOT_MAGIC } from '@modules/dart-inspector/snapshot-types';

const mockFileState = vi.hoisted(() => ({
  buffer: globalThis.Buffer.alloc(0) as Buffer,
  reportedSize: 0,
}));

vi.mock('node:fs/promises', () => ({
  stat: vi.fn(async () => ({ size: mockFileState.reportedSize })),
  open: vi.fn(async () => ({
    read: async (target: Buffer, offset: number, length: number, position: number) => {
      const start = Math.max(0, position);
      const avail = Math.max(0, Math.min(length, mockFileState.buffer.length - start));
      if (avail > 0) {
        mockFileState.buffer.copy(target, offset, start, start + avail);
      }
      return { bytesRead: avail, buffer: target };
    },
    close: async () => undefined,
  })),
}));

import {
  MAX_ELF_SECTION_BUFFER_BYTES,
  SnapshotFingerprint,
} from '@modules/dart-inspector/SnapshotFingerprint';

const VALID_HASH_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function buildElfWithOversizedSection(
  oversizedTarget: 'dynstr' | 'dynsym',
  oversizedBytes: number,
): Buffer {
  const buf = Buffer.alloc(1024, 0);
  buf.writeUInt8(0x7f, 0);
  buf.write('ELF', 1, 'ascii');
  buf.writeUInt8(2, 4); // ELFCLASS64
  buf.writeUInt8(1, 5); // ELFDATA2LSB

  // Valid Dart snapshot header at 0x80 for byte-scan fallback recovery
  buf.writeUInt32LE(DART_SNAPSHOT_MAGIC, 0x80);
  buf.writeUInt32LE(2, 0x84);
  Buffer.from(VALID_HASH_HEX, 'hex').copy(buf, 0x88);
  buf.write('product no-fp arm64\0', 0xa8, 'utf8');

  const shoff = 0x200;
  buf.writeBigUInt64LE(BigInt(shoff), 0x28);
  buf.writeUInt16LE(64, 0x3a);
  buf.writeUInt16LE(3, 0x3c);

  const dynsymShdr = shoff + 64;
  buf.writeUInt32LE(11, dynsymShdr + 0x04);
  buf.writeBigUInt64LE(0x300n, dynsymShdr + 0x18);
  buf.writeBigUInt64LE(
    BigInt(oversizedTarget === 'dynsym' ? oversizedBytes : 24),
    dynsymShdr + 0x20,
  );
  buf.writeUInt32LE(2, dynsymShdr + 0x28);
  buf.writeBigUInt64LE(24n, dynsymShdr + 0x38);

  const dynstrShdr = shoff + 128;
  buf.writeUInt32LE(3, dynstrShdr + 0x04);
  buf.writeBigUInt64LE(0x380n, dynstrShdr + 0x18);
  buf.writeBigUInt64LE(
    BigInt(oversizedTarget === 'dynstr' ? oversizedBytes : 32),
    dynstrShdr + 0x20,
  );

  return buf;
}

describe('SnapshotFingerprint MAX_ELF_SECTION_BUFFER_BYTES guard', () => {
  it('rejects oversized .dynstr (> 64 MiB) without Buffer.alloc OOM and falls back to byte-scan', async () => {
    const hostileSize = MAX_ELF_SECTION_BUFFER_BYTES + 4096;
    mockFileState.buffer = buildElfWithOversizedSection('dynstr', hostileSize);
    mockFileState.reportedSize = hostileSize * 2;

    const fp = new SnapshotFingerprint();
    const header = await fp.parseHeader('/virtual/libapp_dynstr.so', { maxScanBytes: 1024 });

    expect(header.source).toBe('byte-scan');
    expect(header.hash).toBe(VALID_HASH_HEX);
    expect(header.fileOffset).toBe(0x80);
  });

  it('rejects oversized .dynsym (> 64 MiB) without Buffer.alloc OOM and falls back to byte-scan', async () => {
    const hostileSize = MAX_ELF_SECTION_BUFFER_BYTES + 24 * 1024;
    mockFileState.buffer = buildElfWithOversizedSection('dynsym', hostileSize);
    mockFileState.reportedSize = hostileSize * 2;

    const fp = new SnapshotFingerprint();
    const header = await fp.parseHeader('/virtual/libapp_dynsym.so', { maxScanBytes: 1024 });

    expect(header.source).toBe('byte-scan');
    expect(header.hash).toBe(VALID_HASH_HEX);
  });
});
