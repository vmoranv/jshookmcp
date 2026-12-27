import type { AcpiTable, SmbiosTable } from '@modules/hardware/types';
import { parseAcpiTable } from '@modules/hardware/parsers/acpi';
import { parseSmbios } from '@modules/hardware/parsers/smbios';
import { enumSystemFirmwareTables, getSystemFirmwareTable } from './win32';

// fallow-ignore-next-line unused-export -- provider ids are part of the public FFI surface
export const FIRMWARE_PROVIDER_RSMB = 0x52534d42; // 'RSMB'
// fallow-ignore-next-line unused-export -- provider ids are part of the public FFI surface
export const FIRMWARE_PROVIDER_ACPI = 0x41435049; // 'ACPI'

export function readSmbios(): SmbiosTable {
  const raw = getSystemFirmwareTable(FIRMWARE_PROVIDER_RSMB, 0);
  if (!raw) throw new Error('GetSystemFirmwareTable(RSMB) returned no SMBIOS data');
  return parseSmbios(raw);
}

export interface AcpiCollection {
  tables: AcpiTable[];
  limitations: string[];
}

export function readAcpiTables(includeRaw = false): AcpiCollection {
  const limitations: string[] = [];
  const ids = enumSystemFirmwareTables(FIRMWARE_PROVIDER_ACPI);
  if (ids.length === 0) {
    return {
      tables: [],
      limitations: ['EnumSystemFirmwareTables(ACPI) returned no table signatures'],
    };
  }
  const tables: AcpiTable[] = [];
  for (const id of ids) {
    const raw = getSystemFirmwareTable(FIRMWARE_PROVIDER_ACPI, id);
    if (!raw) {
      limitations.push(`ACPI table 0x${id.toString(16)} could not be read`);
      continue;
    }
    try {
      tables.push(parseAcpiTable(raw, includeRaw));
    } catch (error) {
      limitations.push(
        `ACPI table 0x${id.toString(16)} failed to parse: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { tables, limitations };
}
