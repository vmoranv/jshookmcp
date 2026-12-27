import type { LibraryHandle } from 'koffi';
import { requireKoffi } from '@native/koffi-loader';
import type { DeviceNode } from '@modules/hardware/types';
import { parsePciHardwareId } from '@modules/hardware/parsers/pci';
import { getLastError, readWideString } from './win32';

const DIGCF_PRESENT = 0x00000002;
const DIGCF_ALLCLASSES = 0x00000004;
const SP_DEVINFO_DATA_SIZE = 32;

const SPDRP_DEVICEDESC = 0x00000000;
const SPDRP_HARDWAREID = 0x00000001;
const SPDRP_SERVICE = 0x00000004;
const SPDRP_CLASS = 0x00000007;
const SPDRP_CLASSGUID = 0x00000008;
const SPDRP_FRIENDLYNAME = 0x0000000c;
const SPDRP_LOCATION_INFORMATION = 0x0000000d;
const SPDRP_BUSNUMBER = 0x00000015;
const SPDRP_ADDRESS = 0x0000001c;
const SPDRP_ENUMERATOR_NAME = 0x00000016;

let setupapi: LibraryHandle | null = null;
let cfgmgr32: LibraryHandle | null = null;

function setup(): LibraryHandle {
  if (!setupapi) setupapi = requireKoffi().load('setupapi.dll');
  return setupapi;
}

function cfg(): LibraryHandle {
  if (!cfgmgr32) cfgmgr32 = requireKoffi().load('cfgmgr32.dll');
  return cfgmgr32;
}

interface Property {
  bytes: Buffer;
  type: number;
}

function getProperty(handle: bigint, device: Buffer, property: number): Property | null {
  const get = setup().func(
    'int SetupDiGetDeviceRegistryPropertyW(void *, void *, uint32, _Out_ uint32 *, void *, uint32, _Out_ uint32 *)',
  );
  const type = Buffer.alloc(4);
  const required = Buffer.alloc(4);
  let buffer = Buffer.alloc(2048);
  let ok = get(handle, device, property, type, buffer, buffer.length, required);
  if (!ok) {
    const size = required.readUInt32LE(0);
    if (size === 0 || size > 1024 * 1024) return null;
    buffer = Buffer.alloc(size);
    ok = get(handle, device, property, type, buffer, buffer.length, required);
    if (!ok) return null;
  }
  return { bytes: buffer.subarray(0, required.readUInt32LE(0)), type: type.readUInt32LE(0) };
}

function propertyString(prop: Property | null): string | undefined {
  if (!prop || prop.bytes.length === 0) return undefined;
  const value = readWideString(prop.bytes, prop.bytes.length);
  return value.length > 0 ? value : undefined;
}

function propertyDword(prop: Property | null): number | undefined {
  if (!prop || prop.bytes.length < 4) return undefined;
  return prop.bytes.readUInt32LE(0);
}

function propertyMultiString(prop: Property | null): string[] {
  if (!prop || prop.bytes.length === 0) return [];
  const values: string[] = [];
  let start = 0;
  while (start < prop.bytes.length) {
    let end = start;
    while (end + 1 < prop.bytes.length && prop.bytes.readUInt16LE(end) !== 0) end += 2;
    if (end === start) break;
    values.push(prop.bytes.toString('utf16le', start, end));
    start = end + 2;
  }
  return values;
}

function instanceIdOf(handle: bigint, device: Buffer): string {
  const get = setup().func(
    'int SetupDiGetDeviceInstanceIdW(void *, void *, str16, uint32, _Out_ uint32 *)',
  );
  const buffer = Buffer.alloc(1024);
  const required = Buffer.alloc(4);
  const ok = get(handle, device, buffer, buffer.length / 2, required);
  if (!ok) return '';
  const chars = required.readUInt32LE(0);
  return buffer.toString('utf16le', 0, Math.max(0, (chars - 1) * 2));
}

function deviceIdOf(devInst: number): string | undefined {
  const get = cfg().func('uint32 CM_Get_Device_IDW(uint32, void *, uint32, uint32)');
  const buffer = Buffer.alloc(2048);
  const result = get(devInst, buffer, buffer.length, 0);
  if (result !== 0) return undefined;
  return readWideString(buffer, buffer.length);
}

function parentOf(devInst: number): string | undefined {
  const getParent = cfg().func('uint32 CM_Get_Parent(_Out_ uint32 *, uint32, uint32)');
  const parent = Buffer.alloc(4);
  if (getParent(parent, devInst, 0) !== 0) return undefined;
  return deviceIdOf(parent.readUInt32LE(0));
}

