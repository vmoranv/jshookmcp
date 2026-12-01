import type { DomainManifest, MCPServerContext } from '@server/domains/shared/registry';
import { defineMethodRegistrations, toolLookup } from '@server/domains/shared/registry';
import { hardwareTools } from './definitions';
import type { HardwareToolHandlers } from './handlers';

const DOMAIN = 'hardware' as const;
const DEP_KEY = 'hardwareHandlers' as const;
type H = HardwareToolHandlers;
const t = toolLookup(hardwareTools);

// Registered on every platform (the tool catalog must stay identical across hosts; the
// generated metadata is built from a single win32 sample). Handlers answer with a
// PREREQUISITE error on non-Windows instead of hiding the tools.
const registrations = defineMethodRegistrations<H, (typeof hardwareTools)[number]['name']>({
  domain: DOMAIN,
  depKey: DEP_KEY,
  lookup: t,
  entries: [
    { tool: 'hardware_smbios', method: 'handleSmbios' },
    { tool: 'hardware_acpi_tables', method: 'handleAcpiTables' },
    { tool: 'hardware_pci_enum', method: 'handlePciEnum' },
    { tool: 'hardware_pci_config_read', method: 'handlePciConfigRead' },
    { tool: 'hardware_pci_bars', method: 'handlePciBars' },
    { tool: 'hardware_driver_list', method: 'handleDriverList' },
    { tool: 'hardware_device_tree', method: 'handleDeviceTree' },
    { tool: 'hardware_usb_tree', method: 'handleUsbTree' },
    { tool: 'hardware_gpu_adapters', method: 'handleGpuAdapters' },
    { tool: 'hardware_disk_smart', method: 'handleDiskSmart' },
    { tool: 'hardware_device_ioctl', method: 'handleDeviceIoctl' },
    { tool: 'hardware_etw_trace', method: 'handleEtwTrace' },
    { tool: 'hardware_byovd', method: 'handleByovd' },
    { tool: 'kernel_phys_read', method: 'handleKernelPhysRead' },
    { tool: 'kernel_va_to_pa', method: 'handleKernelVaToPa' },
    { tool: 'kernel_page_table_walk', method: 'handleKernelPageTableWalk' },
    { tool: 'hardware_usb_descriptors', method: 'handleUsbDescriptors' },
    { tool: 'hardware_hid_report', method: 'handleHidReport' },
    { tool: 'kernel_msr_read', method: 'handleKernelMsrRead' },
  ],
});

async function ensure(ctx: MCPServerContext): Promise<H> {
  const existing = ctx.getDomainInstance<H>(DEP_KEY);
  if (existing) return existing;
  const { HardwareToolHandlers } = await import('./handlers');
  const handlers = new HardwareToolHandlers();
  ctx.setDomainInstance(DEP_KEY, handlers);
  return handlers;
}

const SCENE_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  hardware_smbios: ['read bios information', 'memory module speed', 'motherboard model'],
  hardware_acpi_tables: ['acpi table dump', 'dsdt table', 'pcie mcfg window'],
  hardware_pci_enum: ['list pci devices', 'gpu pci address', 'network card vendor id'],
  hardware_pci_config_read: ['read pci config space', 'pci vendor device id', 'pcie ecam read'],
  hardware_pci_bars: ['pci bar address', 'mmio base address', 'base address register'],
  hardware_driver_list: ['loaded kernel drivers', 'list kernel modules', 'ntoskrnl base'],
  hardware_device_tree: ['device manager tree', 'pnp device parent', 'peripheral driver list'],
  hardware_usb_tree: ['list usb devices', 'usb vid pid', 'usb port topology'],
  hardware_gpu_adapters: ['list graphics cards', 'gpu vram size', 'dxgi adapter'],
  hardware_disk_smart: ['ssd health', 'smart attributes', 'disk serial number'],
  hardware_device_ioctl: ['send driver ioctl', 'device control code', 'vendor ioctl'],
  hardware_etw_trace: ['etw session list', 'start etw trace', 'wpr trace'],
  hardware_byovd: ['load vulnerable driver', 'kernel read driver', 'physical memory driver'],
  kernel_phys_read: ['read physical memory', 'physical address bytes', 'kernel memory dump'],
  kernel_va_to_pa: ['virtual to physical', 'translate kernel address', 'cr3 walk'],
  kernel_page_table_walk: ['page table entries', 'pml4 pml5 walk', 'virtual address mapping'],
  hardware_usb_descriptors: ['read usb descriptors', 'usb configuration dump', 'usb endpoint list'],
  hardware_hid_report: [
    'hid report descriptor',
    'read input device descriptor',
    'hid caps usage page',
  ],
  kernel_msr_read: ['read model specific register', 'read efer msr', 'msr index read'],
};

const manifest = {
  kind: 'domain-manifest',
  version: 1,
  domain: DOMAIN,
  depKey: DEP_KEY,
  profiles: ['workflow', 'full'],
  ensure,
  registrations,
  sceneKeywords: SCENE_KEYWORDS,
} satisfies DomainManifest<typeof DEP_KEY, H, typeof DOMAIN>;

export default manifest;
