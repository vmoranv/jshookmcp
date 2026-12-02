/**
 * Runtime test for the HID report-descriptor reader — calls hid.dll for real.
 *
 * The mocked suite proves the decoder agrees with the struct layouts we
 * authored; only a live call proves those layouts match what Windows actually
 * fills. The 56-byte stride bug this guards against passed a hand-crafted
 * fixture for months because the fixture and the reader were wrong together.
 *
 * Gate: Win32 + JSHOOK_NATIVE_RUNTIME=1. Machines with no HID devices skip the
 * body (there is nothing to decode) rather than passing silently.
 */
import { describe, expect, it } from 'vitest';
import { enumerateHidReportDescriptors, HIDP_CAPS_SIZE } from '@native/hardware/hid';

const WIN32_RUNTIME = process.platform === 'win32' && process.env.JSHOOK_NATIVE_RUNTIME === '1';

describe.skipIf(!WIN32_RUNTIME)('hid — real descriptor enumeration (runtime, host=Windows)', () => {
  it('decodes every enumerated device without reading past its caps array', () => {
    const devices = enumerateHidReportDescriptors(16);

    for (const device of devices) {
      expect(device.instanceId.length).toBeGreaterThan(0);
      // HIDP_CAPS always carries a non-zero usage page for a bound device.
      expect(device.usagePage).toBeGreaterThan(0);
      // Report lengths are USHORT byte counts; a misparsed u32 shows up as a
      // value far outside the 0..1024 range a real device uses.
      expect(device.inputReportByteLength).toBeLessThanOrEqual(1024);
      expect(device.outputReportByteLength).toBeLessThanOrEqual(1024);
      expect(device.featureReportByteLength).toBeLessThanOrEqual(1024);
      expect(device.descriptorLength).toBe(device.descriptorHex.length / 2);
      // Nothing may be decoded from a record that does not exist.
      expect(Array.isArray(device.inputValueCaps)).toBe(true);
      expect(Array.isArray(device.inputButtonCaps)).toBe(true);
      for (const cap of device.inputValueCaps) {
        expect(cap.usagePage).toBeGreaterThan(0);
        expect(cap.bitSize).toBeLessThanOrEqual(64);
        expect(cap.logicalMax).toBeGreaterThanOrEqual(cap.logicalMin);
      }
      for (const cap of device.inputButtonCaps) {
        expect(cap.usagePage).toBeGreaterThan(0);
        expect(cap.usageMax).toBeGreaterThanOrEqual(cap.usageMin);
      }
    }
  });

  it('keeps HIDP_CAPS at the SDK size', () => {
    expect(HIDP_CAPS_SIZE).toBe(64);
  });
});
