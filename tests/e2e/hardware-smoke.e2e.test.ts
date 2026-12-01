import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { MCPTestClient } from '@tests/e2e/helpers/mcp-client';

/**
 * Hardware domain smoke E2E — drives the REAL stdio MCP pipeline (dist build)
 * against the host's firmware/devices. Windows-only by construction: every
 * tool answers PREREQUISITE elsewhere, so the suite gates on the platform and
 * on the built server exposing the hardware domain at all.
 *
 * No browser, no external target: these tools read local firmware/device
 * state. Destructive paths (BYOVD load, raw IOCTL, ETW start/stop) are only
 * exercised in their refusal form (allowDestructive omitted), so the suite is
 * safe to run on any Windows CI runner.
 */
const IS_WINDOWS = process.platform === 'win32';

describe.skipIf(!IS_WINDOWS)('Hardware Smoke E2E', { timeout: 300_000 }, () => {
  const client = new MCPTestClient();

  beforeAll(async () => {
    await client.connect();
  }, 60_000);

  afterAll(async () => {
    await client.cleanup();
  });

  function requireTools(names: string[]): boolean {
    const missing = names.filter((tool) => !client.getToolMap().has(tool));
    if (missing.length > 0) {
      client.recordSynthetic('hardware-prereq', 'SKIP', `Missing: ${missing.join(', ')}`);
      return false;
    }
    return true;
  }

  test('HW-E2E-01: firmware tables decode on the real host', async () => {
    if (!requireTools(['hardware_smbios', 'hardware_acpi_tables'])) return;

    const smbios = await client.call('hardware_smbios', { type: 1 }, 30_000);
    expect(smbios.result.status).toBe('PASS');
    const smbiosBody = smbios.parsed as { success?: boolean; structures?: unknown[] };
    expect(smbiosBody.success).toBe(true);
    expect(Array.isArray(smbiosBody.structures)).toBe(true);

    const acpi = await client.call('hardware_acpi_tables', { signature: 'MCFG' }, 30_000);
    expect(acpi.result.status).toBe('PASS');
    const acpiBody = acpi.parsed as { success?: boolean; tables?: unknown[] };
    expect(acpiBody.success).toBe(true);
    expect(Array.isArray(acpiBody.tables)).toBe(true);
  });

  test('HW-E2E-02: PCI, driver and PnP enumeration return real records', async () => {
    if (!requireTools(['hardware_pci_enum', 'hardware_driver_list', 'hardware_device_tree']))
      return;

    const pci = await client.call('hardware_pci_enum', { limit: 5 }, 30_000);
    expect(pci.result.status).toBe('PASS');
    expect((pci.parsed as { success?: boolean }).success).toBe(true);

    const drivers = await client.call('hardware_driver_list', { limit: 5 }, 30_000);
    expect(drivers.result.status).toBe('PASS');
    expect((drivers.parsed as { drivers?: unknown[] }).drivers?.length ?? 0).toBeGreaterThan(0);

    const tree = await client.call('hardware_device_tree', { limit: 5 }, 30_000);
    expect(tree.result.status).toBe('PASS');
    expect((tree.parsed as { success?: boolean }).success).toBe(true);
  });

  test('HW-E2E-03: USB and HID inspection see host devices', async () => {
    if (!requireTools(['hardware_usb_tree', 'hardware_usb_descriptors', 'hardware_hid_report']))
      return;

    const usb = await client.call('hardware_usb_tree', { limit: 10 }, 30_000);
    expect(usb.result.status).toBe('PASS');
    const usbBody = usb.parsed as { devices?: Array<{ instanceId: string }> };
    expect(usbBody.devices?.length ?? 0).toBeGreaterThan(0);

    const firstUsb = usbBody.devices?.[0];
    if (firstUsb) {
      const desc = await client.call(
        'hardware_usb_descriptors',
        { instanceId: firstUsb.instanceId },
        30_000,
      );
      // Non-HID devices answer success with an explicit limitation field;
      // only a hard FAIL (thrown error / isError) fails the gate.
      expect(desc.result.status).not.toBe('FAIL');
    }

    const hid = await client.call('hardware_hid_report', { limit: 10 }, 30_000);
    expect(hid.result.status).toBe('PASS');
    expect((hid.parsed as { success?: boolean }).success).toBe(true);
  });

  test('HW-E2E-04: GPU and disk queries succeed or degrade honestly', async () => {
    if (!requireTools(['hardware_gpu_adapters', 'hardware_disk_smart'])) return;

    const gpu = await client.call('hardware_gpu_adapters', {}, 30_000);
    expect(gpu.result.status).toBe('PASS');
    expect((gpu.parsed as { success?: boolean }).success).toBe(true);

    const disks = await client.call('hardware_disk_smart', { maxDrives: 4 }, 60_000);
    expect(disks.result.status).toBe('PASS');
    expect((disks.parsed as { success?: boolean }).success).toBe(true);
  });

  test('HW-E2E-05: ETW sessions list without changing state', async () => {
    if (!requireTools(['hardware_etw_trace'])) return;

    const etw = await client.call('hardware_etw_trace', { action: 'sessions' }, 30_000);
    expect(etw.result.status).toBe('PASS');
    const body = etw.parsed as { success?: boolean; exitCode?: number };
    expect(body.success).toBe(true);
    expect(body.exitCode).toBe(0);

    // start without allowDestructive must be refused, not executed
    const refused = await client.call(
      'hardware_etw_trace',
      {
        action: 'start',
        sessionName: 'e2e-should-not-start',
        provider: '00000000-0000-0000-0000-000000000000',
        outputPath: 'C:\\temp\\e2e.etl',
      },
      30_000,
    );
    const refusedBody = refused.parsed as { success?: boolean; code?: string };
    expect(refusedBody.success).toBe(false);
    expect(refusedBody.code).toBe('PERMISSION');
  });

  test('HW-E2E-06: kernel tools gate on BYOVD without a driver', async () => {
    if (!requireTools(['hardware_byovd', 'kernel_msr_read', 'kernel_phys_read'])) return;

    const status = await client.call('hardware_byovd', { action: 'status' }, 30_000);
    expect(status.result.status).toBe('PASS');
    const statusBody = status.parsed as { success?: boolean; active?: boolean };
    expect(statusBody.success).toBe(true);

    // With no driver loaded (the CI default), reads must answer
    // PREREQUISITE — a graceful refusal, never a crash.
    const msr = await client.call('kernel_msr_read', { index: '0xC0000080' }, 30_000);
    const msrBody = msr.parsed as { success?: boolean; code?: string };
    if (statusBody.active === true) {
      expect(msr.result.status).toBe('PASS');
    } else {
      expect(msrBody.success).toBe(false);
      expect(msrBody.code).toBe('PREREQUISITE');
    }

    const phys = await client.call('kernel_phys_read', { address: '0x1000', size: 8 }, 30_000);
    const physBody = phys.parsed as { success?: boolean; code?: string };
    if (statusBody.active === true) {
      expect(phys.result.status).not.toBe('FAIL');
    } else {
      expect(physBody.success).toBe(false);
      expect(physBody.code).toBe('PREREQUISITE');
    }
  });

  test('HW-E2E-07: destructive IOCTL and BYOVD load refuse without confirmation', async () => {
    if (!requireTools(['hardware_device_ioctl', 'hardware_byovd'])) return;

    const ioctl = await client.call(
      'hardware_device_ioctl',
      { devicePath: '\\\\.\\PhysicalDrive0', ioctl: '0x2d1400' },
      30_000,
    );
    const ioctlBody = ioctl.parsed as { success?: boolean; code?: string };
    expect(ioctlBody.success).toBe(false);
    expect(ioctlBody.code).toBe('PERMISSION');

    const load = await client.call(
      'hardware_byovd',
      { action: 'load', driverName: 'RTCore64' },
      30_000,
    );
    const loadBody = load.parsed as { success?: boolean; code?: string };
    expect(loadBody.success).toBe(false);
    expect(loadBody.code).toBe('PERMISSION');
  });
});
