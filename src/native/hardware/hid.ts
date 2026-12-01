import type { LibraryHandle } from 'koffi';
import { requireKoffi } from '@native/koffi-loader';
import {
  closeHandle,
  createFileW,
  deviceIoControl,
  GENERIC_READ,
  GENERIC_WRITE,
  OPEN_EXISTING,
  FILE_SHARE_READ_WRITE,
} from './win32';

const GUID_DEVINTERFACE_HID = '4d1e55b2-f16f-11cf-88cb-001111000030';
const HIDP_STATUS_SUCCESS = 0x00110000;

let hid: LibraryHandle | null = null;
let cfgmgr32: LibraryHandle | null = null;

function hidDll(): LibraryHandle {
  if (!hid) hid = requireKoffi().load('hid.dll');
  return hid;
}

function cfg(): LibraryHandle {
  if (!cfgmgr32) cfgmgr32 = requireKoffi().load('cfgmgr32.dll');
  return cfgmgr32;
}

function guidBuffer(guid: string): Buffer {
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/iu.exec(
    guid,
  );
  if (!match) throw new Error(`Invalid GUID: ${guid}`);
  const buffer = Buffer.alloc(16);
  buffer.writeUInt32LE(Number.parseInt(match[1] ?? '0', 16), 0);
  buffer.writeUInt16LE(Number.parseInt(match[2] ?? '0', 16), 4);
  buffer.writeUInt16LE(Number.parseInt(match[3] ?? '0', 16), 6);
  Buffer.from(`${match[4] ?? ''}${match[5] ?? ''}`, 'hex').copy(buffer, 8);
  return buffer;
}

/** Resolve present device paths registered under one interface GUID. */
function interfaceList(guid: string, limit: number): string[] {
  const getList = cfg().func(
    'uint32 CM_Get_Device_Interface_ListW(void *, str16, void *, uint32, uint32)',
  );
  const buffer = Buffer.alloc(8192 * 2);
  const result = getList(guidBuffer(guid), null, buffer, buffer.length / 2, 0);
  if (result !== 0) return [];
  const paths: string[] = [];
  let start = 0;
  while (start < buffer.length && paths.length < limit) {
    let end = start;
    while (end + 1 < buffer.length && !(buffer[end] === 0 && buffer[end + 1] === 0)) end += 2;
    if (end === start) break;
    const value = buffer.toString('utf16le', start, end);
    if (!value) break;
    paths.push(value);
    start = end + 2;
  }
  return paths;
}

export interface HidReportDescriptor {
  /** Device interface path (the closest stable id the HID stack exposes). */
  instanceId: string;
  /** USB attributes from HIDD_ATTRIBUTES (0 when the driver refuses). */
  vendorId: number;
  productId: number;
  versionNumber: number;
  /**
   * Raw HID report descriptor as hex. Empty when the minidriver refuses
   * IOCTL_HID_GET_REPORT_DESCRIPTOR (exclusively-held devices); the parsed
   * caps below remain fully populated in that case.
   */
  descriptorHex: string;
  descriptorLength: number;
  /** Usage Page / Usage from HIDP_CAPS. */
  usagePage: number;
  usage: number;
  inputReportByteLength: number;
  outputReportByteLength: number;
  featureReportByteLength: number;
  /** Parsed input-value capabilities (axes etc.). */
  inputValueCaps: HidValueCap[];
  /** Parsed input-button capabilities. */
  inputButtonCaps: HidButtonCap[];
}

export interface HidValueCap {
  usagePage: number;
  usageMin: number;
  usageMax: number;
  logicalMin: number;
  logicalMax: number;
  bitSize: number;
  reportId: number;
}

export interface HidButtonCap {
  usagePage: number;
  usageMin: number;
  usageMax: number;
  reportId: number;
}

/**
 * Enumerate HID device interfaces and read each one's report structure via
 * hid.dll (HidD_GetPreparsedData → HidP_GetCaps → HidP_Get*Caps).
 *
 * HID stacks hold devices exclusively: GENERIC_READ is refused with
 * ERROR_ACCESS_DENIED (5), so the handle falls back to query-rights (0),
 * which is sufficient for the preparsed data and descriptor IOCTLs.
 */
