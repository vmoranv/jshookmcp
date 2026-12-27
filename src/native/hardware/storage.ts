import type { DiskSmart } from '@modules/hardware/types';
import {
  parsePredictFailure,
  parseStorageDescriptor,
  type StorageDescriptor,
} from '@modules/hardware/parsers/storage';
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

const IOCTL_STORAGE_QUERY_PROPERTY = 0x002d1400;
const IOCTL_STORAGE_PREDICT_FAILURE = 0x002d1100;
const STORAGE_DEVICE_PROPERTY = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;

function openDrive(index: number): { handle: bigint; access: 'readwrite' | 'read' } | null {
  const path = `\\\\.\\PhysicalDrive${index}`;
  const readWrite = createFileW(
    path,
    GENERIC_READ | GENERIC_WRITE,
    FILE_SHARE_READ_WRITE,
    OPEN_EXISTING,
    0,
  );
  if (readWrite !== null && readWrite !== 0xffffffffffffffffn) {
    return { handle: readWrite, access: 'readwrite' };
  }
  const readOnly = createFileW(path, GENERIC_READ, FILE_SHARE_READ_WRITE, OPEN_EXISTING, 0);
  if (readOnly !== null && readOnly !== 0xffffffffffffffffn) {
    return { handle: readOnly, access: 'read' };
  }
  return null;
}

function queryDescriptor(handle: bigint): StorageDescriptor | undefined {
  const query = Buffer.alloc(12);
  query.writeUInt32LE(STORAGE_DEVICE_PROPERTY, 0);
  const result = deviceIoControl(handle, IOCTL_STORAGE_QUERY_PROPERTY, query, 4096);
  if (!result.success || result.bytesReturned < 36) return undefined;
  return parseStorageDescriptor(result.output.subarray(0, result.bytesReturned));
}

/**
 * Enumerate physical drives and query storage descriptors + SMART failure
 * prediction. No writes are issued. A drive that cannot be opened is skipped
 * unless it exists but is access-denied, in which case the error is returned.
 */
export async function readDiskSmart(maxDrives = 16): Promise<DiskSmart[]> {
  const disks: DiskSmart[] = [];
  let consecutiveMissing = 0;
  for (let index = 0; index < maxDrives; index += 1) {
    const devicePath = `\\\\.\\PhysicalDrive${index}`;
    const opened = openDrive(index);
    if (!opened) {
      const errorCode = getLastError();
      if (errorCode === ERROR_FILE_NOT_FOUND || errorCode === ERROR_PATH_NOT_FOUND) {
        consecutiveMissing += 1;
        if (consecutiveMissing >= 4) break;
        continue;
      }
      consecutiveMissing = 0;
      disks.push({
        devicePath,
        opened: false,
        error: `CreateFileW failed (GetLastError=${errorCode})`,
      });
      continue;
    }
    consecutiveMissing = 0;
    try {
      const descriptor = queryDescriptor(opened.handle);
      const smart: DiskSmart = {
        devicePath,
        opened: true,
        ...(descriptor ? { device: descriptor } : {}),
      };
      const predict = deviceIoControl(opened.handle, IOCTL_STORAGE_PREDICT_FAILURE, null, 516);
      if (predict.success && predict.bytesReturned >= 4) {
        const parsed = parsePredictFailure(predict.output.subarray(0, predict.bytesReturned));
        smart.smartSupported = true;
        smart.predictFailure = parsed.predictFailure;
        smart.vendorSpecificHex = parsed.vendorSpecific.toString('hex');
      } else {
        smart.smartSupported = false;
        smart.limitation = `IOCTL_STORAGE_PREDICT_FAILURE unsupported (GetLastError=${predict.errorCode}); NVMe/RAID devices often use protocol-specific SMART instead`;
      }
      disks.push(smart);
    } finally {
      closeHandle(opened.handle);
    }
  }
  return disks;
}
