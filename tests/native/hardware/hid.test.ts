/**
 * HID cap-struct decoding tests.
 *
 * These are the regression tests for a real out-of-bounds read: the stride of
 * HIDP_VALUE_CAPS / HIDP_BUTTON_CAPS was taken as 56/24 while the x64 structs
 * are 72 bytes each, and HIDP_CAPS was parsed with u32 report-length fields at
 * the wrong offsets. The fake FFI below hands the module a buffer the OS would
 * have filled, so a wrong stride shows up as garbage in the second record
 * instead of silently agreeing with a hand-written fixture.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ffi = vi.hoisted(() => new Map<string, (...args: never[]) => unknown>());

const fakeKoffi = vi.hoisted(() => ({
  load: (_library: string) => ({
    func: (signature: string) => {
      const name = /([A-Za-z_]\w*)\s*\(/.exec(signature)?.[1] ?? '';
      return (...args: unknown[]) => {
        const impl = ffi.get(name);
        if (!impl) throw new Error(`unexpected FFI call: ${name}`);
        return (impl as (...inner: unknown[]) => unknown)(...args);
      };
    },
  }),
}));

vi.mock('@native/koffi-loader', () => ({
  requireKoffi: () => fakeKoffi,
  getKoffi: () => fakeKoffi,
  isKoffiAvailable: () => true,
}));

const { createFileW, deviceIoControl } = vi.hoisted(() => ({
  createFileW: vi.fn((): bigint | null => 0x1234n),
  deviceIoControl: vi.fn(() => ({
    success: true,
    output: Buffer.from('05010a', 'hex'),
    bytesReturned: 3,
    errorCode: 0,
  })),
}));

vi.mock('@native/hardware/win32', () => ({
  closeHandle: vi.fn(),
  createFileW,
  deviceIoControl,
  GENERIC_READ: 0x80000000,
  GENERIC_WRITE: 0x40000000,
  OPEN_EXISTING: 3,
  FILE_SHARE_READ_WRITE: 3,
}));

import {
  enumerateHidReportDescriptors,
  HIDP_BUTTON_CAPS_SIZE,
  HIDP_CAPS_SIZE,
  HIDP_VALUE_CAPS_SIZE,
} from '@native/hardware/hid';

const DEVICE_PATH = String.raw`\\?\hid#vid_046d&pid_c52b#7&2a1c3f4e&0&0000`;

interface ValueRecord {
  usagePage: number;
  reportId: number;
  bitSize: number;
  logicalMin: number;
  logicalMax: number;
  usageMin: number;
  usageMax: number;
  /** IsRange @+12; defaults to true (the UsageMin/UsageMax union member). */
  isRange?: boolean;
}

interface ButtonRecord {
  usagePage: number;
  reportId: number;
  usageMin: number;
  usageMax: number;
  /** IsRange @+12; defaults to true (the UsageMin/UsageMax union member). */
  isRange?: boolean;
}

interface CapsFields {
  usage: number;
  usagePage: number;
  inputReportByteLength: number;
  outputReportByteLength: number;
  featureReportByteLength: number;
  inputButtonCount: number;
  inputValueCount: number;
}

const DEFAULT_CAPS: CapsFields = {
  usage: 0x0002,
  usagePage: 0x0001,
  inputReportByteLength: 64,
  outputReportByteLength: 8,
  featureReportByteLength: 32,
  inputButtonCount: 0,
  inputValueCount: 0,
};

/** Writes one HIDP_VALUE_CAPS at `base` using the true x64 layout. */
function writeValueRecord(buffer: Buffer, base: number, record: ValueRecord): void {
  buffer.writeUInt16LE(record.usagePage, base + 0);
  buffer.writeUInt8(record.reportId, base + 2);
  buffer.writeUInt8(record.isRange === false ? 0 : 1, base + 12);
  buffer.writeUInt16LE(record.bitSize, base + 18);
  buffer.writeUInt16LE(1, base + 20); // ReportCount
  buffer.writeInt32LE(record.logicalMin, base + 40);
  buffer.writeInt32LE(record.logicalMax, base + 44);
  buffer.writeUInt16LE(record.usageMin, base + 56);
  buffer.writeUInt16LE(record.usageMax, base + 58);
}

/** Writes one HIDP_BUTTON_CAPS at `base` using the true x64 layout. */
function writeButtonRecord(buffer: Buffer, base: number, record: ButtonRecord): void {
  buffer.writeUInt16LE(record.usagePage, base + 0);
  buffer.writeUInt8(record.reportId, base + 2);
  buffer.writeUInt8(record.isRange === false ? 0 : 1, base + 12);
  buffer.writeUInt16LE(record.usageMin, base + 56);
  buffer.writeUInt16LE(record.usageMax, base + 58);
}

