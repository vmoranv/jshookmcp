import type { LoadedDriver } from '@modules/hardware/types';
import { getLastError, getPsapi } from './win32';

const MAX_DRIVERS = 4096;

function ansiString(buffer: Buffer): string {
  const end = buffer.indexOf(0);
  return buffer.toString('latin1', 0, end < 0 ? buffer.length : end);
}

/** Enumerate loaded kernel drivers/images via psapi EnumDeviceDrivers. */
export function enumerateLoadedDrivers(): LoadedDriver[] {
  const psapi = getPsapi();
  const enumDrivers = psapi.func('int EnumDeviceDrivers(void *, uint32, _Out_ uint32 *)');
  const baseName = psapi.func('uint32 GetDeviceDriverBaseNameA(void *, char *, uint32)');
  const fileName = psapi.func('uint32 GetDeviceDriverFileNameA(void *, char *, uint32)');

  const size = Buffer.alloc(4);
  enumDrivers(null, 0, size);
  const needed = size.readUInt32LE(0);
  if (needed === 0 || needed > 1024 * 1024) {
    throw new Error(`EnumDeviceDrivers reported an invalid buffer size: ${needed}`);
  }
  const images = Buffer.alloc(needed);
  if (!enumDrivers(images, images.length, size)) {
    throw new Error(`EnumDeviceDrivers failed (GetLastError=${getLastError()})`);
  }
  const count = Math.min(Math.floor(size.readUInt32LE(0) / 8), MAX_DRIVERS);
  const drivers: LoadedDriver[] = [];
  for (let index = 0; index < count; index += 1) {
    const address = images.readBigUInt64LE(index * 8);
    if (address === 0n) continue;
    const nameBuffer = Buffer.alloc(512);
    const pathBuffer = Buffer.alloc(1024);
    baseName(address, nameBuffer, nameBuffer.length);
    fileName(address, pathBuffer, pathBuffer.length);
    drivers.push({
      baseAddress: `0x${address.toString(16)}`,
      baseName: ansiString(nameBuffer),
      fileName: ansiString(pathBuffer),
    });
  }
  return drivers;
}
