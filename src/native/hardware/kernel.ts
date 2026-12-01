import { PrerequisiteError } from '@errors/PrerequisiteError';
import type { PageTableWalk, PciConfig } from '@modules/hardware/types';
import { ecamAddress, findMcfgSegment, parseMcfgSegments } from '@modules/hardware/parsers/acpi';
import { parsePciBars, parsePciConfig } from '@modules/hardware/parsers/pci';
import { resolveKernelPml4, walkPageTable } from '@modules/hardware/parsers/page-table';
import { getSystemFirmwareTable } from './win32';

const FW_PROVIDER_ACPI = 0x41435049;
const MCFG_SIGNATURE = 0x4746434d; // 'MCFG' as stored by EnumSystemFirmwareTables
const MAX_PHYSICAL_READ = 1024 * 1024;

type ByovdManagerInstance = (typeof import('@native/byovd'))['byovdManager'];

async function byovd(): Promise<ByovdManagerInstance> {
  const { byovdManager } = await import('@native/byovd');
  if (process.platform !== 'win32') {
    throw new PrerequisiteError('Kernel physical access requires Windows');
  }
  if (!byovdManager.isActive()) {
    throw new PrerequisiteError(
      'No BYOVD driver is active. Load one with hardware_byovd action=load after setting JSHOOK_BYOVD_ENABLE=1 (administrator required).',
    );
  }
  return byovdManager;
}

async function physicalReader(address: bigint, size: number): Promise<Buffer | null> {
  const manager = await byovd();
  const result = await manager.readPhysicalMemory(address, size);
  return result.success && result.data ? result.data : null;
}

export async function readPhysicalMemory(address: bigint, size: number): Promise<Buffer> {
  if (size <= 0 || size > MAX_PHYSICAL_READ) {
    throw new Error(`Physical read size must be between 1 and ${MAX_PHYSICAL_READ}`);
  }
  const manager = await byovd();
  const result = await manager.readPhysicalMemory(address, size);
  if (!result.success || !result.data) {
    throw new Error(result.error ?? 'Physical memory read failed');
  }
  return result.data;
}

// fallow-ignore-next-line unused-export -- kernel walk primitives for future callers
export async function resolveKernelDirectoryTableBase(): Promise<bigint> {
  const base = await resolveKernelPml4(physicalReader);
  if (base === null) {
    throw new Error(
      'Could not resolve the kernel PML4 in the first 16 MiB of physical memory (self-reference entry not found)',
    );
  }
  return base;
}

export async function walkVirtualAddress(
  virtualAddress: bigint,
  dirBase?: bigint,
): Promise<PageTableWalk> {
  const base = dirBase ?? (await resolveKernelDirectoryTableBase());
  return walkPageTable(virtualAddress, base, physicalReader);
}

// fallow-ignore-next-line unused-export -- kernel walk primitives for future callers
export async function virtualToPhysical(virtualAddress: bigint): Promise<bigint | null> {
  const result = await walkVirtualAddress(virtualAddress);
  if (!result.physicalAddress) return null;
  return BigInt(result.physicalAddress);
}

/** Read PCI config space through ACPI MCFG ECAM using BYOVD physical reads. */
export async function readPciConfig(
  bus: number,
  device: number,
  func: number,
  offset: number,
  length: number,
): Promise<PciConfig> {
  if (bus < 0 || bus > 255 || device < 0 || device > 31 || func < 0 || func > 7) {
    throw new Error('Invalid PCI address (bus 0-255, device 0-31, function 0-7)');
  }
  if (offset < 0 || offset > 0xfff || length <= 0 || offset + length > 0x1000) {
    throw new Error('PCI config offset/length exceeds the 4 KiB config space');
  }
  const mcfg = getSystemFirmwareTable(FW_PROVIDER_ACPI, MCFG_SIGNATURE);
  if (!mcfg) throw new PrerequisiteError('ACPI MCFG table is unavailable; cannot locate PCIe ECAM');
  const segment = findMcfgSegment(parseMcfgSegments(mcfg), bus);
  if (!segment) {
    throw new PrerequisiteError(`No MCFG segment covers PCI bus ${bus}`);
  }
  const physical = ecamAddress(segment, bus, device, func, offset);
  const raw = await readPhysicalMemory(physical, length);
  return parsePciConfig(raw, bus, device, func, offset);
}

export async function readPciBars(bus: number, device: number, func: number): Promise<PciConfig> {
  const config = await readPciConfig(bus, device, func, 0, 0x40);
  return { ...config, bars: parsePciBars(Buffer.from(config.bytes, 'hex')) };
}

export async function byovdStatus(): Promise<unknown> {
  const { byovdManager } = await import('@native/byovd');
  return {
    platform: process.platform,
    active: byovdManager.isActive(),
    status: byovdManager.getStatus(),
    drivers: byovdManager.listDrivers(),
  };
}

export async function byovdLoad(driverName: string): Promise<unknown> {
  const { byovdManager } = await import('@native/byovd');
  const result = await byovdManager.loadDriver(driverName);
  return { ...result, status: byovdManager.getStatus() };
}

export async function byovdUnload(): Promise<unknown> {
  const { byovdManager } = await import('@native/byovd');
  const result = await byovdManager.unloadDriver();
  return { ...result, status: byovdManager.getStatus() };
}

const IA32_EFER = 0xc0000080;
const IA32_APIC_BASE = 0x1b;
const IA32_FEATURE_CONTROL = 0x3a;

