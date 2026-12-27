import type { LibraryHandle } from 'koffi';
import { requireKoffi } from '@native/koffi-loader';
import type { GpuAdapter } from '@modules/hardware/types';

const IID_IDXGIFACTORY1 = '770aae78-f26f-4dba-a829-253c83d1b387';
const DXGI_ADAPTER_FLAG_SOFTWARE = 2;
const DXGI_ADAPTER_FLAG_REMOTE = 4;

let dxgi: LibraryHandle | null = null;

function getDxgi(): LibraryHandle {
  if (!dxgi) dxgi = requireKoffi().load('dxgi.dll');
  return dxgi;
}

function guidBuffer(guid: string): Buffer {
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/iu.exec(
    guid,
  );
  if (!match) throw new Error(`Invalid GUID: ${guid}`);
  const buffer = Buffer.alloc(16);
  buffer.writeUInt32LE(Number.parseInt(match[1] ?? '0', 16), 0);
  buffer.writeUInt16LE(Number.parseInt(match[2] ?? '0', 16), 4);
  buffer.writeUInt16LE(Number.parseInt(match[3] ?? '0', 16), 6);
  Buffer.from(`${match[4] ?? ''}${match[5] ?? ''}`, 'hex').copy(buffer, 8);
  return buffer;
}

function readUtf16(buffer: Buffer, offset: number, maxBytes: number): string {
  let end = offset;
  const limit = Math.min(buffer.length, offset + maxBytes);
  while (end + 1 < limit && !(buffer[end] === 0 && buffer[end + 1] === 0)) end += 2;
  return buffer.toString('utf16le', offset, end);
}

/**
 * Enumerate DXGI adapters (hardware + optionally software/remote).
 *
 * Calls the COM vtables through koffi raw function pointers: IDXGIFactory1
 * EnumAdapters1 is slot 12, IDXGIAdapter1 GetDesc1 is slot 10, Release is
 * IUnknown slot 2. Every acquired interface is released in `finally`.
 */
export function enumerateGpuAdapters(includeSoftware = false): GpuAdapter[] {
  const koffi = requireKoffi();
  const create = getDxgi().func('int CreateDXGIFactory1(void *, _Out_ void **)');
  const factoryOut = Buffer.alloc(8);
  const hr = create(guidBuffer(IID_IDXGIFACTORY1), factoryOut);
  if (hr !== 0) {
    throw new Error(`CreateDXGIFactory1 failed: HRESULT=0x${(hr >>> 0).toString(16)}`);
  }
  const factory = factoryOut.readBigUInt64LE(0);
  if (factory === 0n) throw new Error('CreateDXGIFactory1 returned a null factory');

  const releaseProto = koffi.proto('uint32 (void *)');
  const enumProto = koffi.proto('int (void *, uint32, void *)');
  const descProto = koffi.proto('int (void *, void *)');
  const adapters: GpuAdapter[] = [];
  try {
    const factoryVtable = koffi.decode(factory, 'void *') as bigint;
    const enumPtr = koffi.decode(factoryVtable, 12 * 8, 'void *') as bigint;
    for (let index = 0; index < 32; index += 1) {
      const adapterOut = Buffer.alloc(8);
      const enumHr = koffi.call(enumPtr, enumProto, factory, index, adapterOut) as number;
      if (enumHr !== 0) break;
      const adapter = adapterOut.readBigUInt64LE(0);
      if (adapter === 0n) break;
      try {
        const vtable = koffi.decode(adapter, 'void *') as bigint;
        const getDesc = koffi.decode(vtable, 10 * 8, 'void *') as bigint;
        const desc = Buffer.alloc(320);
        const descHr = koffi.call(getDesc, descProto, adapter, desc) as number;
        if (descHr !== 0) continue;
        const vendorId = desc.readUInt32LE(256);
        const deviceId = desc.readUInt32LE(260);
        const subsystemId = desc.readUInt32LE(264);
        const revision = desc.readUInt32LE(268);
        const flags = desc.readUInt32LE(304);
        const software =
          (flags & DXGI_ADAPTER_FLAG_SOFTWARE) !== 0 || (flags & DXGI_ADAPTER_FLAG_REMOTE) !== 0;
        if (software && !includeSoftware) continue;
        const luidLow = desc.readUInt32LE(296);
        const luidHigh = desc.readUInt32LE(300);
        adapters.push({
          index: adapters.length,
          description: readUtf16(desc, 0, 256),
          vendorId,
          deviceId,
          subsystemId,
          revision,
          dedicatedVideoMemory: Number(desc.readBigUInt64LE(272)),
          dedicatedSystemMemory: Number(desc.readBigUInt64LE(280)),
          sharedSystemMemory: Number(desc.readBigUInt64LE(288)),
          luid: `${luidHigh.toString(16).padStart(8, '0')}:${luidLow.toString(16).padStart(8, '0')}`,
          flags,
          software,
        });
      } finally {
        koffi.call(
          koffi.decode(koffi.decode(adapter, 'void *') as bigint, 2 * 8, 'void *') as bigint,
          releaseProto,
          adapter,
        );
      }
    }
  } finally {
    const factoryVtable = koffi.decode(factory, 'void *') as bigint;
    koffi.call(koffi.decode(factoryVtable, 2 * 8, 'void *') as bigint, releaseProto, factory);
  }
  return adapters;
}
