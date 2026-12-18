/**
 * Manual map PE parser and disabled execution adapter.
 *
 * The parser is retained for offline inspection. Cross-process mapping and
 * shellcode execution fail closed because the DllMain ABI, loader lifecycle,
 * and thread-hijack trampoline/context restoration are not safely implemented.
 *
 * Security: execution entrypoints always fail with PREREQUISITE.
 *
 * @module ManualMapInjector
 */

import { ToolError } from '@errors/ToolError';
import {
  MZ_MAGIC,
  PE_SIGNATURE,
  E_LFANEW_OFFSET,
  IMAGE_NT_OPTIONAL_HDR64_MAGIC as PE32PLUS_MAGIC,
} from './PEConstants';

// ── Constants ──

const SECTION_HEADER_SIZE = 40;
const PE32PLUS_DATA_DIRECTORIES_OFFSET = 136;
const PE32_DATA_DIRECTORIES_OFFSET = 120;

// ── Type Definitions ──

export interface ManualMapOptions {
  /** Target process ID */
  pid: number;
  /** Path to DLL on disk (to read PE) */
  dllPath: string;
  /** Export name to call as entry point (default: DllMain with DLL_PROCESS_ATTACH + base) */
  entryPoint?: string;
  /** Argument to pass to the entry point */
  entryPointArg?: Buffer;
  /** Zero PE headers after mapping (default: true) */
  wipeHeaders?: boolean;
  /** Add random offset to base address (default: false) */
  randomizeBase?: boolean;
  /** Skip TLS callbacks (default: true — TLS callbacks not implemented yet) */
  skipTlsCallbacks?: boolean;
  /** Use reflective DLL loader (DLL has its own ReflectiveLoader export). When true,
   *  imports and relocations are NOT resolved — the DLL's ReflectiveLoader handles it. */
  reflective?: boolean;
  /** Maximum allocation size in bytes (default: 100MB) */
  maxAllocSize?: number;
}

export interface ManualMapResult {
  /** Base address where the DLL was mapped (hex string) */
  imageBase: string;
  /** Size of the mapped image in bytes */
  imageSize: number;
  /** Entry point address executed (hex string) */
  entryPoint: string;
  /** Thread handle if a remote thread was created */
  threadHandle?: string;
  /** Thread ID if a remote thread was created */
  threadId?: number;
  /** Whether PE headers were wiped */
  headersWiped: boolean;
  /** Injection method used */
  injectionMethod: 'NtCreateThreadEx' | 'CreateRemoteThread' | 'reflective' | 'thread_hijack';
}

export interface ShellcodeInjectResult {
  /** Allocated address in the target */
  address: string;
  /** Thread handle */
  threadHandle: string;
  /** Thread ID */
  threadId: number;
  /** Injection method */
  method: 'NtCreateThreadEx' | 'CreateRemoteThread' | 'thread_hijack';
}

// ── Internal PE Parsing Helpers ──

export interface ParsedPE {
  isPE32Plus: boolean;
  imageBase: bigint;
  entryPointRva: number;
  sizeOfImage: number;
  sizeOfHeaders: number;
  sections: ParsedSection[];
  dataDirectoryRva: (index: number) => number;
}

interface ParsedSection {
  name: string;
  virtualAddress: number;
  virtualSize: number;
  pointerToRawData: number;
  sizeOfRawData: number;
  characteristics: number;
}

