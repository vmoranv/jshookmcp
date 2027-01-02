/** Shared hardware-domain result types. Pure data; no FFI here. */

export interface SmbiosStructure {
  type: number;
  typeName: string;
  handle: number;
  strings: string[];
  fields: Record<string, unknown>;
}

export interface SmbiosTable {
  version: string;
  dmiRevision: number;
  length: number;
  structures: SmbiosStructure[];
  limitations: string[];
}

export interface AcpiTableHeader {
  signature: string;
  length: number;
  revision: number;
  checksum: number;
  oemId: string;
  oemTableId: string;
  oemRevision: number;
  creatorId: string;
  creatorRevision: number;
  checksumValid: boolean;
}

export interface AcpiMcfgSegment {
  baseAddress: string;
  segmentGroup: number;
  startBus: number;
  endBus: number;
}

export interface AcpiTable extends AcpiTableHeader {
  mcfgSegments?: AcpiMcfgSegment[];
  rawHex?: string;
}

// fallow-ignore-next-line unused-type -- wire-shape docs for SetupAPI/USB results
export interface PciDevice {
  instanceId: string;
  description: string;
  friendlyName?: string;
  hardwareIds: string[];
  vendorId?: string;
  deviceId?: string;
  subsystemId?: string;
  revision?: string;
  className?: string;
  classGuid?: string;
  service?: string;
  driverKey?: string;
  bus?: number;
  device?: number;
  function?: number;
  location?: string;
  parentInstanceId?: string;
  problemCode?: number;
  statusFlags?: number;
}

export interface PciConfig {
  bus: number;
  device: number;
  function: number;
  offset: number;
  bytes: string;
  vendorId?: number;
  deviceId?: number;
  command?: number;
  status?: number;
  revisionId?: number;
  progIf?: number;
  subclass?: number;
  classCode?: number;
  headerType?: number;
  bars: PciBar[];
  subsystemVendorId?: number;
  subsystemId?: number;
  capabilityPointer?: number;
  interruptLine?: number;
  interruptPin?: number;
}

export interface PciBar {
  index: number;
  raw: string;
  kind: 'io' | 'memory32' | 'memory64' | 'unknown';
  address: string;
  prefetchable: boolean;
  sizeProbed: boolean;
}

export interface DeviceNode {
  instanceId: string;
  description: string;
  friendlyName?: string;
  className?: string;
  classGuid?: string;
  service?: string;
  enumerator?: string;
  location?: string;
  hardwareIds: string[];
  bus?: number;
  device?: number;
  function?: number;
  parentInstanceId?: string;
  problemCode?: number;
  statusFlags?: number;
  children: string[];
}

// fallow-ignore-next-line unused-type -- wire-shape docs for SetupAPI/USB results
export interface UsbDevice extends DeviceNode {
  vendorId?: string;
  productId?: string;
}

export interface LoadedDriver {
  baseAddress: string;
  baseName: string;
  fileName: string;
}

export interface GpuAdapter {
  index: number;
  description: string;
  vendorId: number;
  deviceId: number;
  subsystemId: number;
  revision: number;
  dedicatedVideoMemory: number;
  dedicatedSystemMemory: number;
  sharedSystemMemory: number;
  luid: string;
  flags: number;
  software: boolean;
}

export interface DiskSmart {
  devicePath: string;
  opened: boolean;
  error?: string;
  device?: {
    vendor: string;
    product: string;
    revision: string;
    serial: string;
    busType: number;
    deviceType: number;
    removableMedia: boolean;
    commandQueueing: boolean;
  };
  predictFailure?: boolean;
  smartSupported?: boolean;
  vendorSpecificHex?: string;
  limitation?: string;
}

export interface PageTableLevel {
  name: 'PML4' | 'PDPT' | 'PD' | 'PT';
  index: number;
  entryAddress: string;
  entry: string;
  present: boolean;
  largePage: boolean;
  writable: boolean;
  user: boolean;
  nx: boolean;
  physicalBase?: string;
}

export interface PageTableWalk {
  virtualAddress: string;
  dirBase: string;
  physicalAddress: string | null;
  pageSize: 4096 | 2097152 | 1073741824 | null;
  levels: PageTableLevel[];
  error?: string;
  limitations: string[];
}

export interface DeviceIoctlResult {
  devicePath: string;
  ioctl: string;
  success: boolean;
  bytesReturned: number;
  outputHex?: string;
  outputBase64?: string;
  error?: string;
  errorCode?: number;
}

export interface EtwTraceResult {
  action: 'sessions' | 'start' | 'stop';
  sessionName?: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  sessions?: string[];
}
