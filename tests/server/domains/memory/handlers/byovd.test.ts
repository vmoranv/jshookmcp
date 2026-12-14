import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallbackRestorePoint } from '@native/byovd';
import type { ByovdHandlers } from '@server/domains/memory/handlers/byovd';
import { R, type ToolResponse } from '@server/domains/shared/ResponseBuilder';

const native = vi.hoisted(() => ({
  create: vi.fn(),
  driver: {
    isActive: vi.fn(),
    unloadDriver: vi.fn(),
  },
}));
vi.mock('@native/byovd', () => ({
  byovdManager: native.driver,
  KernelCallbackManager: { createForByovd: native.create },
}));

interface Result {
  success: boolean;
  error?: string;
  restoreError?: string;
  restoreId?: string;
  restoredCount?: number;
}

function createOwner() {
  const restorePoint: CallbackRestorePoint = {
    timestamp: 1,
    entries: [
      {
        originalValue: 0xfffff80000b00000n,
        entry: {
          arrayName: 'test-callbacks',
          index: 0,
          entryAddress: 0xfffff80000100000n,
          callbackPtrAddress: 0xfffff80000100028n,
          callbackFunction: 0xfffff80000b00000n,
          driverDescription: 'test-driver',
          isAntiCheat: true,
          isProtected: false,
        },
      },
    ],
  };
  return {
    restorePoint,
    manager: {
      resolveArrays: vi.fn().mockResolvedValue(1),
      disableCallbacks: vi.fn().mockResolvedValue(restorePoint),
      getActiveRestorePoint: vi.fn().mockReturnValue(restorePoint),
      restoreCallbacks: vi.fn().mockResolvedValue(undefined),
    },
  };
}

describe('BYOVD callback ownership', () => {
  let handlers: ByovdHandlers;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    native.driver.isActive.mockReturnValue(true);
    native.driver.unloadDriver.mockResolvedValue({ success: true });
    const module = await import('@server/domains/memory/handlers/byovd');
    handlers = new module.ByovdHandlers();
  });

  async function invoke(args: Record<string, unknown>): Promise<Result> {
    return R.parse<Result>((await handlers.handleByovd(args)) as ToolResponse);
  }

  it('restores through the original manager and consumes the id after success', async () => {
    const owner = createOwner();
    native.create.mockResolvedValue(owner.manager);
    const disabled = await invoke({ action: 'disable_callbacks' });
    const restored = await invoke({ action: 'restore_callbacks', restoreId: disabled.restoreId });
    expect(restored).toMatchObject({ success: true, restoredCount: 1 });
    expect(owner.manager.restoreCallbacks).toHaveBeenCalledWith(owner.restorePoint);
    expect(native.create).toHaveBeenCalledTimes(1);
    const repeated = await invoke({ action: 'restore_callbacks', restoreId: disabled.restoreId });
    expect(repeated).toMatchObject({ success: false, error: expect.stringContaining('not found') });
    expect(owner.manager.restoreCallbacks).toHaveBeenCalledTimes(1);
  });

  it('retains the same owner and id after a restore failure', async () => {
    const owner = createOwner();
    native.create.mockResolvedValue(owner.manager);
    const disabled = await invoke({ action: 'disable_callbacks' });
    owner.manager.restoreCallbacks.mockRejectedValueOnce(new Error('temporary failure'));
    expect(
      await invoke({ action: 'restore_callbacks', restoreId: disabled.restoreId }),
    ).toMatchObject({ success: false, error: expect.stringContaining('temporary failure') });
    expect(
      await invoke({ action: 'restore_callbacks', restoreId: disabled.restoreId }),
    ).toMatchObject({ success: true });
    expect(native.create).toHaveBeenCalledTimes(1);
  });

  it('rolls back a partially failed disable through its owner', async () => {
    const owner = createOwner();
    native.create.mockResolvedValue(owner.manager);
    owner.manager.disableCallbacks.mockRejectedValueOnce(new Error('partial disable'));
    const failed = await invoke({ action: 'disable_callbacks' });
    expect(failed).toMatchObject({
      success: false,
      error: expect.stringContaining('partial disable'),
    });
    expect(owner.manager.restoreCallbacks).toHaveBeenCalledWith(owner.restorePoint);
    expect(failed.restoreId).toBeUndefined();
  });

  it('returns a retryable restore id when partial disable rollback fails', async () => {
    const owner = createOwner();
    native.create.mockResolvedValue(owner.manager);
    owner.manager.disableCallbacks.mockRejectedValueOnce(new Error('partial disable'));
    owner.manager.restoreCallbacks.mockRejectedValueOnce(new Error('rollback failed'));
    const failed = await invoke({ action: 'disable_callbacks' });
    expect(failed).toMatchObject({
      success: false,
      restoreId: expect.any(String),
      restoreError: expect.stringContaining('rollback failed'),
    });
    expect(
      await invoke({ action: 'restore_callbacks', restoreId: failed.restoreId }),
    ).toMatchObject({ success: true });
    expect(native.create).toHaveBeenCalledTimes(1);
  });

  it('restores all owners before unloading the driver', async () => {
    const first = createOwner();
    const second = createOwner();
    native.create.mockResolvedValueOnce(first.manager).mockResolvedValueOnce(second.manager);
    await invoke({ action: 'disable_callbacks' });
    await invoke({ action: 'disable_callbacks' });
    const order: string[] = [];
    first.manager.restoreCallbacks.mockImplementation(async () => {
      order.push('first');
    });
    second.manager.restoreCallbacks.mockImplementation(async () => {
      order.push('second');
    });
    native.driver.unloadDriver.mockImplementation(async () => {
      order.push('unload');
      return { success: true };
    });
    expect(await invoke({ action: 'unload' })).toMatchObject({ success: true });
    expect(order).toEqual(['first', 'second', 'unload']);
  });

  it('keeps the driver loaded if callback restoration fails before unload', async () => {
    const owner = createOwner();
    native.create.mockResolvedValue(owner.manager);
    const disabled = await invoke({ action: 'disable_callbacks' });
    owner.manager.restoreCallbacks.mockRejectedValueOnce(new Error('restore failed'));
    expect(await invoke({ action: 'unload' })).toMatchObject({ success: false });
    expect(native.driver.unloadDriver).not.toHaveBeenCalled();
    expect(
      await invoke({ action: 'restore_callbacks', restoreId: disabled.restoreId }),
    ).toMatchObject({ success: true });
    expect(await invoke({ action: 'unload' })).toMatchObject({ success: true });
  });

  it('exposes the BYOVD scan response through its registered handler method', async () => {
    expect(await handlers.handleByovdScan({})).toBeDefined();
  });

  it('waits for an in-flight disable before restoring and unloading', async () => {
    const owner = createOwner();
    native.create.mockResolvedValue(owner.manager);
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    owner.manager.disableCallbacks.mockImplementationOnce(async () => {
      started();
      await blocked;
      return owner.restorePoint;
    });
    const disabled = invoke({ action: 'disable_callbacks' });
    await waiting;
    const unloaded = invoke({ action: 'unload' });
    await Promise.resolve();
    expect(native.driver.unloadDriver).not.toHaveBeenCalled();
    release();
    await disabled;
    expect(await unloaded).toMatchObject({ success: true });
    expect(owner.manager.restoreCallbacks).toHaveBeenCalledWith(owner.restorePoint);
  });
});