interface FfiOptions {
  caps?: Partial<CapsFields>;
  valueRecords?: ValueRecord[];
  buttonRecords?: ButtonRecord[];
  /** Return BUFFER_TOO_SMALL on the first call, reporting this need. */
  valueTooSmallOnce?: number;
  valueStatus?: number;
  capsStatus?: number;
  /** Pretend the second value call writes more records than capacity. */
  valueWrittenOverflow?: number;
}

function installFfi(options: FfiOptions = {}): { valueCalls: number[]; buttonCalls: number[] } {
  const caps = { ...DEFAULT_CAPS, ...options.caps };
  const valueCalls: number[] = [];
  const buttonCalls: number[] = [];
  let valueAttempt = 0;

  ffi.clear();
  ffi.set('CM_Get_Device_Interface_ListW', (...args: unknown[]) => {
    const buffer = args[2] as Buffer;
    const encoded = Buffer.from(`${DEVICE_PATH}\0\0`, 'utf16le');
    encoded.copy(buffer, 0);
    return 0;
  });
  ffi.set('HidD_GetAttributes', (_handle: unknown, attributes: Buffer) => {
    attributes.writeUInt16LE(0x046d, 4);
    attributes.writeUInt16LE(0xc52b, 6);
    attributes.writeUInt16LE(0x0110, 8);
    return 1;
  });
  ffi.set('HidD_GetPreparsedData', (_handle: unknown, pointer: Buffer) => {
    pointer.writeBigUInt64LE(0x1000n, 0);
    return 1;
  });
  ffi.set('HidD_FreePreparsedData', () => 1);
  ffi.set('HidP_GetCaps', (_preparsed: unknown, capsBuffer: Buffer) => {
    const status = options.capsStatus ?? 0x0011_0000;
    if (status !== 0x0011_0000) return status;
    // All of these are USHORT in hidpi.h.
    capsBuffer.writeUInt16LE(caps.usage, 0);
    capsBuffer.writeUInt16LE(caps.usagePage, 2);
    capsBuffer.writeUInt16LE(caps.inputReportByteLength, 4);
    capsBuffer.writeUInt16LE(caps.outputReportByteLength, 6);
    capsBuffer.writeUInt16LE(caps.featureReportByteLength, 8);
    capsBuffer.writeUInt16LE(0, 44); // NumberLinkCollectionNodes
    capsBuffer.writeUInt16LE(caps.inputButtonCount, 46);
    capsBuffer.writeUInt16LE(caps.inputValueCount, 48);
    return 0x0011_0000;
  });
  ffi.set('HidP_GetValueCaps', (...args: unknown[]) => {
    const buffer = args[1] as Buffer;
    const written = args[2] as Buffer;
    const capacity = written.readUInt16LE(0);
    valueCalls.push(capacity);
    valueAttempt += 1;
    const records = options.valueRecords ?? [];
    if (options.valueStatus !== undefined) return options.valueStatus;
    if (options.valueTooSmallOnce !== undefined && valueAttempt === 1) {
      written.writeUInt16LE(options.valueTooSmallOnce, 0);
      return 0xc011_0007;
    }
    const count = Math.min(records.length, capacity);
    for (let index = 0; index < count; index += 1) {
      const record = records[index];
      if (record) writeValueRecord(buffer, index * HIDP_VALUE_CAPS_SIZE, record);
    }
    written.writeUInt16LE(options.valueWrittenOverflow ?? count, 0);
    return 0x0011_0000;
  });
  ffi.set('HidP_GetButtonCaps', (...args: unknown[]) => {
    const buffer = args[1] as Buffer;
    const written = args[2] as Buffer;
    const capacity = written.readUInt16LE(0);
    buttonCalls.push(capacity);
    const records = options.buttonRecords ?? [];
    const count = Math.min(records.length, capacity);
    for (let index = 0; index < count; index += 1) {
      const record = records[index];
      if (record) writeButtonRecord(buffer, index * HIDP_BUTTON_CAPS_SIZE, record);
    }
    written.writeUInt16LE(count, 0);
    return 0x0011_0000;
  });

  return { valueCalls, buttonCalls };
}

beforeEach(() => {
  createFileW.mockReset();
  createFileW.mockReturnValue(0x1234n);
  deviceIoControl.mockReset();
  deviceIoControl.mockReturnValue({
    success: true,
    output: Buffer.from('05010a', 'hex'),
    bytesReturned: 3,
    errorCode: 0,
  });
});

