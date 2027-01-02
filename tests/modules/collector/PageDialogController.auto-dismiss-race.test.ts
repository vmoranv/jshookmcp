import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { Page } from 'rebrowser-puppeteer-core';
import type { CodeCollector } from '@modules/collector/CodeCollector';
import { PageDialogController } from '@modules/collector/PageDialogController';

describe('PageDialogController auto-dismiss suspension during explicit dialog handling', () => {
  it('suspends persistent auto-dismiss while awaiting an explicit accept and restores it afterwards', async () => {
    const emitter = new EventEmitter();
    const page = emitter as unknown as Page;
    const collector = {
      getActivePage: async () => page,
    } as unknown as CodeCollector;
    const controller = new PageDialogController(collector);

    await controller.handleDialog({ dismissAll: true });

    const accept = vi.fn(async () => undefined);
    const dismiss = vi.fn(async () => undefined);
    const explicitPromise = controller.handleDialog({
      dismissAll: false,
      accept: true,
      promptText: 'secret',
    });

    await Promise.resolve();
    emitter.emit('dialog', {
      type: () => 'prompt',
      message: () => 'Enter value',
      accept,
      dismiss,
    });

    const outcome = await explicitPromise;
    expect(outcome.handled).toBe(true);
    expect(accept).toHaveBeenCalledWith('secret');
    expect(dismiss).not.toHaveBeenCalled();

    // After explicit wait completes, persistent auto-dismiss must be active again
    const laterDismiss = vi.fn(async () => undefined);
    emitter.emit('dialog', {
      type: () => 'alert',
      message: () => 'Later alert',
      accept: vi.fn(async () => undefined),
      dismiss: laterDismiss,
    });
    expect(laterDismiss).toHaveBeenCalledTimes(1);
  });
});
