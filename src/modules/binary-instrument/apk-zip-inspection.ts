import {
  open as openZipArchive,
  type Entry as ZipEntry,
  type ZipFile as YauzlZipFile,
} from 'yauzl';
import { getReverseEngineeringConfig } from '@utils/reverseEngineeringConfig';
import { parseAxml } from '@modules/axml-parser';

/** Maximum number of ZIP central-directory entries scanned per APK archive. */
export const MAX_APK_ZIP_ENTRIES = 65_536;

/** Maximum uncompressed byte size permitted when reading an APK manifest/entry into memory. */
export const MAX_APK_ENTRY_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

export type ApkManifestDecodeResult =
  | { success: true; format: 'xml'; decodedBy: string; manifest: string }
  | { success: true; format: 'binary-axml'; decodedBy: 'zip-entry'; buffer: Buffer }
  | { success: false; error: string };

export interface ZipInspectionLimits {
  maxEntries?: number;
  maxEntryBytes?: number;
}

export interface DecodeApkManifestOptions extends ZipInspectionLimits {
  decodeBinaryManifest?: () => Promise<string | undefined>;
}

/**
 * List entry paths inside an APK/ZIP archive while enforcing an entry-count ceiling
 * to defend against central-directory zip bombs.
 *
 * @param apkPath - Filesystem path to the APK or ZIP archive.
 * @param limits - Optional override for maximum entry count.
 * @returns Entry name list on success, or a structured error description.
 */
export async function listZipEntries(
  apkPath: string,
  limits: ZipInspectionLimits = {},
): Promise<{ success: true; entries: string[] } | { success: false; error: string }> {
  const maxEntries = limits.maxEntries ?? MAX_APK_ZIP_ENTRIES;
  try {
    const zipFile = await openZipFile(apkPath);
    const entries = await new Promise<string[]>((resolve, reject) => {
      const names: string[] = [];
      let settled = false;

      const closeZip = () => {
        try {
          zipFile.close();
        } catch {
          // ignore close errors after early termination
        }
      };
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        zipFile.removeListener('entry', onEntry);
        zipFile.removeListener('end', onEnd);
        zipFile.removeListener('error', onError);
        callback();
      };
      const onEntry = (entry: ZipEntry) => {
        if (names.length >= maxEntries) {
          finish(() => {
            reject(new Error(`ZIP archive exceeds maximum entry count (${maxEntries})`));
          });
          closeZip();
          return;
        }
        names.push(entry.fileName);
        zipFile.readEntry();
      };
      const onEnd = () => {
        finish(() => {
          closeZip();
          resolve(names);
        });
      };
      const onError = (error: Error) => {
        finish(() => {
          closeZip();
          reject(error);
        });
      };

      zipFile.on('entry', onEntry);
      zipFile.on('end', onEnd);
      zipFile.on('error', onError);
      zipFile.readEntry();
    });

    return { success: true, entries };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Stream a single named entry from an APK/ZIP archive into a Buffer while enforcing
 * both central-directory entry count and streaming decompressed byte ceilings.
 *
 * @param apkPath - Filesystem path to the APK or ZIP archive.
 * @param entryName - Exact entry filename within the archive.
 * @param limits - Optional overrides for maximum entry count and uncompressed bytes.
 * @returns Decompressed entry buffer or structured error description.
 */
async function readZipEntryBuffer(
  apkPath: string,
  entryName: string,
  limits: ZipInspectionLimits = {},
): Promise<{ success: true; buffer: Buffer } | { success: false; error: string }> {
  const maxEntries = limits.maxEntries ?? MAX_APK_ZIP_ENTRIES;
  const maxEntryBytes = limits.maxEntryBytes ?? MAX_APK_ENTRY_UNCOMPRESSED_BYTES;
  try {
    const zipFile = await openZipFile(apkPath);
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      let scannedEntries = 0;

      const closeZip = () => {
        try {
          zipFile.close();
        } catch {
          // ignore close errors after early return
        }
      };
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        zipFile.removeListener('entry', onEntry);
        zipFile.removeListener('end', onEnd);
        zipFile.removeListener('error', onError);
        callback();
      };
      const onEntry = (entry: ZipEntry) => {
        scannedEntries += 1;
        if (scannedEntries > maxEntries) {
          finish(() => {
            reject(new Error(`ZIP archive exceeds maximum entry count (${maxEntries})`));
          });
          closeZip();
          return;
        }
        if (entry.fileName !== entryName) {
          zipFile.readEntry();
          return;
        }
        if (Number.isFinite(entry.uncompressedSize) && entry.uncompressedSize > maxEntryBytes) {
          finish(() => {
            reject(
              new Error(
                `ZIP entry "${entryName}" exceeds maximum uncompressed size (${maxEntryBytes} bytes)`,
              ),
            );
          });
          closeZip();
          return;
        }

        zipFile.openReadStream(entry, (error, stream) => {
          if (error || !stream) {
            finish(() => reject(error ?? new Error(`Unable to read ZIP entry: ${entryName}`)));
            closeZip();
            return;
          }

          readStreamToBuffer(stream, maxEntryBytes)
            .then((content) => {
              finish(() => resolve(content));
              closeZip();
            })
            .catch((streamError) => {
              finish(() => reject(streamError));
              closeZip();
            });
        });
      };
      const onEnd = () => {
        finish(() => {
          closeZip();
          reject(new Error(`ZIP entry not found: ${entryName}`));
        });
      };
      const onError = (error: Error) => {
        finish(() => {
          closeZip();
          reject(error);
        });
      };

      zipFile.on('entry', onEntry);
      zipFile.on('end', onEnd);
      zipFile.on('error', onError);
      zipFile.readEntry();
    });

    return { success: true, buffer };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function decodeApkManifest(
  apkPath: string,
  options: DecodeApkManifestOptions = {},
): Promise<ApkManifestDecodeResult> {
  const manifestResult = await readZipEntryBuffer(apkPath, 'AndroidManifest.xml', options);
  if (!manifestResult.success) {
    return { success: false, error: manifestResult.error };
  }

  const manifestText = decodeTextEntry(manifestResult.buffer);
  if (manifestText !== null) {
    return {
      success: true,
      format: 'xml',
      decodedBy: 'zip-entry',
      manifest: manifestText,
    };
  }

  // Try JADX CLI if available
  const decodedManifest = await options.decodeBinaryManifest?.();
  if (decodedManifest?.trimStart().startsWith('<')) {
    return {
      success: true,
      format: 'xml',
      decodedBy: 'jadx_cli',
      manifest: decodedManifest,
    };
  }

  // Fallback to built-in AXML parser
  const axmlParsed = parseAxml(manifestResult.buffer);
  if (axmlParsed?.trimStart().startsWith('<')) {
    return {
      success: true,
      format: 'xml',
      decodedBy: 'axml_parser',
      manifest: axmlParsed,
    };
  }

  return {
    success: true,
    format: 'binary-axml',
    decodedBy: 'zip-entry',
    buffer: manifestResult.buffer,
  };
}

