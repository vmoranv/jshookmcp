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
const HIDP_STATUS_SUCCESS = 0x0011_0000;
/** HIDP_ERROR_CODES(0xC, 7) — returned when the caller's array is too small. */
const HIDP_STATUS_BUFFER_TOO_SMALL = 0xc011_0007;

/**
 * Sizes from the Windows SDK headers (hidpi.h), x64 build. Both cap structs are
 * 72 bytes: USAGE is a USHORT (hidusage.h), so `UsagePage u16@0` is followed by
 * a single-byte `ReportID@2`, not a padded 4-byte field. Getting these wrong
 * reads past the array the OS filled — the bug this constant pair guards.
 */
export const HIDP_CAPS_SIZE = 64;
export const HIDP_VALUE_CAPS_SIZE = 72;
export const HIDP_BUTTON_CAPS_SIZE = 72;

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
        // HIDP_CAPS (hidpi.h, x64, 64 bytes):
        //   Usage u16@0, UsagePage u16@2,
        //   InputReportByteLength u16@4, OutputReportByteLength u16@6,
        //   FeatureReportByteLength u16@8,
        //   Reserved u16[17] @10..43,
        //   NumberLinkCollectionNodes u16@44,
        //   NumberInputButtonCaps u16@46, NumberInputValueCaps u16@48,
        //   NumberInputDataIndices u16@50,
        //   NumberOutputButtonCaps u16@52, NumberOutputValueCaps u16@54,
        //   NumberOutputDataIndices u16@56,
        //   NumberFeatureButtonCaps u16@58, NumberFeatureValueCaps u16@60,
        //   NumberFeatureDataIndices u16@62.
        // All of these are USHORT — the report lengths are byte counts, not u32.
        const caps = Buffer.alloc(HIDP_CAPS_SIZE);
        if (GetCaps(preparsed, caps) >>> 0 !== HIDP_STATUS_SUCCESS) continue;
        const inputButtonCount = caps.readUInt16LE(46);
        const inputValueCount = caps.readUInt16LE(48);
        const outputButtonCount = caps.readUInt16LE(52);
        const outputValueCount = caps.readUInt16LE(54);
        results.push({
          instanceId: devicePath,
          descriptorHex: readRawReportDescriptor(handle),
          descriptorLength: 0,
          usage: caps.readUInt16LE(0),
          usagePage: caps.readUInt16LE(2),
          inputReportByteLength: caps.readUInt16LE(4),
          outputReportByteLength: caps.readUInt16LE(6),
          featureReportByteLength: caps.readUInt16LE(8),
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

type CapsCall = (type: number, caps: Buffer, written: Buffer, preparsed: bigint) => number;

interface CapRecordArray {
  buffer: Buffer;
  count: number;
}

/**
 * Shared driver for HidP_GetValueCaps / HidP_GetButtonCaps.
 *
 * Both take a USHORT in/out length: capacity on the way in, record count on the
 * way out, with HIDP_STATUS_BUFFER_TOO_SMALL when the array was too small. The
 * header count (HIDP_CAPS.NumberInput*Caps) is normally exact, but a stale
 * count must never turn into an out-of-bounds read, so a too-small array
 * retries with the size the OS reports and, failing that, doubles capacity.
 */
function readCapRecords(
  getCaps: CapsCall,
  preparsed: bigint,
  reportType: number,
  countHint: number,
  structSize: number,
): CapRecordArray | null {
  let capacity = Math.min(Math.max(countHint, 1), 0xffff);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const buffer = Buffer.alloc(capacity * structSize);
    const written = Buffer.alloc(2);
    written.writeUInt16LE(capacity, 0); // in/out: capacity on input
    const status = getCaps(reportType, buffer, written, preparsed) >>> 0;
    if (status === HIDP_STATUS_SUCCESS) {
      return { buffer, count: Math.min(written.readUInt16LE(0), capacity) };
    }
    if (status !== HIDP_STATUS_BUFFER_TOO_SMALL) return null;
    const required = written.readUInt16LE(0);
    const next = required > capacity ? required : capacity * 2;
    if (next > 0xffff) return null;
    capacity = next;
  }
  return null;
}

/**
 * Read the trailing usage union shared by both caps structs.
 *
 * `IsRange` (BOOLEAN @+12, part of the IsRange/IsStringRange/
 * IsDesignatorRange/IsAbsolute flag block) selects the union member:
 * when it is set the record describes {UsageMin,UsageMax}; when it is clear
 * the same bytes hold a single {Usage}. Reading +58 unconditionally turns
 * every single-usage record into garbage (a phantom UsageMax), so the flag
 * must be honoured.
 */
function readUsageRange(
  buffer: Buffer<ArrayBufferLike>,
  base: number,
): { usageMin: number; usageMax: number } {
  if ((buffer[base + 12] ?? 0) !== 0) {
    return {
      usageMin: buffer.readUInt16LE(base + 56),
      usageMax: buffer.readUInt16LE(base + 58),
    };
  }
  const usage = buffer.readUInt16LE(base + 56);
  return { usageMin: usage, usageMax: usage };
}

/**
 * HIDP_BUTTON_CAPS — 72 bytes (hidpi.h/x64). The usage range lives in the
 * trailing union at +56/+58, not directly after ReportID: U16@0 UsagePage,
 * U8@2 ReportID, U8@3 IsAlias, U16@4 BitField, U16@6 LinkCollection,
 * U16@8 LinkUsage, U16@10 LinkUsagePage, U8@12..15 range/absolute flags,
 * U16@16 ReportCount, U16@18 Reserved2, U32@20..55 Reserved[9],
 * union @56 { UsageMin/UsageMax | Usage }.
 */
function readButtonCaps(
  getButtonCaps: CapsCall,
  preparsed: bigint,
  reportType: number,
  count: number,
): HidButtonCap[] {
  if (count <= 0) return [];
  const records = readCapRecords(
    getButtonCaps,
    preparsed,
    reportType,
    count,
    HIDP_BUTTON_CAPS_SIZE,
  );
  if (!records) return [];
  const buttons: HidButtonCap[] = [];
  for (let index = 0; index < records.count; index += 1) {
    const base = index * HIDP_BUTTON_CAPS_SIZE;
    const usages = readUsageRange(records.buffer, base);
    buttons.push({
      usagePage: records.buffer.readUInt16LE(base),
      usageMin: usages.usageMin,
      usageMax: usages.usageMax,
      reportId: records.buffer[base + 2] ?? 0,
    });
  }
  return buttons;
}

/**
 * HIDP_VALUE_CAPS — 72 bytes (hidpi.h/x64). Same prefix as HIDP_BUTTON_CAPS
 * through the IsAbsolute flag at +15, then:
 *   U16@18 BitSize, U16@20 ReportCount, U16@22..31 Reserved2[5],
 *   U32@32 UnitsExp, U32@36 Units,
 *   I32@40 LogicalMin, I32@44 LogicalMax,
 *   I32@48 PhysicalMin, I32@52 PhysicalMax,
 *   union @56 { UsageMin u16@56 / UsageMax u16@58 | Usage u16@56 },
 *   StringMin/Max u16@60/62, DesignatorMin/Max u16@64/66,
 *   DataIndexMin/Max u16@68/70.
 */
function readValueCaps(
  getValueCaps: CapsCall,
  preparsed: bigint,
  reportType: number,
  count: number,
): HidValueCap[] {
  if (count <= 0) return [];
  const records = readCapRecords(getValueCaps, preparsed, reportType, count, HIDP_VALUE_CAPS_SIZE);
  if (!records) return [];
  const values: HidValueCap[] = [];
  for (let index = 0; index < records.count; index += 1) {
    const base = index * HIDP_VALUE_CAPS_SIZE;
    const usages = readUsageRange(records.buffer, base);
    values.push({
      usagePage: records.buffer.readUInt16LE(base),
      usageMin: usages.usageMin,
      usageMax: usages.usageMax,
      logicalMin: records.buffer.readInt32LE(base + 40),
      logicalMax: records.buffer.readInt32LE(base + 44),
      bitSize: records.buffer.readUInt16LE(base + 18),
      reportId: records.buffer[base + 2] ?? 0,
    });
  }
  return values;
}