describe('HIDP struct sizes', () => {
  it('uses the x64 struct sizes from hidpi.h', () => {
    expect(HIDP_CAPS_SIZE).toBe(64);
    expect(HIDP_VALUE_CAPS_SIZE).toBe(72);
    expect(HIDP_BUTTON_CAPS_SIZE).toBe(72);
  });
});

describe('enumerateHidReportDescriptors', () => {
  it('reads HIDP_CAPS as a run of USHORTs, not padded u32 fields', () => {
    installFfi();

    const [descriptor] = enumerateHidReportDescriptors();

    expect(descriptor).toBeDefined();
    expect(descriptor?.instanceId).toBe(DEVICE_PATH);
    // A u32 read at offset 4 would fold OutputReportByteLength into Usage.
    expect(descriptor?.usagePage).toBe(0x0001);
    expect(descriptor?.usage).toBe(0x0002);
    expect(descriptor?.inputReportByteLength).toBe(64);
    expect(descriptor?.outputReportByteLength).toBe(8);
    expect(descriptor?.featureReportByteLength).toBe(32);
    expect(descriptor?.vendorId).toBe(0x046d);
    expect(descriptor?.productId).toBe(0xc52b);
    expect(descriptor?.versionNumber).toBe(0x0110);
    expect(descriptor?.descriptorHex).toBe('05010a');
    expect(descriptor?.descriptorLength).toBe(3);
  });

  it('decodes every value cap at the 72-byte stride', () => {
    installFfi({
      caps: { inputValueCount: 2 },
      valueRecords: [
        {
          usagePage: 0x0001,
          reportId: 1,
          bitSize: 16,
          logicalMin: -32768,
          logicalMax: 32767,
          usageMin: 0x0030,
          usageMax: 0x0031,
        },
        {
          usagePage: 0x0002,
          reportId: 2,
          bitSize: 8,
          logicalMin: 0,
          logicalMax: 255,
          usageMin: 0x00c8,
          usageMax: 0x00c8,
        },
      ],
    });

    const [descriptor] = enumerateHidReportDescriptors();

    expect(descriptor?.inputValueCaps).toEqual([
      {
        usagePage: 0x0001,
        reportId: 1,
        bitSize: 16,
        logicalMin: -32768,
        logicalMax: 32767,
        usageMin: 0x0030,
        usageMax: 0x0031,
      },
      {
        usagePage: 0x0002,
        reportId: 2,
        bitSize: 8,
        logicalMin: 0,
        logicalMax: 255,
        usageMin: 0x00c8,
        usageMax: 0x00c8,
      },
    ]);
  });

  it('reads the single Usage member when IsRange is clear', () => {
    // Most HID descriptors emit one HIDP_*_CAPS per usage with IsRange = 0;
    // the bytes at +58 are then not a UsageMax, they are whatever the next
    // union member (or padding) happens to hold.
    installFfi({
      caps: { inputValueCount: 2, inputButtonCount: 2 },
      valueRecords: [
        {
          usagePage: 0x0001,
          reportId: 1,
          bitSize: 16,
          logicalMin: 0,
          logicalMax: 32767,
          usageMin: 0x0030,
          usageMax: 0xffff,
          isRange: false,
        },
        {
          usagePage: 0x0001,
          reportId: 1,
          bitSize: 16,
          logicalMin: 0,
          logicalMax: 32767,
          usageMin: 0x0031,
          usageMax: 0xffff,
          isRange: false,
        },
      ],
      buttonRecords: [
        { usagePage: 0x0009, reportId: 2, usageMin: 0x0001, usageMax: 0xffff, isRange: false },
        { usagePage: 0x0009, reportId: 2, usageMin: 0x0005, usageMax: 0xffff, isRange: false },
      ],
    });

    const [descriptor] = enumerateHidReportDescriptors();

    expect(descriptor?.inputValueCaps.map((cap) => [cap.usageMin, cap.usageMax])).toEqual([
      [0x0030, 0x0030],
      [0x0031, 0x0031],
    ]);
    expect(descriptor?.inputButtonCaps.map((cap) => [cap.usageMin, cap.usageMax])).toEqual([
      [0x0001, 0x0001],
      [0x0005, 0x0005],
    ]);
  });

  it('decodes button caps at the 72-byte stride', () => {
    installFfi({
      caps: { inputButtonCount: 2 },
      buttonRecords: [
        { usagePage: 0x0009, reportId: 1, usageMin: 0x0001, usageMax: 0x0005 },
        { usagePage: 0x0009, reportId: 3, usageMin: 0x0010, usageMax: 0x0013 },
      ],
    });

    const [descriptor] = enumerateHidReportDescriptors();

    expect(descriptor?.inputButtonCaps).toEqual([
      { usagePage: 0x0009, reportId: 1, usageMin: 0x0001, usageMax: 0x0005 },
      { usagePage: 0x0009, reportId: 3, usageMin: 0x0010, usageMax: 0x0013 },
    ]);
  });

  it('retries with the size the OS reports when the array is too small', () => {
    const { valueCalls } = installFfi({
      caps: { inputValueCount: 1 },
      valueTooSmallOnce: 3,
      valueRecords: [
        {
          usagePage: 1,
          reportId: 1,
          bitSize: 8,
          logicalMin: 0,
          logicalMax: 1,
          usageMin: 1,
          usageMax: 1,
        },
        {
          usagePage: 1,
          reportId: 1,
          bitSize: 8,
          logicalMin: 0,
          logicalMax: 1,
          usageMin: 2,
          usageMax: 2,
        },
        {
          usagePage: 1,
          reportId: 1,
          bitSize: 8,
          logicalMin: 0,
          logicalMax: 1,
          usageMin: 3,
          usageMax: 3,
        },
      ],
    });

    const [descriptor] = enumerateHidReportDescriptors();

    expect(valueCalls).toEqual([1, 3]);
    expect(descriptor?.inputValueCaps).toHaveLength(3);
    expect(descriptor?.inputValueCaps[2]?.usageMin).toBe(3);
  });

  it('never trusts a written count larger than the allocated capacity', () => {
    installFfi({
      caps: { inputValueCount: 1 },
      valueWrittenOverflow: 9,
      valueRecords: [
        {
          usagePage: 1,
          reportId: 1,
          bitSize: 8,
          logicalMin: 0,
          logicalMax: 1,
          usageMin: 1,
          usageMax: 1,
        },
        {
          usagePage: 1,
          reportId: 1,
          bitSize: 8,
          logicalMin: 0,
          logicalMax: 1,
          usageMin: 2,
          usageMax: 2,
        },
      ],
    });

    const [descriptor] = enumerateHidReportDescriptors();

    // Clamped to capacity (1), so no read past the allocated buffer.
    expect(descriptor?.inputValueCaps).toHaveLength(1);
    expect(descriptor?.inputValueCaps[0]?.usageMin).toBe(1);
  });

  it('degrades to empty cap lists on a hard error', () => {
    installFfi({
      caps: { inputValueCount: 1, inputButtonCount: 1 },
      valueStatus: 0x4000_0001,
      buttonRecords: [{ usagePage: 0x0009, reportId: 2, usageMin: 1, usageMax: 3 }],
    });

    const [descriptor] = enumerateHidReportDescriptors();

    // 0x4000_0001 is not BUFFER_TOO_SMALL, so the value list gives up...
    expect(descriptor?.inputValueCaps).toEqual([]);
    // ...but the button call is independent and still succeeds.
    expect(descriptor?.inputButtonCaps).toEqual([
      { usagePage: 0x0009, reportId: 2, usageMin: 1, usageMax: 3 },
    ]);
  });

  it('skips a device whose HIDP_CAPS call fails', () => {
    installFfi({ capsStatus: 0xc000_0001 });

    expect(enumerateHidReportDescriptors()).toEqual([]);
  });

  it('falls back to query-rights when the read/write handle is refused', () => {
    installFfi();
    createFileW.mockReturnValueOnce(null).mockReturnValueOnce(0x9999n);

    const [descriptor] = enumerateHidReportDescriptors();

    expect(createFileW).toHaveBeenCalledTimes(2);
    expect(descriptor?.instanceId).toBe(DEVICE_PATH);
  });

  it('keeps the caps when the report descriptor IOCTL fails', () => {
    installFfi();
    deviceIoControl.mockReturnValue({
      success: false,
      output: Buffer.alloc(8192),
      bytesReturned: 0,
      errorCode: 5,
    });

    const [descriptor] = enumerateHidReportDescriptors();

    expect(descriptor?.descriptorHex).toBe('');
    expect(descriptor?.descriptorLength).toBe(0);
    expect(descriptor?.usagePage).toBe(0x0001);
  });

  it('stops after the requested device limit', () => {
    installFfi();

    expect(enumerateHidReportDescriptors(1)).toHaveLength(1);

    installFfi();
    expect(enumerateHidReportDescriptors(0)).toEqual([]);
  });
});