export function enumerateHidReportDescriptors(maxDevices = 200): HidReportDescriptor[] {
  const GetAttributes = hidDll().func('int HidD_GetAttributes(void *, _Out_ void *)');
  const GetPreparsedData = hidDll().func('int HidD_GetPreparsedData(void *, _Out_ void **)');
  const FreePreparsedData = hidDll().func('int HidD_FreePreparsedData(void *)');
  const GetCaps = hidDll().func('uint32 HidP_GetCaps(void *, _Out_ void *)');
  const GetButtonCaps = hidDll().func(
    'uint32 HidP_GetButtonCaps(int, void *, _Out_ uint16 *, void *)',
  );
  const GetValueCaps = hidDll().func(
    'uint32 HidP_GetValueCaps(int, void *, _Out_ uint16 *, void *)',
  );

  const results: HidReportDescriptor[] = [];
  for (const devicePath of interfaceList(GUID_DEVINTERFACE_HID, maxDevices)) {
    if (results.length >= maxDevices) break;
    const rw = createFileW(
      devicePath,
      GENERIC_READ | GENERIC_WRITE,
      FILE_SHARE_READ_WRITE,
      OPEN_EXISTING,
      0,
    );
    const handle =
      rw !== null && rw !== 0xffffffffffffffffn
        ? rw
        : createFileW(devicePath, 0, FILE_SHARE_READ_WRITE, OPEN_EXISTING, 0);
    if (handle === null || handle === 0xffffffffffffffffn) continue;
    // HIDD_ATTRIBUTES: Size u32@0 (caller sets), VendorID u16@4, ProductID
    // u16@6, VersionNumber u16@8.
    const attributes = Buffer.alloc(16);
    attributes.writeUInt32LE(16, 0);
    const hasAttributes = GetAttributes(handle, attributes) !== 0;
    try {
      const preparsedPtr = Buffer.alloc(8);
      if (!GetPreparsedData(handle, preparsedPtr)) continue;
      const preparsed = preparsedPtr.readBigUInt64LE(0);
      try {
        // Empirical x64 HIDP_CAPS layout (verified against a live mouse):
        //   UsagePage u16@0, Usage u16@2, InputReportByteLength u32@4,
        //   OutputReportByteLength u32@8, FeatureReportByteLength u32@12,
        //   Reserved u32[7] @16..43,
        //   NumberLinkCollectionNodes u16@44, NumberInputButtonCaps u16@46,
        //   NumberInputValueCaps u16@48, NumberOutputButtonCaps u16@50,
        //   NumberOutputValueCaps u16@52, NumberFeatureButtonCaps u16@54,
        //   NumberFeatureValueCaps u16@56.
        const caps = Buffer.alloc(128);
        if (GetCaps(preparsed, caps) >>> 0 !== HIDP_STATUS_SUCCESS) continue;
        const inputButtonCount = caps.readUInt16LE(46);
        const inputValueCount = caps.readUInt16LE(48);
        const outputButtonCount = caps.readUInt16LE(50);
        const outputValueCount = caps.readUInt16LE(52);
        results.push({
          instanceId: devicePath,
          descriptorHex: readRawReportDescriptor(handle),
          descriptorLength: 0,
          usagePage: caps.readUInt16LE(0),
          usage: caps.readUInt16LE(2),
          inputReportByteLength: caps.readUInt32LE(4),
          outputReportByteLength: caps.readUInt32LE(8),
          featureReportByteLength: caps.readUInt32LE(12),
          vendorId: hasAttributes ? attributes.readUInt16LE(4) : 0,
          productId: hasAttributes ? attributes.readUInt16LE(6) : 0,
          versionNumber: hasAttributes ? attributes.readUInt16LE(8) : 0,
          inputValueCaps: readValueCaps(GetValueCaps, preparsed, 0, inputValueCount),
          inputButtonCaps: readButtonCaps(GetButtonCaps, preparsed, 0, inputButtonCount),
        });
        // Output/feature caps are intentionally not parsed: input caps are
        // what inspection needs, and the union layouts differ per report type.
        void outputButtonCount;
        void outputValueCount;
      } finally {
        FreePreparsedData(preparsed);
      }
    } finally {
      closeHandle(handle);
    }
  }
  for (const entry of results) {
    entry.descriptorLength = entry.descriptorHex.length / 2;
  }
  return results;
}

