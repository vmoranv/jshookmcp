import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeEntry {
  fileName: string;
  uncompressedSize: number;
  chunks?: Buffer[];
}

interface FakeZipFile extends EventEmitter {
  readEntry: () => void;
  close: ReturnType<typeof vi.fn>;
  openReadStream: (
    entry: FakeEntry,
    cb: (err: Error | null, stream?: EventEmitter & { destroy: ReturnType<typeof vi.fn> }) => void,
  ) => void;
}

let activeEntries: FakeEntry[] = [];
let lastZipFile: FakeZipFile | undefined;
let lastDestroyedStream: { destroy: ReturnType<typeof vi.fn> } | undefined;

vi.mock('yauzl', () => ({
  open: (
    _apkPath: string,
    _opts: unknown,
    cb: (err: Error | null, zipFile?: FakeZipFile) => void,
  ) => {
    let cursor = 0;
    const emitter = new EventEmitter();
    const zipFile: FakeZipFile = Object.assign(emitter, {
      close: vi.fn(),
      readEntry: () => {
        queueMicrotask(() => {
          const next = activeEntries.at(cursor);
          cursor += 1;
          if (next) {
            zipFile.emit('entry', next);
          } else {
            zipFile.emit('end');
          }
        });
      },
      openReadStream: (
        entry: FakeEntry,
        streamCb: (
          err: Error | null,
          stream?: EventEmitter & { destroy: ReturnType<typeof vi.fn> },
        ) => void,
      ) => {
        const stream = Object.assign(new EventEmitter(), { destroy: vi.fn() });
        lastDestroyedStream = stream;
        streamCb(null, stream);
        queueMicrotask(() => {
          for (const chunk of entry.chunks ?? []) {
            stream.emit('data', chunk);
          }
          stream.emit('end');
        });
      },
    });
    lastZipFile = zipFile;
    cb(null, zipFile);
  },
}));

import { decodeApkManifest, listZipEntries } from '@modules/binary-instrument/apk-zip-inspection';

describe('apk-zip-inspection entry and decompressed byte caps', () => {
  beforeEach(() => {
    activeEntries = [];
    lastZipFile = undefined;
    lastDestroyedStream = undefined;
  });

  it('closes zipFile on normal completion and rejects archives exceeding maxEntries', async () => {
    activeEntries = [
      { fileName: 'classes.dex', uncompressedSize: 10 },
      { fileName: 'AndroidManifest.xml', uncompressedSize: 10 },
    ];
    const ok = await listZipEntries('normal.apk', { maxEntries: 5 });
    expect(ok).toEqual({ success: true, entries: ['classes.dex', 'AndroidManifest.xml'] });
    expect(lastZipFile?.close).toHaveBeenCalledTimes(1);

    activeEntries = [
      { fileName: 'e1', uncompressedSize: 1 },
      { fileName: 'e2', uncompressedSize: 1 },
      { fileName: 'e3', uncompressedSize: 1 },
    ];
    const capped = await listZipEntries('bomb.apk', { maxEntries: 2 });
    expect(capped.success).toBe(false);
    if (!capped.success) {
      expect(capped.error).toContain('maximum entry count');
    }
    expect(lastZipFile?.close).toHaveBeenCalledTimes(1);
  });

  it('rejects header-declared and spoofed-stream oversized manifest entries', async () => {
    activeEntries = [{ fileName: 'AndroidManifest.xml', uncompressedSize: 1024 }];
    const headerCapped = await decodeApkManifest('big-header.apk', { maxEntryBytes: 32 });
    expect(headerCapped.success).toBe(false);
    if (!headerCapped.success) {
      expect(headerCapped.error).toContain('maximum uncompressed size');
    }
    expect(lastZipFile?.close).toHaveBeenCalledTimes(1);

    activeEntries = [
      {
        fileName: 'AndroidManifest.xml',
        uncompressedSize: 4,
        chunks: [Buffer.alloc(20, 0x41), Buffer.alloc(20, 0x42)],
      },
    ];
    const streamCapped = await decodeApkManifest('spoofed-stream.apk', { maxEntryBytes: 32 });
    expect(streamCapped.success).toBe(false);
    if (!streamCapped.success) {
      expect(streamCapped.error).toContain('maximum uncompressed size');
    }
    expect(lastDestroyedStream?.destroy).toHaveBeenCalledTimes(1);
    expect(lastZipFile?.close).toHaveBeenCalledTimes(1);
  });
});