function openZipFile(apkPath: string): Promise<YauzlZipFile> {
  return new Promise((resolve, reject) => {
    openZipArchive(
      apkPath,
      {
        autoClose: true,
        lazyEntries: true,
        decodeStrings: true,
        validateEntrySizes: true,
        strictFileNames: false,
      },
      (error, zipFile) => {
        if (error || !zipFile) {
          reject(error ?? new Error(`Unable to open ZIP archive: ${apkPath}`));
          return;
        }
        resolve(zipFile);
      },
    );
  });
}

/**
 * Read a ZIP entry stream into a single Buffer while aborting immediately if
 * cumulative decompressed bytes exceed `maxBytes` (defeating spoofed-header zip bombs).
 *
 * @param stream - Readable decompressed entry stream from `yauzl`.
 * @param maxBytes - Hard ceiling on decompressed byte count.
 * @returns Concatenated Buffer of the entry contents.
 */
function readStreamToBuffer(
  stream: NodeJS.ReadableStream,
  maxBytes = MAX_APK_ENTRY_UNCOMPRESSED_BYTES,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      const destroyable = stream as NodeJS.ReadableStream & { destroy?: (err?: Error) => void };
      destroyable.destroy?.();
      reject(error);
    };

    stream.on('data', (chunk: string | Buffer) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        fail(new Error(`ZIP entry exceeds maximum uncompressed size (${maxBytes} bytes)`));
        return;
      }
      chunks.push(buf);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    stream.on('error', (error: Error) => {
      fail(error);
    });
  });
}

function decodeTextEntry(buffer: Buffer): string | null {
  if (buffer.length === 0) return '';

  const config = getReverseEngineeringConfig().apk;
  const sample = buffer.subarray(
    0,
    Math.min(buffer.length, config.dexIntakeManifestTextSampleBytes),
  );
  let controlByteCount = 0;
  for (const byte of sample) {
    if (byte === 0) return null;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) {
      controlByteCount += 1;
    }
  }

  if (controlByteCount > sample.length * config.dexIntakeManifestControlByteRatio) {
    return null;
  }

  const text = buffer.toString('utf8');
  return text.trimStart().startsWith('<') ? text : null;
}
