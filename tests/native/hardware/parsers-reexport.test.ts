import { describe, expect, it } from 'vitest';
import {
  ecamAddress,
  findMcfgSegment,
  parseAcpiTable,
  parseMcfgSegments,
} from '@native/hardware/parsers/acpi';
import { decodeHidDescriptorItems } from '@native/hardware/parsers/hid-descriptor';
import { resolveKernelPml4, walkPageTable } from '@native/hardware/parsers/page-table';
import { parsePciBars, parsePciConfig, parsePciHardwareId } from '@native/hardware/parsers/pci';
import { parseSmbios } from '@native/hardware/parsers/smbios';
import { parsePredictFailure, parseStorageDescriptor } from '@native/hardware/parsers/storage';
import * as legacyAcpi from '@modules/hardware/parsers/acpi';
import * as legacyHid from '@modules/hardware/parsers/hid-descriptor';
import * as legacyPageTable from '@modules/hardware/parsers/page-table';
import * as legacyPci from '@modules/hardware/parsers/pci';
import * as legacySmbios from '@modules/hardware/parsers/smbios';
import * as legacyStorage from '@modules/hardware/parsers/storage';

describe('native/hardware/parsers canonical ownership & Two-Way-Door barrels (PR-24b)', () => {
  it('re-exports every parser identically from modules/hardware/parsers barrels', () => {
    expect(legacyAcpi.parseAcpiTable).toBe(parseAcpiTable);
    expect(legacyAcpi.parseMcfgSegments).toBe(parseMcfgSegments);
    expect(legacyAcpi.findMcfgSegment).toBe(findMcfgSegment);
    expect(legacyAcpi.ecamAddress).toBe(ecamAddress);
    expect(legacyHid.decodeHidDescriptorItems).toBe(decodeHidDescriptorItems);
    expect(legacyPageTable.walkPageTable).toBe(walkPageTable);
    expect(legacyPageTable.resolveKernelPml4).toBe(resolveKernelPml4);
    expect(legacyPci.parsePciConfig).toBe(parsePciConfig);
    expect(legacyPci.parsePciBars).toBe(parsePciBars);
    expect(legacyPci.parsePciHardwareId).toBe(parsePciHardwareId);
    expect(legacySmbios.parseSmbios).toBe(parseSmbios);
    expect(legacyStorage.parsePredictFailure).toBe(parsePredictFailure);
    expect(legacyStorage.parseStorageDescriptor).toBe(parseStorageDescriptor);
  });

  it('parses PCI hardware IDs directly from @native/hardware/parsers/pci', () => {
    expect(parsePciHardwareId('PCI\\VEN_8086&DEV_1234&SUBSYS_00010002&REV_01')).toEqual({
      vendorId: '8086',
      deviceId: '1234',
      subsystemId: '00010002',
      revision: '01',
    });
  });
});
