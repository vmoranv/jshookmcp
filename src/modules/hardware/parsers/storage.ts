import type { DiskSmart } from '../types';

export interface StorageDescriptor {
  vendor: string;
  product: string;
  revision: string;
  serial: string;
  busType: number;
  deviceType: number;
  removableMedia: boolean;
  commandQueueing: boolean;
}

function asciiAt(buffer: Buffer, offset: number): string {
  if (!Number.isInteger(offset) || offset <= 0 || offset >= buffer.length) return '';
  const end = buffer.indexOf(0, offset);
  return buffer.toString('ascii', offset, end < 0 ? buffer.length : end).trim();
}

/**
 * Parse STORAGE_DEVICE_DESCRIPTOR (input is the raw IOCTL output buffer).
 * Offsets follow the Windows SDK layout: Version/Size at 0/4, bytes at 8-11,
 * string offsets at 12/16/20/24, BusType at 28.
 */
export function parseStorageDescriptor(buffer: Buffer): StorageDescriptor {
  if (buffer.length < 36) {
    throw new Error(`STORAGE_DEVICE_DESCRIPTOR too short: ${buffer.length} bytes`);
  }
  return {
    vendor: asciiAt(buffer, buffer.readUInt32LE(12)),
    product: asciiAt(buffer, buffer.readUInt32LE(16)),
    revision: asciiAt(buffer, buffer.readUInt32LE(20)),
    serial: asciiAt(buffer, buffer.readUInt32LE(24)),
    busType: buffer.readUInt32LE(28),
    deviceType: buffer[8] ?? 0,
    removableMedia: (buffer[10] ?? 0) !== 0,
    commandQueueing: (buffer[11] ?? 0) !== 0,
  };
}

/** Parse STORAGE_PREDICT_FAILURE (PredictFailure + 512 vendor bytes). */
export function parsePredictFailure(buffer: Buffer): {
  predictFailure: boolean;
  vendorSpecific: Buffer;
} {
  if (buffer.length < 4) {
    throw new Error(`STORAGE_PREDICT_FAILURE too short: ${buffer.length} bytes`);
  }
  return {
    predictFailure: buffer.readUInt32LE(0) !== 0,
    vendorSpecific: buffer.subarray(4, Math.min(buffer.length, 516)),
  };
}

// fallow-ignore-next-line unused-export
export const STORAGE_BUS_TYPES: Readonly<Record<number, string>> = {
  0: 'unknown',
  1: 'scsi',
  2: 'atapi',
  3: 'ata',
  4: '1394',
  5: 'ssa',
  6: 'fibre',
  7: 'usb',
  8: 'raid',
  9: 'iscsi',
  10: 'sas',
  11: 'sata',
  12: 'sd',
  13: 'mmc',
  14: 'virtual',
  15: 'fileBackedVirtual',
  16: 'spaces',
  17: 'nvme',
  18: 'scm',
  19: 'ufs',
};

// fallow-ignore-next-line unused-export
export function emptyDiskSmart(devicePath: string, error: string): DiskSmart {
  return { devicePath, opened: false, error };
}