function statusOf(devInst: number): { problemCode?: number; statusFlags?: number } {
  const getStatus = cfg().func(
    'uint32 CM_Get_DevNode_Status(_Out_ uint32 *, _Out_ uint32 *, uint32, uint32)',
  );
  const status = Buffer.alloc(4);
  const problem = Buffer.alloc(4);
  const result = getStatus(status, problem, devInst, 0);
  if (result !== 0) return {};
  return {
    statusFlags: status.readUInt32LE(0),
    problemCode: problem.readUInt32LE(0),
  };
}

/**
 * Enumerate present PnP devices through SetupAPI.
 *
 * `enumerator` filters by bus enumerator (`PCI`, `USB`, ...). Passing no
 * enumerator enumerates all present devices with DIGCF_ALLCLASSES.
 */
export function enumerateDevices(enumerator?: string, limit = 2000): DeviceNode[] {
  const get = setup().func('void *SetupDiGetClassDevsW(void *, str16, void *, uint32)');
  const enumerate = setup().func('int SetupDiEnumDeviceInfo(void *, uint32, void *)');
  const destroy = setup().func('int SetupDiDestroyDeviceInfoList(void *)');
  const handle = get(null, enumerator ?? null, null, DIGCF_PRESENT | DIGCF_ALLCLASSES);
  if (!handle || handle === 0n || handle === 0xffffffffffffffffn) {
    throw new Error(`SetupDiGetClassDevsW failed (GetLastError=${getLastError()})`);
  }
  const devices: DeviceNode[] = [];
  try {
    const device = Buffer.alloc(SP_DEVINFO_DATA_SIZE);
    device.writeUInt32LE(SP_DEVINFO_DATA_SIZE, 0);
    for (let index = 0; index < limit; index += 1) {
      if (!enumerate(handle, index, device)) break;
      const instanceId = instanceIdOf(handle, device);
      if (!instanceId) continue;
      const devInst = device.readUInt32LE(20);
      const description = propertyString(getProperty(handle, device, SPDRP_DEVICEDESC));
      const friendlyName = propertyString(getProperty(handle, device, SPDRP_FRIENDLYNAME));
      const className = propertyString(getProperty(handle, device, SPDRP_CLASS));
      const classGuid = propertyString(getProperty(handle, device, SPDRP_CLASSGUID));
      const service = propertyString(getProperty(handle, device, SPDRP_SERVICE));
      const enumeratorName = propertyString(getProperty(handle, device, SPDRP_ENUMERATOR_NAME));
      const location = propertyString(getProperty(handle, device, SPDRP_LOCATION_INFORMATION));
      const bus = propertyDword(getProperty(handle, device, SPDRP_BUSNUMBER));
      const address = propertyDword(getProperty(handle, device, SPDRP_ADDRESS));
      const parentInstanceId = parentOf(devInst);
      const { problemCode, statusFlags } = statusOf(devInst);
      devices.push({
        instanceId,
        description: description ?? instanceId,
        ...(friendlyName ? { friendlyName } : {}),
        ...(className ? { className } : {}),
        ...(classGuid ? { classGuid } : {}),
        ...(service ? { service } : {}),
        ...(enumeratorName ? { enumerator: enumeratorName } : {}),
        ...(location ? { location } : {}),
        ...(bus !== undefined ? { bus } : {}),
        ...(address !== undefined ? { device: address >> 16, function: address & 0xffff } : {}),
        hardwareIds: propertyMultiString(getProperty(handle, device, SPDRP_HARDWAREID)),
        ...(parentInstanceId ? { parentInstanceId } : {}),
        ...(problemCode !== undefined ? { problemCode } : {}),
        ...(statusFlags !== undefined ? { statusFlags } : {}),
        children: [],
      });
    }
  } finally {
    destroy(handle);
  }
  const byId = new Map(devices.map((device) => [device.instanceId, device]));
  for (const device of devices) {
    if (device.parentInstanceId)
      byId.get(device.parentInstanceId)?.children.push(device.instanceId);
  }
  return devices;
}

export function enumeratePciDevices(limit = 2000): DeviceNode[] {
  return enumerateDevices('PCI', limit).map((device) => ({
    ...device,
    ...parsePciHardwareId(device.hardwareIds[0] ?? ''),
  }));
}
