import type { LibraryHandle } from 'koffi';
import { requireKoffi } from '@native/koffi-loader';

export const GENERIC_READ = 0x80000000;
export const GENERIC_WRITE = 0x40000000;
export const OPEN_EXISTING = 3;
export const FILE_SHARE_READ_WRITE = 3;

const MAX_FIRMWARE_TABLE_BYTES = 64 * 1024 * 1024;

let kernel32: LibraryHandle | null = null;
let psapi: LibraryHandle | null = null;

export function isWindows(): boolean {
  return process.platform === 'win32';
}

// fallow-ignore-next-line unused-export -- shared kernel32 handle for FFI callers
export function getKernel32(): LibraryHandle {
  if (!kernel32) kernel32 = requireKoffi().load('kernel32.dll');
  return kernel32;
}

export function getPsapi(): LibraryHandle {
  if (!psapi) psapi = requireKoffi().load('psapi.dll');
  return psapi;
}

export function getLastError(): number {
  return getKernel32().func('uint32 GetLastError()')();
}

export function createFileW(
  path: string,
  desiredAccess: number,
  shareMode: number,
  creationDisposition: number,
  flags: number,
): bigint | null {
  const create = getKernel32().func(
    'void *CreateFileW(str16, uint32, uint32, void *, uint32, uint32, void *)',
  );
  const handle = create(path, desiredAccess, shareMode, null, creationDisposition, flags, null);
  if (typeof handle !== 'bigint' || handle === 0n || handle === 0xffffffffffffffffn) return null;
  return handle;
}

export function closeHandle(handle: bigint): void {
  getKernel32().func('int CloseHandle(void *)')(handle);
}

export function deviceIoControl(
  handle: bigint,
  ioctl: number,
  input: Buffer | null,
  outputSize: number,
): { success: boolean; output: Buffer; bytesReturned: number; errorCode: number } {
  const call = getKernel32().func(
    'int DeviceIoControl(void *, uint32, void *, uint32, void *, uint32, _Out_ uint32 *, void *)',
  );
  const output = Buffer.alloc(outputSize);
  const returned = Buffer.alloc(4);
  const success =
    call(handle, ioctl, input, input?.length ?? 0, output, outputSize, returned, null) !== 0;
  return {
    success,
    output,
    bytesReturned: returned.readUInt32LE(0),
    errorCode: success ? 0 : getLastError(),
  };
}

export function getSystemFirmwareTable(provider: number, tableId: number): Buffer | null {
  const get = getKernel32().func('uint32 GetSystemFirmwareTable(uint32, uint32, void *, uint32)');
  const size = get(provider, tableId, null, 0);
  if (size === 0 || size > MAX_FIRMWARE_TABLE_BYTES) return null;
  const buffer = Buffer.alloc(size);
  const read = get(provider, tableId, buffer, size);
  return read === 0 ? null : buffer.subarray(0, read);
}

export function enumSystemFirmwareTables(provider: number): number[] {
  const enumerate = getKernel32().func('uint32 EnumSystemFirmwareTables(uint32, void *, uint32)');
  const size = enumerate(provider, null, 0);
  if (size === 0 || size % 4 !== 0 || size > 1024 * 1024) return [];
  const buffer = Buffer.alloc(size);
  const read = enumerate(provider, buffer, size);
  const count = Math.floor(read / 4);
  const ids: number[] = [];
  for (let index = 0; index < count; index += 1) {
    ids.push(buffer.readUInt32LE(index * 4));
  }
  return ids;
}

export function readWideString(buffer: Buffer, byteLength: number): string {
  const limit = Math.max(0, Math.min(buffer.length, byteLength));
  let end = 0;
  while (end + 1 < limit && !(buffer[end] === 0 && buffer[end + 1] === 0)) end += 2;
  return buffer.toString('utf16le', 0, end);
}
