import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('OPT-01 startup fast-path and redundant IO elimination', () => {
  const originalArgv = process.argv;
  let tmpDir: string | undefined;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(async () => {
    process.argv = originalArgv;
    delete process.env.JSHOOK_STATE_DIR;
    delete process.env.JSHOOK_REGISTRATION_LOCK_TIMEOUT_MS;
    vi.doUnmock('@server/MCPServer');
    vi.doUnmock('@src/config/env-bootstrap');
    vi.doUnmock('node:fs');
    vi.doUnmock('node:fs/promises');
    vi.doUnmock('@src/constants');
    vi.restoreAllMocks();
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      tmpDir = undefined;
    }
  });

  it('short-circuits --version in src/index.ts without importing MCPServer or env-bootstrap', async () => {
    process.argv = ['node', 'dist/index.mjs', '--version'];
    const mcpServerLoaded = vi.fn();
    const envBootstrapLoaded = vi.fn();

    vi.doMock('@server/MCPServer', () => {
      mcpServerLoaded();
      return { MCPServer: vi.fn() };
    });
    vi.doMock('@src/config/env-bootstrap', () => {
      envBootstrapLoaded();
      return { bootstrapRuntimeEnv: vi.fn() };
    });

    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    const mod = await import('@src/index');
    // Allow top-level void main() microtask to finish, then invoke explicitly as well.
    await mod.main();

    expect(writeSpy).toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(mcpServerLoaded).not.toHaveBeenCalled();
    expect(envBootstrapLoaded).not.toHaveBeenCalled();
  });

  it('loads skills asynchronously without calling sync readdirSync or existsSync', async () => {
    const fsActual = await vi.importActual<typeof import('node:fs')>('node:fs');
    const existsSpy = vi.fn(fsActual.existsSync);
    const readdirSyncSpy = vi.fn(fsActual.readdirSync);
    vi.doMock('node:fs', () => ({
      ...fsActual,
      existsSync: existsSpy,
      readdirSync: readdirSyncSpy,
    }));

    const { loadJshookSkillsWithSource } = await import('@server/skills/skills-extension');
    // Clear any one-time module-load bootstrap probes so we measure the call itself.
    existsSpy.mockClear();
    readdirSyncSpy.mockClear();

    const loaded = await loadJshookSkillsWithSource();

    expect(loaded).not.toBeNull();
    expect(loaded!.catalog.entries.length).toBeGreaterThan(0);
    expect(existsSpy).not.toHaveBeenCalled();
    expect(readdirSyncSpy).not.toHaveBeenCalled();
  });

  it('scans instance directory only once when registration lock is acquired', async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'opt01-registry-'));
    process.env.JSHOOK_STATE_DIR = tmpDir;

    const fsPromises = await import('node:fs/promises');
    const readdirSpy = vi.fn(fsPromises.readdir);
    vi.doMock('node:fs/promises', () => ({
      ...fsPromises,
      readdir: readdirSpy,
    }));
    vi.doMock('@src/constants', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@src/constants')>()),
      JSHOOK_INSTANCE_WARN_AT: 99,
      JSHOOK_MAX_INSTANCES: 0,
    }));

    const { registerServerInstance, unregisterServerInstance } =
      await import('@utils/InstanceRegistry');
    await registerServerInstance({ transport: 'stdio', profile: 'search' });
    expect(readdirSpy).toHaveBeenCalledTimes(1);
    await unregisterServerInstance();
  });

  it('still performs post-write re-check when registration runs unlocked (fail-open)', async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'opt01-registry-unlocked-'));
    process.env.JSHOOK_STATE_DIR = tmpDir;
    process.env.JSHOOK_REGISTRATION_LOCK_TIMEOUT_MS = '1';

    await mkdir(join(tmpDir, 'instances', '.register-lock'), { recursive: true });

    const fsPromises = await import('node:fs/promises');
    const readdirSpy = vi.fn(fsPromises.readdir);
    vi.doMock('node:fs/promises', () => ({
      ...fsPromises,
      readdir: readdirSpy,
    }));
    vi.doMock('@src/constants', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@src/constants')>()),
      JSHOOK_INSTANCE_WARN_AT: 99,
      JSHOOK_MAX_INSTANCES: 0,
    }));

    const { registerServerInstance, unregisterServerInstance } =
      await import('@utils/InstanceRegistry');
    await registerServerInstance({ transport: 'stdio', profile: 'search' });
    expect(readdirSpy).toHaveBeenCalledTimes(2);
    await unregisterServerInstance();
  });
});
