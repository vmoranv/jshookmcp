import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceNode } from '@modules/hardware/types';
import { getResponseText } from '@tests/test-utils';

vi.mock('@native/hardware/win32', () => ({ isWindows: vi.fn(() => true) }));
vi.mock('@native/hardware/firmware', () => ({
  readSmbios: vi.fn(() => ({
    version: '3.5',
    dmiRevision: 0,
    length: 4,
    structures: [
      {
        type: 1,
        typeName: 'System',
        handle: 1,
        strings: ['Acme'],
        fields: { manufacturer: 'Acme' },
      },
      { type: 17, typeName: 'MemoryDevice', handle: 2, strings: [], fields: { sizeMb: 16384 } },
    ],
    limitations: [],
  })),
  readAcpiTables: vi.fn(() => ({ tables: [], limitations: [] })),
}));
vi.mock('@native/hardware/setupapi', () => ({
  enumeratePciDevices: vi.fn(() => []),
  enumerateDevices: vi.fn(() => []),
}));
vi.mock('@native/hardware/drivers', () => ({ enumerateLoadedDrivers: vi.fn(() => []) }));
vi.mock('@native/hardware/gpu', () => ({ enumerateGpuAdapters: vi.fn(() => []) }));
vi.mock('@native/hardware/storage', () => ({ readDiskSmart: vi.fn(async () => []) }));
vi.mock('@native/hardware/ioctl', () => ({
  sendDeviceIoctl: vi.fn(() => ({
    devicePath: '\\\\.\\Test',
    ioctl: '0x1',
    success: true,
    bytesReturned: 0,
    outputHex: '',
  })),
}));
vi.mock('@native/hardware/etw', () => ({
  controlEtwTrace: vi.fn(async () => ({
    action: 'sessions',
    exitCode: 0,
    stdout: '',
    stderr: '',
    sessions: [],
  })),
}));
vi.mock('@native/hardware/hid', () => ({
  enumerateHidReportDescriptors: vi.fn(() => []),
}));
vi.mock('@native/hardware/kernel', () => ({
  byovdStatus: vi.fn(() => ({ active: false })),
  byovdLoad: vi.fn(async () => ({ success: true })),
  byovdUnload: vi.fn(async () => ({ success: true })),
  readPciConfig: vi.fn(),
  readPciBars: vi.fn(),
  readPhysicalMemory: vi.fn(async () => Buffer.from([1, 2, 3])),
  walkVirtualAddress: vi.fn(),
  readMsr: vi.fn(async () => ({
    msr: 0xc0000080,
    value: '1',
    valueHex: '0x1',
    driverName: 'RTCore64',
  })),
  COMMON_MSR_INDICES: [{ msr: 0xc0000080, name: 'IA32_EFER' }],
}));

const { HardwareToolHandlers } = await import('@server/domains/hardware/handlers');
const hardwareManifest = (await import('@server/domains/hardware/manifest')).default;
const { isWindows } = await import('@native/hardware/win32');
const setupapi = await import('@native/hardware/setupapi');
const ioctl = await import('@native/hardware/ioctl');

