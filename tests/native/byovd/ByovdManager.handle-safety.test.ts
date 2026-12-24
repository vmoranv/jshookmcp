import { describe, expect, it, vi } from 'vitest';

const ffiCalls = vi.hoisted(() => ({
  closeServiceHandle: vi.fn(() => 1),
  deleteService: vi.fn(() => 1),
  controlService: vi.fn(() => 1),
  createFileW: vi.fn(() => 0xffff_ffff_ffff_ffffn),
  openSCManager: vi.fn(() => 0x100n),
  createService: vi.fn(() => 0x200n),
  startService: vi.fn(() => 1),
  getLastError: vi.fn(() => 5),
}));

vi.mock('koffi', () => ({
  default: {
    load: vi.fn(() => ({
      func: vi.fn((sig: string) => {
        if (sig.includes('OpenSCManagerA')) return ffiCalls.openSCManager;
        if (sig.includes('CreateServiceA')) return ffiCalls.createService;
        if (sig.includes('StartServiceA')) return ffiCalls.startService;
        if (sig.includes('ControlService')) return ffiCalls.controlService;
        if (sig.includes('DeleteService')) return ffiCalls.deleteService;
        if (sig.includes('CloseServiceHandle')) return ffiCalls.closeServiceHandle;
        if (sig.includes('CreateFileW')) return ffiCalls.createFileW;
        if (sig.includes('GetLastError')) return ffiCalls.getLastError;
        return vi.fn(() => 1);
      }),
      unload: vi.fn(),
    })),
    address: vi.fn((buf: Buffer) => ({ address: buf })),
  },
}));

vi.mock('@src/constants', () => ({
  BYOVD_ENABLED: true,
  BYOVD_MAX_IOCTL_PER_SEC: 100,
  BYOVD_MAX_READ_BYTES: 1024 * 1024,
  BYOVD_MAX_WRITE_BYTES: 64 * 1024,
  BYOVD_PHYSICAL_CHUNK_SIZE: 8,
  BYOVD_SERVICE_START_TIMEOUT_MS: 30000,
  BYOVD_SERVICE_STOP_TIMEOUT_MS: 30000,
}));

vi.mock('@utils/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { ByovdManager } from '@native/byovd/ByovdManager';

describe('ByovdManager synchronous device handle and SCM cleanup', () => {
  it('opens device with FILE_ATTRIBUTE_NORMAL only, rejects 64-bit INVALID_HANDLE_VALUE, and closes SCM handle', async () => {
    ffiCalls.closeServiceHandle.mockClear();
    ffiCalls.createFileW.mockClear();

    const manager = new ByovdManager();
    const doLoad = Reflect.get(manager, 'doLoad') as (driver: unknown) => Promise<{
      success: boolean;
      error?: string;
    }>;

    const res = await doLoad.call(manager, {
      name: 'TestDrv',
      serviceName: 'TestDrvSvc',
      binaryPath: 'C:\\temp\\test.sys',
      devicePath: '\\\\.\\TestDrv',
      sha256: '',
      status: 'available',
      physicalMemory: true,
      capabilities: ['read', 'write'],
      ioctlRead: 0x222000,
      ioctlWrite: 0x222004,
      description: 'unit test driver',
    });

    expect(res.success).toBe(false);
    expect(ffiCalls.createFileW).toHaveBeenCalledTimes(1);
    const flagsArg = ffiCalls.createFileW.mock.calls.at(0)?.at(5);
    expect(flagsArg).toBe(0x80);
    expect(ffiCalls.closeServiceHandle).toHaveBeenCalledWith(0x200n);
    expect(ffiCalls.closeServiceHandle).toHaveBeenCalledWith(0x100n);
  });
});