/**
 * IOCTL_HID_GET_REPORT_DESCRIPTOR =
 *   CTL_CODE(FILE_DEVICE_KEYBOARD=0x0b, 0x001, METHOD_OUT_DIRECT=2, FILE_ANY_ACCESS=0).
 */
function readRawReportDescriptor(handle: bigint): string {
  const IOCTL_HID_GET_REPORT_DESCRIPTOR = 0x000b_0007;
  const output = Buffer.alloc(8192);
  const result = deviceIoControl(handle, IOCTL_HID_GET_REPORT_DESCRIPTOR, null, output.length);
  if (!result.success || result.bytesReturned < 2) return '';
  return result.output.subarray(0, result.bytesReturned).toString('hex');
}

/** HIDP_BUTTON_CAPS — 24 bytes. */
function readButtonCaps(
  getButtonCaps: (type: number, caps: Buffer, written: Buffer, preparsed: bigint) => number,
  preparsed: bigint,
  reportType: number,
  count: number,
): HidButtonCap[] {
  if (count <= 0) return [];
  // Same slack rationale as readValueCaps.
  const buffer = Buffer.alloc(count * 24 + 64);
  const written = Buffer.alloc(2);
  written.writeUInt16LE(count, 0); // in/out: capacity on input
  const status = getButtonCaps(reportType, buffer, written, preparsed) >>> 0;
  if (status !== HIDP_STATUS_SUCCESS) return [];
  const buttons: HidButtonCap[] = [];
  for (let index = 0; index < written.readUInt16LE(0); index += 1) {
    const base = index * 24;
    buttons.push({
      usagePage: buffer.readUInt16LE(base),
      usageMin: buffer.readUInt16LE(base + 8),
      usageMax: buffer.readUInt16LE(base + 10),
      reportId: buffer[base + 2] ?? 0,
    });
  }
  return buttons;
}

/**
 * HIDP_VALUE_CAPS — 56-byte stride, layout empirically calibrated against a
 * live mouse (page 1 / usage 0x30 X-axis verified for the usage fields at
 * +8/+10 and BitSize at +38). The DDK's own alignment makes some reserved
 * bytes shift between HID stacks; treat numeric fields as best-effort and
 * rely on `descriptorHex` when the raw descriptor IOCTL is permitted.
 */
function readValueCaps(
  getValueCaps: (type: number, caps: Buffer, written: Buffer, preparsed: bigint) => number,
  preparsed: bigint,
  reportType: number,
  count: number,
): HidValueCap[] {
  if (count <= 0) return [];
  // +64 bytes slack: the OS caps-array writer needs headroom past the exact
  // count*size on some preparsed structures (observed access violation
  // without it on a 17-cap digitizer).
  const buffer = Buffer.alloc(count * 56 + 64);
  const written = Buffer.alloc(2);
  written.writeUInt16LE(count, 0); // in/out: capacity on input
  const status = getValueCaps(reportType, buffer, written, preparsed) >>> 0;
  if (status !== HIDP_STATUS_SUCCESS) return [];
  const values: HidValueCap[] = [];
  for (let index = 0; index < written.readUInt16LE(0); index += 1) {
    const base = index * 56;
    values.push({
      usagePage: buffer.readUInt16LE(base),
      usageMin: buffer.readUInt16LE(base + 8),
      usageMax: buffer.readUInt16LE(base + 10),
      logicalMin: buffer.readInt32LE(base + 16),
      logicalMax: buffer.readInt32LE(base + 20),
      bitSize: buffer.readUInt16LE(base + 38),
      reportId: buffer[base + 2] ?? 0,
    });
  }
  return values;
}
