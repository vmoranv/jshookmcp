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