const COMMON_MSR_DOCS: Readonly<Record<number, string>> = {
  [IA32_APIC_BASE]: 'APIC base (IA32_APIC_BASE): enable bit 11, BSP bit 8, base bits 12-51',
  [IA32_FEATURE_CONTROL]: 'IA32_FEATURE_CONTROL: bit 0 lock, bit 2 SMX, bit 4 VMX outside SMX',
  [IA32_EFER]: 'IA32_EFER: SCE(0) LME(8) LMA(10) NXE(11) SVME(12) LMSLE(13) FFXE(14) TCE(15)',
  [0x174]: 'IA32_SYSENTER_CS',
  [0x175]: 'IA32_SYSENTER_ESP',
  [0x176]: 'IA32_SYSENTER_EIP',
  [0x277]: 'IA32_PAT (page attribute table, 8 PAT entries)',
  [0x383]: 'IA32_MCG_CAP (machine check capability count in bits 0-7)',
  [0x345]: 'IA32_PERF_CAPABILITIES',
  [0x186]: 'IA32_PERFEVTSEL0',
  [0x309]: 'IA32_FIXED_CTR0 (instructions retired)',
  [0x30a]: 'IA32_FIXED_CTR1 (CPU_CLK_UNHALTED.CORE)',
  [0x30b]: 'IA32_FIXED_CTR2 (CPU_CLK_UNHALTED.REF)',
  [0x611]: 'IA32_RAPL_POWER_UNIT',
  [0x614]: 'IA32_PKG_ENERGY_STATUS',
  [0x606]: 'IA32_RAPL_PKG_POWER_LIMIT',
  [0x10]: 'IA32_TIME_STAMP_COUNTER',
};

/**
 * Read one MSR through the active BYOVD driver's ioctlReadMsr.
 *
 * Only physical-memory drivers with a dedicated MSR IOCTL (RTCore64 0x80002050,
 * ThrottleStop 0x80006448) are usable — MSRs cannot be reached through
 * MmMapIoSpace reads because they are not memory-mapped in the physical
 * address space visible to those drivers.
 */
export async function readMsr(msrIndex: number): Promise<{
  msr: number;
  value: string;
  valueHex: string;
  driverName: string;
  description?: string;
}> {
  if (!Number.isInteger(msrIndex) || msrIndex < 0 || msrIndex > 0xffffffff) {
    throw new Error('MSR index must be a 32-bit unsigned integer');
  }
  const { byovdManager } = await import('@native/byovd');
  if (process.platform !== 'win32') {
    throw new PrerequisiteError('MSR reads require Windows');
  }
  const active = byovdManager.getActiveDriver();
  if (!active) {
    throw new PrerequisiteError(
      'No BYOVD driver is active. Load one with hardware_byovd action=load first.',
    );
  }
  if (!active.driver.ioctlReadMsr) {
    throw new PrerequisiteError(
      `Driver "${active.driver.name}" has no MSR read IOCTL (ioctlReadMsr unset). ` +
        'Use RTCore64 or ThrottleStop, which expose dedicated MSR IOCTLs.',
    );
  }
  const koffi = (await import('koffi')).default ?? (await import('koffi'));
  const kernel32 = koffi.load('kernel32.dll');
  const deviceIoControl = kernel32.func(
    'int DeviceIoControl(void *, uint32, void *, uint32, void *, uint32, _Out_ uint32 *, void *)',
  );

  const inputBuf = Buffer.alloc(8);
  inputBuf.writeUInt32LE(msrIndex, 0);
  const outputBuf = Buffer.alloc(8);
  const bytesReturnedBuf = Buffer.alloc(4);

  const result = deviceIoControl(
    active.deviceHandle,
    active.driver.ioctlReadMsr,
    koffi.address(inputBuf),
    inputBuf.length,
    koffi.address(outputBuf),
    outputBuf.length,
    koffi.address(bytesReturnedBuf),
    null,
  );
  if (result === 0) {
    throw new Error(
      `MSR read IOCTL 0x${active.driver.ioctlReadMsr.toString(16)} failed for MSR 0x${msrIndex.toString(16)} ` +
        `(GetLastError=${kernel32.func('uint32 GetLastError()')()})`,
    );
  }
  const value = outputBuf.readBigUInt64LE(0);
  return {
    msr: msrIndex,
    value: value.toString(),
    valueHex: `0x${value.toString(16)}`,
    driverName: active.driver.name,
    ...(COMMON_MSR_DOCS[msrIndex] ? { description: COMMON_MSR_DOCS[msrIndex] } : {}),
  };
}

/** MSR indices commonly used when inspecting a running system. */
export const COMMON_MSR_INDICES: ReadonlyArray<{ msr: number; name: string }> = [
  { msr: IA32_APIC_BASE, name: 'IA32_APIC_BASE' },
  { msr: IA32_FEATURE_CONTROL, name: 'IA32_FEATURE_CONTROL' },
  { msr: IA32_EFER, name: 'IA32_EFER' },
  { msr: 0x174, name: 'IA32_SYSENTER_CS' },
  { msr: 0x175, name: 'IA32_SYSENTER_ESP' },
  { msr: 0x176, name: 'IA32_SYSENTER_EIP' },
  { msr: 0x277, name: 'IA32_PAT' },
  { msr: 0x10, name: 'IA32_TIME_STAMP_COUNTER' },
  { msr: 0x30b, name: 'IA32_FIXED_CTR2 (CPU_CLK_UNHALTED.REF)' },
  { msr: 0x614, name: 'IA32_PKG_ENERGY_STATUS' },
];