export function parsePEFromBuffer(dllBytes: Buffer): ParsedPE {
  // Validate DOS header
  const e_magic = dllBytes.readUInt16LE(0);
  if (e_magic !== MZ_MAGIC) {
    throw new ToolError(
      'VALIDATION',
      `Invalid DOS header: expected 0x5A4D, got 0x${e_magic.toString(16)}`,
    );
  }
  const e_lfanew = dllBytes.readUInt32LE(E_LFANEW_OFFSET);

  // Validate PE signature
  const ntSignature = dllBytes.readUInt32LE(e_lfanew);
  if (ntSignature !== PE_SIGNATURE) {
    throw new ToolError(
      'VALIDATION',
      `Invalid PE signature: expected 0x4550, got 0x${ntSignature.toString(16)}`,
    );
  }

  const fileHeaderOffset = e_lfanew + 4;
  const numberOfSections = dllBytes.readUInt16LE(fileHeaderOffset + 2);
  const sizeOfOptionalHeader = dllBytes.readUInt16LE(fileHeaderOffset + 16);

  const optionalHeaderOffset = e_lfanew + 24;
  const magic = dllBytes.readUInt16LE(optionalHeaderOffset);
  const isPE32Plus = magic === PE32PLUS_MAGIC;

  let imageBase: bigint;
  let entryPointRva: number;
  let sizeOfImage: number;
  let sizeOfHeaders: number;
  let numberOfRvaAndSizes: number;
  let dataDirectoriesOffset: number;

  if (isPE32Plus) {
    imageBase = dllBytes.readBigUInt64LE(optionalHeaderOffset + 24);
    entryPointRva = dllBytes.readUInt32LE(optionalHeaderOffset + 16);
    sizeOfImage = dllBytes.readUInt32LE(optionalHeaderOffset + 56);
    sizeOfHeaders = dllBytes.readUInt32LE(optionalHeaderOffset + 60);
    numberOfRvaAndSizes = dllBytes.readUInt32LE(optionalHeaderOffset + 108);
    dataDirectoriesOffset = PE32PLUS_DATA_DIRECTORIES_OFFSET;
  } else {
    imageBase = BigInt(dllBytes.readUInt32LE(optionalHeaderOffset + 28));
    entryPointRva = dllBytes.readUInt32LE(optionalHeaderOffset + 16);
    sizeOfImage = dllBytes.readUInt32LE(optionalHeaderOffset + 56);
    sizeOfHeaders = dllBytes.readUInt32LE(optionalHeaderOffset + 60);
    numberOfRvaAndSizes = dllBytes.readUInt32LE(optionalHeaderOffset + 92);
    dataDirectoriesOffset = PE32_DATA_DIRECTORIES_OFFSET;
  }

  // Parse sections
  const sectionTableOffset = e_lfanew + 24 + sizeOfOptionalHeader;
  const sections: ParsedSection[] = [];
  for (let i = 0; i < numberOfSections; i++) {
    const offset = sectionTableOffset + i * SECTION_HEADER_SIZE;
    const nameBytes = dllBytes.subarray(offset, offset + 8);
    const name = nameBytes.toString('utf8').split(String.fromCharCode(0))[0]!;
    sections.push({
      name,
      virtualSize: dllBytes.readUInt32LE(offset + 8),
      virtualAddress: dllBytes.readUInt32LE(offset + 12),
      sizeOfRawData: dllBytes.readUInt32LE(offset + 16),
      pointerToRawData: dllBytes.readUInt32LE(offset + 20),
      characteristics: dllBytes.readUInt32LE(offset + 36),
    });
  }

  const dataDirectoryRva = (index: number): number => {
    if (index >= numberOfRvaAndSizes) return 0;
    const off = dataDirectoriesOffset + index * 8;
    if (off + 8 > dllBytes.length) return 0;
    return dllBytes.readUInt32LE(e_lfanew + off);
  };

  return {
    isPE32Plus,
    imageBase,
    entryPointRva,
    sizeOfImage,
    sizeOfHeaders,
    sections,
    dataDirectoryRva,
  };
}

// ── ManualMapInjector ──

function unsupportedManualMapExecution(): ToolError {
  return new ToolError(
    'PREREQUISITE',
    'Manual map execution is unavailable: DllMain ABI and thread-hijack trampoline restoration are not implemented safely.',
  );
}

export class ManualMapInjector {
  async inject(_options: ManualMapOptions): Promise<ManualMapResult> {
    throw unsupportedManualMapExecution();
  }

  async injectFromBuffer(
    _pid: number,
    _dllBytes: Buffer,
    _options: Pick<
      ManualMapOptions,
      'wipeHeaders' | 'reflective' | 'maxAllocSize' | 'randomizeBase' | 'skipTlsCallbacks'
    >,
  ): Promise<ManualMapResult> {
    throw unsupportedManualMapExecution();
  }

  async injectShellcode(_pid: number, _shellcode: Buffer): Promise<ShellcodeInjectResult> {
    throw unsupportedManualMapExecution();
  }

  async injectViaThreadHijack(_pid: number, _shellcode: Buffer): Promise<ShellcodeInjectResult> {
    throw unsupportedManualMapExecution();
  }
}

export const manualMapInjector = new ManualMapInjector();
