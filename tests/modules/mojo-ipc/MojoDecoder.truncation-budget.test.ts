import { describe, expect, it } from 'vitest';
import {
  MAX_MOJO_DECODED_NODES,
  MAX_MOJO_DECODE_DEPTH,
  MojoDecoder,
} from '@modules/mojo-ipc/MojoDecoder';

const WIRE_TYPE_BOOL = 0x01;
const WIRE_TYPE_ARRAY = 0x0e;
const WIRE_TYPE_STRUCT = 0x0f;

describe('MojoDecoder EOF truncation and decode budget OOM guards', () => {
  it('stops immediately with truncated status when unknown field type reaches EOF inside an array', () => {
    const decoder = new MojoDecoder();
    // v1 header + field0 array(elementType=0xfe, count=0xffff, 0 payload bytes)
    const maliciousHex = '0100010100000efeffff';

    const decoded = decoder.decodePayload(maliciousHex);
    const arr = decoded.fields.field0;

    expect(Array.isArray(arr)).toBe(true);
    expect((arr as unknown[]).length).toBe(0);
    expect(decoded._raw_summary).toContain('truncated');
  });

  it('caps total decoded nodes at MAX_MOJO_DECODED_NODES to block small-input object amplification', () => {
    const decoder = new MojoDecoder();
    const elementCount = MAX_MOJO_DECODED_NODES + 2_000;
    const header = Buffer.from([1, 0, 1, 1, 0, 0]);
    const arrayHeader = Buffer.alloc(4);
    arrayHeader.writeUInt8(WIRE_TYPE_ARRAY, 0);
    arrayHeader.writeUInt8(WIRE_TYPE_BOOL, 1);
    arrayHeader.writeUInt16LE(elementCount, 2);
    const payload = Buffer.alloc(elementCount, 1);
    const hex = Buffer.concat([header, arrayHeader, payload]).toString('hex');

    const decoded = decoder.decodePayload(hex);
    const arr = decoded.fields.field0 as unknown[];

    expect(Array.isArray(arr)).toBe(true);
    expect(arr.length).toBeLessThanOrEqual(MAX_MOJO_DECODED_NODES);
    expect(decoded._raw_summary).toContain('exceeded maximum decoded node budget');
  });

  it('caps nested container depth at MAX_MOJO_DECODE_DEPTH to prevent call-stack overflow', () => {
    const decoder = new MojoDecoder();
    const nestingLevels = MAX_MOJO_DECODE_DEPTH + 40;
    const bytes: number[] = [1, 0, 1, 1, 0, 0];
    for (let level = 0; level < nestingLevels; level += 1) {
      bytes.push(WIRE_TYPE_STRUCT, 0x01);
    }
    bytes.push(WIRE_TYPE_BOOL, 0x01);

    const decoded = decoder.decodePayload(Buffer.from(bytes).toString('hex'));
    expect(decoded._raw_summary).toContain(
      `exceeded maximum decode depth (${MAX_MOJO_DECODE_DEPTH})`,
    );
  });
});
