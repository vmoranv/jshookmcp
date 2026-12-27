import type { PciBar, PciConfig } from '../types';

function hex(value: number, width = 2): string {
  return value.toString(16).toUpperCase().padStart(width, '0');
}

function readU32(buf: Buffer, offset: number): number | undefined {
  return offset + 4 <= buf.length ? buf.readUInt32LE(offset) : undefined;
}

function readU16(buf: Buffer, offset: number): number | undefined {
  return offset + 2 <= buf.length ? buf.readUInt16LE(offset) : undefined;
}

function readU8(buf: Buffer, offset: number): number | undefined {
  return offset < buf.length ? buf[offset] : undefined;
}

/**
 * Decode the six standard BAR slots. A 64-bit memory BAR consumes the next
 * slot, matching the PCI header layout. Sizes are not probed (that requires
 * writing all-ones then restoring) and are reported through `sizeProbed`.
 */
export function parsePciBars(raw: Buffer): PciBar[] {
  const bars: PciBar[] = [];
  for (let slot = 0; slot < 6; slot += 1) {
    const offset = 0x10 + slot * 4;
    const value = readU32(raw, offset);
    if (value === undefined) break;
    if (value === 0) {
      bars.push({
        index: slot,
        raw: '0x00000000',
        kind: 'unknown',
        address: '0x0',
        prefetchable: false,
        sizeProbed: false,
      });
      continue;
    }
    if ((value & 1) === 1) {
      bars.push({
        index: slot,
        raw: `0x${value.toString(16)}`,
        kind: 'io',
        address: `0x${((value & 0xfffffffc) >>> 0).toString(16)}`,
        prefetchable: false,
        sizeProbed: false,
      });
      continue;
    }
    const type = (value >> 1) & 3;
    if (type === 2) {
      const high = readU32(raw, offset + 4);
      const address =
        high === undefined
          ? BigInt((value & 0xfffffff0) >>> 0)
          : (BigInt(high) << 32n) | BigInt((value & 0xfffffff0) >>> 0);
      bars.push({
        index: slot,
        raw:
          high === undefined
            ? `0x${value.toString(16)}`
            : `0x${(BigInt(high) * 0x100000000n + BigInt(value)).toString(16)}`,
        kind: 'memory64',
        address: `0x${address.toString(16)}`,
        prefetchable: (value & 8) !== 0,
        sizeProbed: false,
      });
      slot += 1;
      continue;
    }
    bars.push({
      index: slot,
      raw: `0x${value.toString(16)}`,
      kind: 'memory32',
      address: `0x${((value & 0xfffffff0) >>> 0).toString(16)}`,
      prefetchable: (value & 8) !== 0,
      sizeProbed: false,
    });
  }
  return bars;
}

/** Decode a standard PCI configuration-space header (first 64 bytes). */
export function parsePciConfig(
  raw: Buffer,
  bus: number,
  device: number,
  func: number,
  offset: number,
): PciConfig {
  const config: PciConfig = {
    bus,
    device,
    function: func,
    offset,
    bytes: raw.toString('hex'),
    bars: parsePciBars(raw),
  };
  config.vendorId = readU16(raw, 0x00);
  config.deviceId = readU16(raw, 0x02);
  config.command = readU16(raw, 0x04);
  config.status = readU16(raw, 0x06);
  config.revisionId = readU8(raw, 0x08);
  config.progIf = readU8(raw, 0x09);
  config.subclass = readU8(raw, 0x0a);
  config.classCode = readU8(raw, 0x0b);
  config.headerType = readU8(raw, 0x0e);
  config.subsystemVendorId = readU16(raw, 0x2c);
  config.subsystemId = readU16(raw, 0x2e);
  config.capabilityPointer = readU8(raw, 0x34);
  config.interruptLine = readU8(raw, 0x3c);
  config.interruptPin = readU8(raw, 0x3d);
  return config;
}

export interface ParsedPciHardwareId {
  vendorId?: string;
  deviceId?: string;
  subsystemId?: string;
  revision?: string;
}

export function parsePciHardwareId(hardwareId: string): ParsedPciHardwareId {
  const upper = hardwareId.toUpperCase();
  const vendor = /VEN_([0-9A-F]{4})/u.exec(upper)?.[1];
  const device = /DEV_([0-9A-F]{4})/u.exec(upper)?.[1];
  const subsystem = /SUBSYS_([0-9A-F]{8})/u.exec(upper)?.[1];
  const revision = /REV_([0-9A-F]{2})/u.exec(upper)?.[1];
  return {
    ...(vendor ? { vendorId: vendor } : {}),
    ...(device ? { deviceId: device } : {}),
    ...(subsystem ? { subsystemId: subsystem } : {}),
    ...(revision ? { revision } : {}),
  };
}

// fallow-ignore-next-line unused-export -- canonical PCI address formatting helper
export function formatPciAddress(bus: number, device: number, func: number): string {
  return `${hex(bus)}:${hex(device)}.${func}`;
}
