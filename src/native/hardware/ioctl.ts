import type { DeviceIoctlResult } from '@modules/hardware/types';
import {
  closeHandle,
  createFileW,
  deviceIoControl,
  GENERIC_READ,
  GENERIC_WRITE,
  getLastError,
  OPEN_EXISTING,
  FILE_SHARE_READ_WRITE,
} from './win32';

const MAX_OUTPUT = 1024 * 1024;

/** Open a device path and issue one DeviceIoControl request. */
export function sendDeviceIoctl(options: {
  devicePath: string;
  ioctl: number;
  input?: Buffer;
  outputSize?: number;
  readOnly?: boolean;
}): DeviceIoctlResult {
  const outputSize = Math.min(Math.max(options.outputSize ?? 4096, 0), MAX_OUTPUT);
  const access = options.readOnly ? GENERIC_READ : GENERIC_READ | GENERIC_WRITE;
  const handle = createFileW(options.devicePath, access, FILE_SHARE_READ_WRITE, OPEN_EXISTING, 0);
  if (handle === null || handle === 0xffffffffffffffffn) {
    return {
      devicePath: options.devicePath,
      ioctl: `0x${options.ioctl.toString(16)}`,
      success: false,
      bytesReturned: 0,
      error: `CreateFileW failed (GetLastError=${getLastError()})`,
      errorCode: getLastError(),
    };
  }
  try {
    const result = deviceIoControl(handle, options.ioctl, options.input ?? null, outputSize);
    const bytes = Math.min(result.bytesReturned, result.output.length);
    return {
      devicePath: options.devicePath,
      ioctl: `0x${options.ioctl.toString(16)}`,
      success: result.success,
      bytesReturned: result.bytesReturned,
      ...(result.success ? { outputHex: result.output.subarray(0, bytes).toString('hex') } : {}),
      ...(!result.success
        ? {
            error: `DeviceIoControl failed (GetLastError=${result.errorCode})`,
            errorCode: result.errorCode,
          }
        : {}),
    };
  } finally {
    closeHandle(handle);
  }
}
