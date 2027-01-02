import { describe, expect, it, vi } from 'vitest';
import type { CodeCollector } from '@modules/collector/CodeCollector';
import type { DebuggerManager } from '@modules/debugger/DebuggerManager';
import { RuntimeInspector } from '@modules/debugger/RuntimeInspector';

describe('RuntimeInspector shared DebuggerManager CDP session', () => {
  it('reuses DebuggerManager CDPSession for scope inspection and does not detach it on disable()', async () => {
    const sharedSend = vi.fn(async (method: string) => {
      if (method === 'Runtime.getProperties') {
        return {
          result: [{ name: 'secret', value: { type: 'string', value: 'token-123' } }],
        };
      }
      return {};
    });
    const sharedDetach = vi.fn(async () => undefined);
    const sharedSession = { send: sharedSend, detach: sharedDetach };

    const createCDPSession = vi.fn();
    const collector = {
      getActivePage: vi.fn(async () => ({ createCDPSession })),
    } as unknown as CodeCollector;

    const debuggerManager = {
      isSessionConnected: () => true,
      getCDPSession: () => sharedSession,
      getPausedState: () => ({
        callFrames: [
          {
            callFrameId: 'frame-1',
            functionName: 'main',
            location: { scriptId: '1', lineNumber: 1 },
            scopeChain: [{ type: 'local', object: { objectId: 'obj-1', type: 'object' } }],
          },
        ],
      }),
    } as unknown as DebuggerManager;

    const inspector = new RuntimeInspector(collector, debuggerManager);
    await inspector.init();
    expect(createCDPSession).not.toHaveBeenCalled();

    const scopes = await inspector.getScopeVariables('frame-1');
    expect(scopes.at(0)?.variables.at(0)?.name).toBe('secret');
    expect(sharedSend).toHaveBeenCalledWith(
      'Runtime.getProperties',
      expect.objectContaining({ objectId: 'obj-1' }),
    );

    await inspector.disable();
    expect(sharedSend.mock.calls.map((call) => call.at(0))).not.toContain('Runtime.disable');
    expect(sharedDetach).not.toHaveBeenCalled();
  });
});
