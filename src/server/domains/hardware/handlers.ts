import { PrerequisiteError } from '@errors/PrerequisiteError';
import { ToolError } from '@errors/ToolError';
import type { DiskSmart, GpuAdapter, PageTableWalk, PciConfig } from '@modules/hardware/types';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import {
  argBool,
  argEnum,
  argNumber,
  argString,
  argStringRequired,
} from '@server/domains/shared/parse-args';
import { readAcpiTables, readSmbios } from '@native/hardware/firmware';
import { enumerateLoadedDrivers } from '@native/hardware/drivers';
import { controlEtwTrace } from '@native/hardware/etw';
import { enumerateGpuAdapters } from '@native/hardware/gpu';
import { sendDeviceIoctl } from '@native/hardware/ioctl';
import {
  byovdLoad,
  byovdStatus,
  byovdUnload,
  readPciBars,
  readPciConfig,
  readPhysicalMemory,
  walkVirtualAddress,
} from '@native/hardware/kernel';
import { enumerateDevices, enumeratePciDevices } from '@native/hardware/setupapi';
import { enumerateHidReportDescriptors } from '@native/hardware/hid';
import { readMsr, COMMON_MSR_INDICES } from '@native/hardware/kernel';
import { readDiskSmart } from '@native/hardware/storage';
import { isWindows } from '@native/hardware/win32';

const ACTIONS = new Set(['sessions', 'start', 'stop'] as const);
const BYOVD_ACTIONS = new Set(['list', 'status', 'load', 'unload'] as const);
const MAX_LIST = 2000;

function assertWindows(): void {
  if (!isWindows()) throw new PrerequisiteError('This hardware tool requires Windows');
}

function parseBigInt(value: string, label: string): bigint {
  try {
    const parsed = BigInt(value.trim());
    if (parsed < 0n) throw new Error('negative');
    return parsed;
  } catch {
    throw new ToolError(
      'VALIDATION',
      `${label} must be a non-negative integer or 0x-prefixed hex string`,
    );
  }
}

function parseOptionalBigInt(value: string | undefined, label: string): bigint | undefined {
  return value === undefined ? undefined : parseBigInt(value, label);
}

function parseSmallInt(value: number | undefined, label: string, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 0) {
    throw new ToolError('VALIDATION', `${label} must be a non-negative integer`);
  }
  return resolved;
}

function requiredSmallInt(args: Record<string, unknown>, label: string): number {
  const value = argNumber(args, label);
  if (value === undefined)
    throw new ToolError('VALIDATION', `Missing required number argument: "${label}"`);
  return parseSmallInt(value, label, 0);
}

function parseIoctl(value: string): number {
  const trimmed = value.trim();
  const parsed = /^0x[0-9a-f]+$/iu.test(trimmed)
    ? Number.parseInt(trimmed.slice(2), 16)
    : /^[0-9]+$/u.test(trimmed)
      ? Number.parseInt(trimmed, 10)
      : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffffffff) {
    throw new ToolError('VALIDATION', 'ioctl must be a 32-bit hex or decimal control code');
  }
  return parsed;
}

function parseHexBytes(value: string | undefined): Buffer | undefined {
  if (value === undefined) return undefined;
  const normalized = value.replace(/0x/giu, '').replace(/[\s:_-]/gu, '');
  if (!/^[0-9a-f]*$/iu.test(normalized)) {
    throw new ToolError('VALIDATION', 'inputHex contains non-hex characters');
  }
  if (normalized.length === 0) return Buffer.alloc(0);
  if (normalized.length % 2 !== 0) {
    throw new ToolError('VALIDATION', 'inputHex must contain an even number of hex digits');
  }
  if (normalized.length > 2 * 1024 * 1024) {
    throw new ToolError('VALIDATION', 'inputHex exceeds the 1 MiB input limit');
  }
  return Buffer.from(normalized, 'hex');
}

function limit(value: number | undefined, fallback: number, max = MAX_LIST): number {
  const resolved = Math.floor(value ?? fallback);
  if (!Number.isFinite(resolved) || resolved < 1) return fallback;
  return Math.min(resolved, max);
}

function requireAllowDestructive(args: Record<string, unknown>, action: string): void {
  if (!argBool(args, 'allowDestructive', false)) {
    throw new ToolError(
      'PERMISSION',
      `${action} changes device/kernel state. Re-run with allowDestructive=true to confirm.`,
    );
  }
}

