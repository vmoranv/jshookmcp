/**
 * Minimal HID report-descriptor item parser — mirrors the HID 1.11 binary
 * encoding: short items have a 1-byte prefix (bits 2-3 type, 4-7 tag, 0-1
 * size), long items start with 0xFE.
 */

const MAIN_ITEM_NAMES = [
  'input',
  'output',
  'collection',
  'feature',
  'end-collection',
  'main-5',
  'main-6',
  'main-7',
];

const GLOBAL_ITEM_NAMES = [
  'usage-page',
  'logical-min',
  'logical-max',
  'physical-min',
  'physical-max',
  'unit-exp',
  'unit',
  'report-size',
];

const LOCAL_ITEM_NAMES = [
  'usage',
  'usage-min',
  'usage-max',
  'designator-index',
  'designator-min',
  'designator-max',
  'string-index',
  'string-min',
];

export interface HidDescriptorItem {
  kind: 'main' | 'global' | 'local' | 'long';
  label: string;
  valueHex: string;
  rawHex: string;
}

export function decodeHidDescriptorItems(hex: string): HidDescriptorItem[] {
  const bytes = Buffer.from(hex, 'hex');
  const items: HidDescriptorItem[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const prefix = bytes[offset] ?? 0;
    const start = offset;
    if (prefix === 0xfe) {
      const size = bytes.readUInt16LE(offset + 1);
      const end = offset + 3 + size;
      items.push({
        kind: 'long',
        label: 'long-item',
        valueHex: bytes.subarray(offset + 3, Math.min(end, bytes.length)).toString('hex'),
        rawHex: bytes.subarray(start, Math.min(end, bytes.length)).toString('hex'),
      });
      offset = end;
      continue;
    }
    const sizeField = prefix & 0x03;
    const dataSize = sizeField === 3 ? 4 : sizeField;
    const tag = (prefix >> 4) & 0x0f;
    const kind = (['main', 'global', 'local'] as const)[(prefix >> 2) & 0x03] ?? 'main';
    let value = 0n;
    for (let i = 0; i < dataSize; i += 1) {
      value |= BigInt(bytes[offset + 1 + i] ?? 0) << BigInt(i * 8);
    }
    const name =
      kind === 'main'
        ? (MAIN_ITEM_NAMES[tag] ?? `main-${tag}`)
        : kind === 'global'
          ? (GLOBAL_ITEM_NAMES[tag] ?? `global-${tag}`)
          : (LOCAL_ITEM_NAMES[tag] ?? `local-${tag}`);
    items.push({
      kind,
      label: name,
      valueHex: `0x${value.toString(16)}`,
      rawHex: bytes.subarray(start, offset + 1 + dataSize).toString('hex'),
    });
    offset += 1 + dataSize;
  }
  return items;
}

/** Usage Page constants commonly seen in input devices. */
export const HID_USAGE_PAGES: Readonly<Record<number, string>> = {
  0x01: 'generic-desktop',
  0x02: 'simulation',
  0x03: 'vr',
  0x04: 'sport',
  0x05: 'game',
  0x07: 'keyboard-keypad',
  0x08: 'leds',
  0x09: 'button',
  0x0a: 'ordinal',
  0x0b: 'telephony',
  0x0c: 'consumer',
  0x0d: 'digitizer',
  0x0f: 'pid',
  0x40: 'medical-instrument',
  0x84: 'monitor',
  0x8c: 'sensor',
  0xf1d0: 'fido',
};