function parse(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

function device(
  overrides: Partial<DeviceNode> & { vendorId?: string; deviceId?: string },
): DeviceNode {
  return {
    instanceId: overrides.instanceId ?? 'PCI\\VEN_0000&DEV_0000',
    description: overrides.description ?? 'device',
    hardwareIds: overrides.hardwareIds ?? [],
    children: [],
    ...overrides,
  };
}

describe('HardwareToolHandlers', () => {
  beforeEach(() => {
    vi.mocked(isWindows).mockReturnValue(true);
    vi.mocked(setupapi.enumeratePciDevices).mockReturnValue([]);
  });

  it('filters SMBIOS structures by type', async () => {
    const handlers = new HardwareToolHandlers();
    const response = await handlers.handleSmbios({ type: 17 });
    const body = parse(getResponseText(response));
    expect(body.success).toBe(true);
    expect(body.structures).toHaveLength(1);
    expect((body.structures as Array<{ type: number }>)[0]?.type).toBe(17);
  });

  it('applies the PCI vendor filter before the output limit', async () => {
    vi.mocked(setupapi.enumeratePciDevices).mockReturnValue([
      device({ instanceId: 'a' }),
      device({ instanceId: 'b' }),
      device({ instanceId: 'c', vendorId: '10DE', deviceId: '2684' }),
    ]);
    const handlers = new HardwareToolHandlers();
    const response = await handlers.handlePciEnum({ vendorId: '10de', limit: 1 });
    const body = parse(getResponseText(response));
    expect(body.count).toBe(1);
    expect((body.devices as Array<{ vendorId: string }>)[0]?.vendorId).toBe('10DE');
  });

  it('lazily creates and reuses the domain handler through ensure()', async () => {
    const instances = new Map<string, unknown>();
    const ctx = {
      getDomainInstance: (key: string) => instances.get(key),
      setDomainInstance: (key: string, value: unknown) => instances.set(key, value),
    };
    const first = await hardwareManifest.ensure(ctx as never);
    const second = await hardwareManifest.ensure(ctx as never);
    expect(first).toBeInstanceOf(HardwareToolHandlers);
    expect(second).toBe(first);
  });

  it('sends a validated IOCTL when allowDestructive is set', async () => {
    const handlers = new HardwareToolHandlers();
    const response = await handlers.handleDeviceIoctl({
      devicePath: '\\\\.\\Test',
      ioctl: '0x1',
      inputHex: '0x00 11',
      outputSize: 16,
      allowDestructive: true,
    });
    const body = parse(getResponseText(response));
    expect(body.success).toBe(true);
    expect(ioctl.sendDeviceIoctl).toHaveBeenCalledWith(
      expect.objectContaining({ ioctl: 1, outputSize: 16, readOnly: false }),
    );
  });

  it('refuses DeviceIoControl without allowDestructive', async () => {
    const handlers = new HardwareToolHandlers();
    const response = await handlers.handleDeviceIoctl({
      devicePath: '\\\\.\\Test',
      ioctl: '0x1',
    });
    const body = parse(getResponseText(response));
    expect(body.success).toBe(false);
    expect(body.code).toBe('PERMISSION');
  });

  it('validates physical read sizes before touching the driver', async () => {
    const handlers = new HardwareToolHandlers();
    const response = await handlers.handleKernelPhysRead({ address: '0x1000', size: 0 });
    const body = parse(getResponseText(response));
    expect(body.success).toBe(false);
    expect(body.code).toBe('VALIDATION');
  });

  it('returns a prerequisite error off Windows', async () => {
    vi.mocked(isWindows).mockReturnValue(false);
    const handlers = new HardwareToolHandlers();
    const response = await handlers.handleGpuAdapters({});
    const body = parse(getResponseText(response));
    expect(body.success).toBe(false);
    expect(body.code).toBe('PREREQUISITE');
  });

  it('gates ETW start behind allowDestructive', async () => {
    const handlers = new HardwareToolHandlers();
    const response = await handlers.handleEtwTrace({
      action: 'start',
      sessionName: 'test',
      provider: '00000000-0000-0000-0000-000000000000',
      outputPath: 'C:\\temp\\test.etl',
    });
    const body = parse(getResponseText(response));
    expect(body.success).toBe(false);
    expect(body.code).toBe('PERMISSION');
  });
  it('lists common MSRs without touching the driver', async () => {
    const handlers = new HardwareToolHandlers();
    const response = await handlers.handleKernelMsrRead({ list: true });
    const body = parse(getResponseText(response));
    expect(body.success).toBe(true);
    expect((body.msrs as Array<{ msr: number }>)[0]?.msr).toBe(0xc0000080);
  });

  it('rejects an MSR read without an index', async () => {
    const handlers = new HardwareToolHandlers();
    const response = await handlers.handleKernelMsrRead({});
    const body = parse(getResponseText(response));
    expect(body.success).toBe(false);
    expect(body.code).toBe('VALIDATION');
  });

  it('rejects HID enumeration off Windows', async () => {
    vi.mocked(isWindows).mockReturnValue(false);
    const handlers = new HardwareToolHandlers();
    const response = await handlers.handleHidReport({});
    const body = parse(getResponseText(response));
    expect(body.success).toBe(false);
    expect(body.code).toBe('PREREQUISITE');
  });

  it('enumerates a USB tree once and resolves HID children from the same snapshot', async () => {
    const instanceId = 'USB\\ROOT_HUB30';
    const childId = 'USB\\ROOT_HUB30\\HID_1';
    vi.mocked(setupapi.enumerateDevices).mockReturnValue([
      device({
        instanceId,
        description: 'USB device',
        hardwareIds: ['USB\\VID_1234&PID_5678'],
        children: [childId],
      }),
      device({
        instanceId: childId,
        description: 'HID device',
        className: 'HIDClass',
        hardwareIds: ['HID\\VID_1234&PID_5678'],
      }),
    ]);
    const handlers = new HardwareToolHandlers();

    const response = await handlers.handleUsbDescriptors({ instanceId });
    const body = parse(getResponseText(response));

    expect(body.success).toBe(true);
    expect(body.hidChildren).toMatchObject([
      { instanceId: childId, vendorId: '1234', productId: '5678', className: 'HIDClass' },
    ]);
    expect(setupapi.enumerateDevices).toHaveBeenCalledTimes(1);
    expect(setupapi.enumerateDevices).toHaveBeenCalledWith(undefined, 2000);
  });

  it('rejects USB descriptor reads for non-USB instance ids', async () => {
    const handlers = new HardwareToolHandlers();
    const response = await handlers.handleUsbDescriptors({ instanceId: 'PCI\\VEN_8086' });
    const body = parse(getResponseText(response));
    expect(body.success).toBe(false);
    expect(body.code).toBe('VALIDATION');
  });
});