function filterDrivers(filter: string | undefined, max: number) {
  const drivers = enumerateLoadedDrivers();
  const needle = filter?.toLowerCase();
  const selected = needle
    ? drivers.filter(
        (driver) =>
          driver.baseName.toLowerCase().includes(needle) ||
          driver.fileName.toLowerCase().includes(needle),
      )
    : drivers;
  return {
    total: drivers.length,
    returned: Math.min(selected.length, max),
    drivers: selected.slice(0, max),
  };
}

function usbDevices(limitValue: number) {
  return enumerateDevices('USB', limitValue).map((device) => {
    const hardwareId = device.hardwareIds[0] ?? '';
    const vendor = /VID_([0-9A-F]{4})/iu.exec(hardwareId)?.[1];
    const product = /PID_([0-9A-F]{4})/iu.exec(hardwareId)?.[1];
    return {
      ...device,
      ...(vendor ? { vendorId: vendor.toUpperCase() } : {}),
      ...(product ? { productId: product.toUpperCase() } : {}),
    };
  });
}

export class HardwareToolHandlers {
  handleSmbios = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const table = readSmbios();
      const type = argNumber(args, 'type');
      const includeStrings = argBool(args, 'includeStrings', true);
      const structures = table.structures
        .filter((structure) => type === undefined || structure.type === type)
        .slice(0, 512)
        .map((structure) => (includeStrings ? structure : { ...structure, strings: [] }));
      return {
        version: table.version,
        dmiRevision: table.dmiRevision,
        length: table.length,
        structures,
        limitations: table.limitations,
        platform: process.platform,
      };
    });

  // fallow-ignore-next-line unused-class-member -- registered via the domain manifest
  handleAcpiTables = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const signature = argString(args, 'signature')?.toUpperCase();
      const includeRaw = argBool(args, 'includeRaw', false);
      const { tables, limitations } = readAcpiTables(includeRaw);
      const selected = signature ? tables.filter((table) => table.signature === signature) : tables;
      return { count: selected.length, tables: selected, limitations, platform: process.platform };
    });

  handlePciEnum = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const vendorId = argString(args, 'vendorId')?.toUpperCase();
      const deviceId = argString(args, 'deviceId')?.toUpperCase();
      const className = argString(args, 'className')?.toLowerCase();
      const max = limit(argNumber(args, 'limit'), 500);
      const devices = enumeratePciDevices(2000)
        .filter((device) => {
          const parsed = device as typeof device & { vendorId?: string; deviceId?: string };
          return (
            (!vendorId || parsed.vendorId === vendorId) &&
            (!deviceId || parsed.deviceId === deviceId) &&
            (!className || (device.className ?? '').toLowerCase().includes(className))
          );
        })
        .slice(0, max);
      return { count: devices.length, devices, platform: process.platform };
    });

  // fallow-ignore-next-line unused-class-member -- registered via the domain manifest
  handlePciConfigRead = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const bus = requiredSmallInt(args, 'bus');
      const device = requiredSmallInt(args, 'device');
      const func = requiredSmallInt(args, 'function');
      if (bus > 255 || device > 31 || func > 7) {
        throw new ToolError(
          'VALIDATION',
          'PCI address out of range (bus 0-255, device 0-31, function 0-7)',
        );
      }
      const offset = parseSmallInt(argNumber(args, 'offset'), 'offset', 0);
      const length = parseSmallInt(argNumber(args, 'length'), 'length', 256);
      if (offset > 0xfff || length < 1 || offset + length > 0x1000) {
        throw new ToolError(
          'VALIDATION',
          'offset/length must fit within the 4 KiB PCI config space',
        );
      }
      const config: PciConfig = await readPciConfig(bus, device, func, offset, length);
      return { ...config, platform: process.platform };
    });

  // fallow-ignore-next-line unused-class-member -- registered via the domain manifest
  handlePciBars = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const bus = requiredSmallInt(args, 'bus');
      const device = requiredSmallInt(args, 'device');
      const func = requiredSmallInt(args, 'function');
      if (bus > 255 || device > 31 || func > 7) {
        throw new ToolError(
          'VALIDATION',
          'PCI address out of range (bus 0-255, device 0-31, function 0-7)',
        );
      }
      const config = await readPciBars(bus, device, func);
      return { bus, device, function: func, bars: config.bars, platform: process.platform };
    });

  // fallow-ignore-next-line unused-class-member -- registered via the domain manifest
  handleDriverList = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      return {
        ...filterDrivers(argString(args, 'filter'), limit(argNumber(args, 'limit'), 500, 4096)),
        platform: process.platform,
      };
    });

  // fallow-ignore-next-line unused-class-member -- registered via the domain manifest
  handleDeviceTree = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const className = argString(args, 'className')?.toLowerCase();
      const service = argString(args, 'service')?.toLowerCase();
      const max = limit(argNumber(args, 'limit'), 500);
      const devices = enumerateDevices(undefined, 2000)
        .filter(
          (device) =>
            (!className || (device.className ?? '').toLowerCase().includes(className)) &&
            (!service || (device.service ?? '').toLowerCase().includes(service)),
        )
        .slice(0, max);
      return { count: devices.length, devices, platform: process.platform };
    });

  // fallow-ignore-next-line unused-class-member -- registered via the domain manifest
  handleUsbTree = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const devices = usbDevices(1000).slice(0, limit(argNumber(args, 'limit'), 200, 1000));
      return { count: devices.length, devices, platform: process.platform };
    });

  handleGpuAdapters = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const adapters: GpuAdapter[] = enumerateGpuAdapters(argBool(args, 'includeSoftware', false));
      return { count: adapters.length, adapters, platform: process.platform };
    });

  // fallow-ignore-next-line unused-class-member -- registered via the domain manifest
  handleDiskSmart = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const disks: DiskSmart[] = await readDiskSmart(limit(argNumber(args, 'maxDrives'), 16, 32));
      return { count: disks.length, disks, platform: process.platform };
    });

  handleDeviceIoctl = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      requireAllowDestructive(args, 'DeviceIoControl');
      const devicePath = argStringRequired(args, 'devicePath');
      if (!devicePath.startsWith('\\\\.\\') && !devicePath.startsWith('\\\\?\\')) {
        throw new ToolError(
          'VALIDATION',
          'devicePath must start with "\\\\\\\\.\\\\" or "\\\\\\\\?\\\\"',
        );
      }
      const result = sendDeviceIoctl({
        devicePath,
        ioctl: parseIoctl(argStringRequired(args, 'ioctl')),
        input: parseHexBytes(argString(args, 'inputHex')),
        outputSize: parseSmallInt(argNumber(args, 'outputSize'), 'outputSize', 4096),
        readOnly: argBool(args, 'readOnly', false),
      });
      return { ...result, platform: process.platform };
    });

  handleEtwTrace = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const action = argEnum(args, 'action', ACTIONS);
      if (action === undefined) throw new ToolError('VALIDATION', 'action is required');
      if (action !== 'sessions') requireAllowDestructive(args, `ETW ${action}`);
      return {
        ...(await controlEtwTrace({
          action,
          sessionName: argString(args, 'sessionName'),
          provider: argString(args, 'provider'),
          outputPath: argString(args, 'outputPath'),
        })),
        platform: process.platform,
      };
    });

  // fallow-ignore-next-line unused-class-member -- registered via the domain manifest
  handleByovd = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const action = argEnum(args, 'action', BYOVD_ACTIONS);
      if (action === undefined) throw new ToolError('VALIDATION', 'action is required');
      switch (action) {
        case 'list':
          return byovdStatus();
        case 'status':
          return byovdStatus();
        case 'load': {
          requireAllowDestructive(args, 'BYOVD driver load');
          const result = await byovdLoad(argStringRequired(args, 'driverName'));
          return {
            action,
            ...(typeof result === 'object' && result !== null ? result : { result }),
          };
        }
        case 'unload': {
          requireAllowDestructive(args, 'BYOVD driver unload');
          return { action, ...((await byovdUnload()) as Record<string, unknown>) };
        }
      }
    });

  handleKernelPhysRead = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const address = parseBigInt(argStringRequired(args, 'address'), 'address');
      const size = parseSmallInt(argNumber(args, 'size'), 'size', 0);
      if (size < 1 || size > 1024 * 1024) {
        throw new ToolError('VALIDATION', 'size must be between 1 and 1048576');
      }
      const data = await readPhysicalMemory(address, size);
      const format = argEnum(args, 'format', new Set(['hex', 'base64'] as const), 'hex');
      return {
        address: `0x${address.toString(16)}`,
        size,
        bytesRead: data.length,
        format,
        data: format === 'base64' ? data.toString('base64') : data.toString('hex'),
        platform: process.platform,
      };
    });

  // fallow-ignore-next-line unused-class-member -- registered via the domain manifest
  handleKernelVaToPa = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const virtualAddress = parseBigInt(
        argStringRequired(args, 'virtualAddress'),
        'virtualAddress',
      );
      const dirBase = parseOptionalBigInt(argString(args, 'dirBase'), 'dirBase');
      const walk: PageTableWalk = await walkVirtualAddress(virtualAddress, dirBase);
      return { ...walk, platform: process.platform };
    });

  // fallow-ignore-next-line unused-class-member -- registered via the domain manifest
  handleKernelPageTableWalk = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const virtualAddress = parseBigInt(
        argStringRequired(args, 'virtualAddress'),
        'virtualAddress',
      );
      const dirBase = parseOptionalBigInt(argString(args, 'dirBase'), 'dirBase');
      const walk: PageTableWalk = await walkVirtualAddress(virtualAddress, dirBase);
      return { ...walk, platform: process.platform };
    });

  handleUsbDescriptors = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const instanceId = argStringRequired(args, 'instanceId');
      if (!instanceId.toUpperCase().startsWith('USB\\')) {
        throw new ToolError('VALIDATION', 'instanceId must be a USB\\VID_... device instance id');
      }
      // USB device interfaces register under per-class GUIDs, not the generic
      // USB device GUID — raw descriptor IOCTLs are reachable only through the
      // HID stack. The tool therefore reports: HID attributes + caps for every
      // HID child of the requested USB device, or an explicit limitation for
      // non-HID devices (mass storage, vendor-specific) on hosts where the
      // hub interface GUID is not registered.
      const devices = enumerateDevices(undefined, 2000);
      const devicesByInstanceId = new Map<string, (typeof devices)[number]>();
      for (const entry of devices) {
        if (!devicesByInstanceId.has(entry.instanceId)) {
          devicesByInstanceId.set(entry.instanceId, entry);
        }
      }
      const device = devicesByInstanceId.get(instanceId);
      if (!device) {
        throw new ToolError('NOT_FOUND', `USB device instance id not found: ${instanceId}`);
      }
      const hidChildren = [instanceId, ...device.children]
        .map((childId) => devicesByInstanceId.get(childId))
        .filter((child): child is NonNullable<typeof child> => child !== undefined)
        .filter((child) => (child.className ?? '').toLowerCase().includes('hid'));
      if (hidChildren.length === 0) {
        return {
          instanceId,
          description: device.description,
          hardwareIds: device.hardwareIds,
          hidChildren: [],
          limitation:
            'No HID children under this USB device. Raw USB descriptors need the hub IOCTL route ' +
            '(GUID_DEVINTERFACE_USB_HUB), which is not registered on this host. Use hardware_hid_report ' +
            'for HID-class USB devices.',
          platform: process.platform,
        };
      }
      const children = hidChildren.map((child) => {
        const hardwareId = child.hardwareIds[0] ?? '';
        const vendor = /VID_([0-9A-F]{4})/iu.exec(hardwareId)?.[1];
        const product = /PID_([0-9A-F]{4})/iu.exec(hardwareId)?.[1];
        return {
          instanceId: child.instanceId,
          description: child.description,
          service: child.service,
          ...(vendor ? { vendorId: vendor.toUpperCase() } : {}),
          ...(product ? { productId: product.toUpperCase() } : {}),
          className: child.className,
          problemCode: child.problemCode,
        };
      });
      return {
        instanceId,
        description: device.description,
        hidChildren: children,
        platform: process.platform,
      };
    });

  handleHidReport = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const maxDevices = limit(argNumber(args, 'limit'), 50, 200);
      const decode = argBool(args, 'decode', false);
      const { decodeHidDescriptorItems, HID_USAGE_PAGES } =
        await import('@modules/hardware/parsers/hid-descriptor');
      const devices = enumerateHidReportDescriptors(maxDevices).map((device) => ({
        ...device,
        ...(decode
          ? {
              items: decodeHidDescriptorItems(device.descriptorHex),
              ...(HID_USAGE_PAGES[device.usagePage]
                ? { usagePageName: HID_USAGE_PAGES[device.usagePage] }
                : {}),
            }
          : {}),
      }));
      return { count: devices.length, devices, platform: process.platform };
    });

  handleKernelMsrRead = (args: Record<string, unknown>) =>
    handleSafe(async () => {
      assertWindows();
      const list = argBool(args, 'list', false);
      if (list) return { msrs: COMMON_MSR_INDICES, platform: process.platform };
      const indexRaw = argString(args, 'index') ?? argNumber(args, 'index')?.toString();
      if (!indexRaw)
        throw new ToolError('VALIDATION', 'index is required (or pass list=true for common MSRs)');
      const index = /^0x[0-9a-f]+$/iu.test(indexRaw.trim())
        ? Number.parseInt(indexRaw.trim().slice(2), 16)
        : Number.parseInt(indexRaw.trim(), 10);
      if (!Number.isInteger(index) || index < 0 || index > 0xffffffff) {
        throw new ToolError('VALIDATION', 'index must be a 32-bit hex or decimal MSR address');
      }
      const result = await readMsr(index);
      return { ...result, platform: process.platform };
    });
}
