import { afterEach, describe, expect, it, vi } from 'vitest';
import { startArtifactRetentionScheduler } from '@utils/artifactRetention';

describe('artifactRetention interval overflow clamp', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('clamps cleanupIntervalMinutes exceeding 32-bit ms limit to 2147483647ms', () => {
    vi.stubEnv('MCP_ARTIFACT_RETENTION_DAYS', '7');
    vi.stubEnv('MCP_ARTIFACT_CLEANUP_INTERVAL_MINUTES', '60000');

    const unrefSpy = vi.fn();
    const fakeTimer = { unref: unrefSpy } as unknown as ReturnType<typeof setInterval>;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(fakeTimer);
    const clearIntervalSpy = vi
      .spyOn(globalThis, 'clearInterval')
      .mockImplementation(() => undefined);

    const stop = startArtifactRetentionScheduler();
    expect(stop).not.toBeNull();
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy.mock.calls.at(0)?.at(1)).toBe(2_147_483_647);
    expect(unrefSpy).toHaveBeenCalledTimes(1);

    stop?.();
    expect(clearIntervalSpy).toHaveBeenCalledWith(fakeTimer);
  });
});
