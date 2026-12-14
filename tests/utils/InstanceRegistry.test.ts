import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('utils/InstanceRegistry', () => {
  let stateDir: string;

  beforeEach(async () => {
    vi.resetModules();
    stateDir = await mkdtemp(join(tmpdir(), 'jshook-state-'));
    process.env.JSHOOK_STATE_DIR = stateDir;
  });

  afterEach(async () => {
    const { unregisterServerInstance } = await import('@utils/InstanceRegistry');
    await unregisterServerInstance();
    delete process.env.JSHOOK_STATE_DIR;
    vi.unstubAllEnvs();
    await rm(stateDir, { recursive: true, force: true });
  });

  it('registers and explicitly unregisters the current server process', async () => {
    vi.doMock('@src/constants', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@src/constants')>()),
      JSHOOK_INSTANCE_WARN_AT: 99,
      JSHOOK_MAX_INSTANCES: 0,
    }));
    const { listLiveInstances, registerServerInstance, unregisterServerInstance } =
      await import('@utils/InstanceRegistry');

    const result = await registerServerInstance({ transport: 'stdio', profile: 'workflow' });
    expect(result).toMatchObject({ liveCount: 1, warned: false, blocked: false });
    expect(result.self).toMatchObject({
      pid: process.pid,
      transport: 'stdio',
      profile: 'workflow',
    });
    expect(await listLiveInstances(process.pid)).toEqual([]);

    await unregisterServerInstance();
  });

  it('reuses one exit listener across repeated registration and releases it on unregister', async () => {
    vi.doMock('@src/constants', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@src/constants')>()),
      JSHOOK_INSTANCE_WARN_AT: 99,
      JSHOOK_MAX_INSTANCES: 0,
    }));
    const { registerServerInstance, unregisterServerInstance } =
      await import('@utils/InstanceRegistry');
    const baseline = process.listenerCount('exit');
    for (let index = 0; index < 12; index += 1) await registerServerInstance();
    expect(process.listenerCount('exit')).toBe(baseline + 1);
    await unregisterServerInstance();
    expect(process.listenerCount('exit')).toBe(baseline);
    await unregisterServerInstance();
    expect(process.listenerCount('exit')).toBe(baseline);
    await registerServerInstance();
    expect(process.listenerCount('exit')).toBe(baseline + 1);
    await unregisterServerInstance();
    expect(process.listenerCount('exit')).toBe(baseline);
  });

  it('cleans the registered record paths after the configured state directory changes', async () => {
    vi.doMock('@src/constants', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@src/constants')>()),
      JSHOOK_INSTANCE_WARN_AT: 99,
      JSHOOK_MAX_INSTANCES: 0,
    }));
    const { registerServerInstance, unregisterServerInstance } =
      await import('@utils/InstanceRegistry');
    const baseline = process.listenerCount('exit');
    await registerServerInstance();
    const originalPath = join(stateDir, 'instances', process.pid + '.json');
    expect(JSON.parse(await readFile(originalPath, 'utf8')).pid).toBe(process.pid);
    const secondDir = join(stateDir, 'second');
    process.env.JSHOOK_STATE_DIR = secondDir;
    await registerServerInstance();
    const secondPath = join(secondDir, 'instances', process.pid + '.json');
    expect(JSON.parse(await readFile(secondPath, 'utf8')).pid).toBe(process.pid);
    expect(process.listenerCount('exit')).toBe(baseline + 1);
    await unregisterServerInstance();
    await expect(readFile(originalPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(secondPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(process.listenerCount('exit')).toBe(baseline);
  });

  it('reaps malformed and stale records', async () => {
    vi.doMock('@src/constants', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@src/constants')>()),
      JSHOOK_INSTANCE_WARN_AT: 99,
      JSHOOK_MAX_INSTANCES: 0,
    }));
    const { getStateDir } = await import('@server/persistence/RuntimeSnapshotScheduler');
    const dir = join(getStateDir(), 'instances');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'broken.json'), '{not-json', 'utf8');
    const deadPid = 2_147_483_646;
    await writeFile(
      join(dir, `${deadPid}.json`),
      JSON.stringify({
        pid: deadPid,
        ppid: 1,
        startedAt: new Date().toISOString(),
        transport: 'stdio',
        profile: 'search',
        argv0: 'dead',
      }),
      'utf8',
    );

    const { listLiveInstances } = await import('@utils/InstanceRegistry');
    expect(await listLiveInstances(process.pid)).toEqual([]);
  });

  it('warns at the configured live-process threshold', async () => {
    vi.doMock('@src/constants', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@src/constants')>()),
      JSHOOK_INSTANCE_WARN_AT: 1,
      JSHOOK_MAX_INSTANCES: 0,
    }));
    const { registerServerInstance, unregisterServerInstance } =
      await import('@utils/InstanceRegistry');

    const result = await registerServerInstance();
    expect(result.warned).toBe(true);
    await unregisterServerInstance();
  });

  it('blocks before registration when the hard instance cap would be exceeded', async () => {
    vi.doMock('@src/constants', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@src/constants')>()),
      JSHOOK_INSTANCE_WARN_AT: 99,
      JSHOOK_MAX_INSTANCES: 1,
    }));
    const { getStateDir } = await import('@server/persistence/RuntimeSnapshotScheduler');
    const dir = join(getStateDir(), 'instances');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, `${process.ppid}.json`),
      JSON.stringify({
        pid: process.ppid,
        ppid: 1,
        startedAt: new Date().toISOString(),
        transport: 'stdio',
        profile: 'full',
        argv0: 'peer',
      }),
      'utf8',
    );

    const { registerServerInstance } = await import('@utils/InstanceRegistry');
    await expect(registerServerInstance()).rejects.toThrow(/instance limit reached/);
  });
});
