/**
 * Minimal HID report-descriptor item parser — mirrors the HID 1.11 binary
 * encoding: short items have a 1-byte prefix (bits 2-3 type, 4-7 tag, 0-1
 * size), long items start with 0xFE.
 */

const MAIN_ITEM_NAMES: Readonly<Record<number, string>> = {
  8: 'input',
  9: 'output',
  10: 'collection',
  11: 'feature',
  12: 'end-collection',
};

const GLOBAL_ITEM_NAMES: Readonly<Record<number, string>> = {
  0: 'usage-page',
  1: 'logical-min',
  2: 'logical-max',
  3: 'physical-min',
  4: 'physical-max',
  5: 'unit-exp',
  6: 'unit',
  7: 'report-size',
  8: 'report-id',
  9: 'report-count',
  10: 'push',
  11: 'pop',
};

const LOCAL_ITEM_NAMES: Readonly<Record<number, string>> = {
  0: 'usage',
  1: 'usage-min',
  2: 'usage-max',
  3: 'designator-index',
  4: 'designator-min',
  5: 'designator-max',
  6: 'string-index',
  7: 'string-min',
};

export interface HidDescriptorItem {
  kind: 'main' | 'global' | 'local' | 'reserved' | 'long';
  label: string;
  valueHex: string;
  rawHex: string;
  tag?: number;
}

export function decodeHidDescriptorItems(hex: string): HidDescriptorItem[] {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/iu.test(hex)) {
    throw new Error('HID descriptor must be an even-length hexadecimal string');
  }

  const bytes = Buffer.from(hex, 'hex');
  const items: HidDescriptorItem[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const prefix = bytes[offset];
    if (prefix === undefined) break;

    const start = offset;
    if (prefix === 0xfe) {
      if (offset + 3 > bytes.length) {
        throw new Error(`Truncated HID long-item header at offset ${offset}`);
      }

      const dataSize = bytes[offset + 1];
      const tag = bytes[offset + 2];
      if (dataSize === undefined || tag === undefined) {
        throw new Error(`Truncated HID long-item header at offset ${offset}`);
      }
      const end = offset + 3 + dataSize;
      if (end > bytes.length) {
        throw new Error(`Truncated HID long-item payload at offset ${offset}`);
      }

      items.push({
        kind: 'long',
        label: 'long-item',
        tag,
        valueHex: bytes.subarray(offset + 3, end).toString('hex'),
        rawHex: bytes.subarray(start, end).toString('hex'),
      });
      offset = end;
      continue;
    }

    const sizeField = prefix & 0x03;
    const dataSize = sizeField === 3 ? 4 : sizeField;
    const end = offset + 1 + dataSize;
    if (end > bytes.length) {
      throw new Error(`Truncated HID short-item payload at offset ${offset}`);
    }

    const tag = (prefix >> 4) & 0x0f;
    const itemType = (prefix >> 2) & 0x03;
    const kind = (['main', 'global', 'local'] as const)[itemType];

    let value = 0n;
    for (let i = 0; i < dataSize; i += 1) {
      value |= BigInt(bytes[offset + 1 + i] ?? 0) << BigInt(i * 8);
    }

    if (kind === undefined) {
      items.push({
        kind: 'reserved',
        label: `reserved-${tag}`,
        tag,
        valueHex: `0x${value.toString(16)}`,
        rawHex: bytes.subarray(start, end).toString('hex'),
      });
      offset = end;
      continue;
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
      rawHex: bytes.subarray(start, end).toString('hex'),
    });
    offset = end;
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
