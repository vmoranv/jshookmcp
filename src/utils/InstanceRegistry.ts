/** Tracks live jshook server processes to make stdio process pile-ups visible and controllable. */
import { unlinkSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { JSHOOK_INSTANCE_WARN_AT, JSHOOK_MAX_INSTANCES } from '@src/constants';
import { getStateDir } from '@utils/stateDir';
import { logger } from '@utils/logger';
import { readEnvString } from '@src/config/environment';

export interface InstanceRecord {
  pid: number;
  ppid: number;
  startedAt: string;
  transport: string;
  profile: string;
  argv0: string;
}

export interface InstanceRegistrationResult {
  self: InstanceRecord;
  livePeers: InstanceRecord[];
  liveCount: number;
  warned: boolean;
  blocked: boolean;
}

function instancesDir(): string {
  return resolve(getStateDir(), 'instances');
}

function recordPath(pid: number): string {
  return resolve(instancesDir(), `${pid}.json`);
}

const registrationLockPath = () => resolve(instancesDir(), '.register-lock');

const exitCleanupPaths = new Map<number, Set<string>>();

function cleanupInstanceRecordsOnExit(): void {
  for (const paths of exitCleanupPaths.values()) {
    for (const path of paths) {
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- only recordPath() values are registered for exit cleanup.
        unlinkSync(path);
      } catch {
        // Explicit shutdown may already have removed the record.
      }
    }
  }
  exitCleanupPaths.clear();
}

function registerExitCleanup(pid: number, path: string): void {
  if (exitCleanupPaths.size === 0) process.once('exit', cleanupInstanceRecordsOnExit);
  const paths = exitCleanupPaths.get(pid) ?? new Set<string>();
  paths.add(path);
  exitCleanupPaths.set(pid, paths);
}

/** Acquire-wait ceiling for the registration lock (ops-adjustable, tests shrink it). */
function registrationLockTimeoutMs(): number {
  const raw = Number(readEnvString('JSHOOK_REGISTRATION_LOCK_TIMEOUT_MS', '5000'));
  return Number.isFinite(raw) && raw > 0 ? raw : 5_000;
}

async function withRegistrationLock<T>(
  callback: (lockAcquired: boolean) => Promise<T>,
): Promise<T> {
  await mkdir(instancesDir(), { recursive: true });
  const deadline = Date.now() + registrationLockTimeoutMs();

  while (true) {
    try {
      await mkdir(registrationLockPath());
      break;
    } catch (error) {
      if (!(
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'EEXIST'
      )) {
        // Best-effort telemetry: an inaccessible lock dir (EACCES/ENOSPC/EROFS,
        // or a file occupying the path) must not abort server startup.
        logger.warn(
          `[instances] instance registration lock unavailable (${
            error instanceof Error ? error.message : String(error)
          }) — registering without it`,
        );
        return await callback(false);
      }

      try {
        const lockInfo = await stat(registrationLockPath());
        if (Date.now() - lockInfo.mtimeMs > 30_000) {
          // Stale takeover must be atomic: two waiters can both observe the
          // same stale lock, and a plain rm would let the slower waiter
          // delete the lock the faster one just re-created (double
          // ownership). rename() only succeeds for exactly one waiter; the
          // losers get ENOENT and re-enter the acquire loop.
          const stalePath = `${registrationLockPath()}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          try {
            await rename(registrationLockPath(), stalePath);
            await rm(stalePath, { recursive: true, force: true }).catch(() => {});
            continue;
          } catch (renameError) {
            const code =
              typeof renameError === 'object' && renameError !== null && 'code' in renameError
                ? renameError.code
                : undefined;
            // ENOENT: another waiter won the takeover — retry immediately.
            // Anything else (EPERM/EBUSY while a scanner holds the dir on
            // Windows) must fall through to the deadline check + delay so this
            // loop cannot spin forever without reaching the fail-open timeout.
            if (code === 'ENOENT') continue;
          }
        }
      } catch {
        // The lock was released between mkdir and stat; retry immediately.
      }

      if (Date.now() >= deadline) {
        // Fail open: registration is best-effort telemetry, and a held-up
        // lock (crashed holder inside the rename window, AV scanner holding
        // the dir on Windows) must not stop the server from booting. Run
        // unlocked and say so loudly.
        logger.warn(
          '[instances] timed out waiting for the instance registration lock — registering without it',
        );
        return await callback(false);
      }
      await delay(25);
    }
  }

  try {
    return await callback(true);
  } finally {
    // Best-effort release: on Windows a concurrent scanner can hold the dir
    // (EBUSY/EPERM). Swallowing this leaves the lock to the 30s stale
    // reaper instead of failing a registration that already succeeded.
    await rm(registrationLockPath(), { recursive: true, force: true }).catch(() => {});
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'EPERM'
    );
  }
}

async function readRecord(filePath: string): Promise<InstanceRecord | null> {
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8')) as Partial<InstanceRecord>;
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid)) return null;
    return {
      pid: parsed.pid,
      ppid: typeof parsed.ppid === 'number' ? parsed.ppid : 0,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      transport: typeof parsed.transport === 'string' ? parsed.transport : 'unknown',
      profile: typeof parsed.profile === 'string' ? parsed.profile : 'unknown',
      argv0: typeof parsed.argv0 === 'string' ? parsed.argv0 : '',
    };
  } catch {
    return null;
  }
}

export async function listLiveInstances(selfPid = process.pid): Promise<InstanceRecord[]> {
  const dir = instancesDir();
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }

  const jsonNames = names.filter((name) => name.endsWith('.json'));
  if (jsonNames.length === 0) return [];

  const records = await Promise.all(
    jsonNames.map(async (name): Promise<InstanceRecord | null> => {
      const filePath = resolve(dir, name);
      const record = await readRecord(filePath);
      if (!record) {
        await unlink(filePath).catch(() => undefined);
        return null;
      }
      if (record.pid === selfPid) return null;
      if (!isProcessAlive(record.pid)) {
        await unlink(filePath).catch(() => undefined);
        return null;
      }
      return record;
    }),
  );

  return records.filter((record): record is InstanceRecord => record !== null);
}

function formatRssMb(): string {
  return `${(process.memoryUsage().rss / (1024 * 1024)).toFixed(0)}MB`;
}

export async function registerServerInstance(options?: {
  transport?: string;
  profile?: string;
}): Promise<InstanceRegistrationResult> {
  const self: InstanceRecord = {
    pid: process.pid,
    ppid: process.ppid,
    startedAt: new Date().toISOString(),
    transport: options?.transport ?? readEnvString('MCP_TRANSPORT', 'stdio', { trim: true }),
    profile: options?.profile ?? readEnvString('MCP_TOOL_PROFILE', 'search', { trim: true }),
    argv0: process.argv[1] ?? process.argv0 ?? 'jshook',
  };
  return withRegistrationLock(async (lockAcquired) => {
    const peers = await listLiveInstances(self.pid);
    const liveCount = peers.length + 1;

    if (JSHOOK_MAX_INSTANCES > 0 && liveCount > JSHOOK_MAX_INSTANCES) {
      const peerSummary = peers
        .map((peer) => `${peer.pid}(${peer.profile}/${peer.transport})`)
        .join(', ');
      throw new Error(
        `jshook instance limit reached: ${liveCount} > JSHOOK_MAX_INSTANCES=${JSHOOK_MAX_INSTANCES}. ` +
          `Live peers: ${peerSummary || '(none)'}. Stop unused MCP hosts, raise the limit, or share one ` +
          `HTTP server across clients.`,
      );
    }

    try {
      await mkdir(instancesDir(), { recursive: true });
      await writeFile(recordPath(self.pid), JSON.stringify(self, null, 2), 'utf8');
    } catch (error) {
      logger.warn(
        `[instance] failed to write instance record: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // When the registration lock is held exclusively, no concurrent writer can
    // slip in between the pre-check and writeFile, so skip the redundant second
    // directory scan. Only re-check on the unlocked fail-open path to close the
    // TOCTOU race window and roll back our record when the cap is exceeded.
    const postPeers = lockAcquired ? peers : await listLiveInstances(self.pid);
    const postLiveCount = postPeers.length + 1;
    if (!lockAcquired && JSHOOK_MAX_INSTANCES > 0 && postLiveCount > JSHOOK_MAX_INSTANCES) {
      await unregisterServerInstance(self.pid).catch(() => undefined);
      const peerSummary = postPeers
        .map((peer) => `${peer.pid}(${peer.profile}/${peer.transport})`)
        .join(', ');
      throw new Error(
        `jshook instance limit reached: ${postLiveCount} > JSHOOK_MAX_INSTANCES=${JSHOOK_MAX_INSTANCES}. ` +
          `Live peers: ${peerSummary || '(none)'}. Stop unused MCP hosts, raise the limit, or share one ` +
          `HTTP server across clients.`,
      );
    }

    const warned = postLiveCount >= Math.max(1, JSHOOK_INSTANCE_WARN_AT);
    if (warned) {
      const peerSummary = postPeers
        .map((peer) => `pid=${peer.pid} profile=${peer.profile} transport=${peer.transport}`)
        .join('; ');
      logger.warn(
        `[instance] ${postLiveCount} live jshook processes detected (self pid=${self.pid} rss=${formatRssMb()}). ` +
          `Each stdio MCP host owns a separate process. Peers: ${peerSummary || '(none)'}. ` +
          `Disable unused MCP entries, configure JSHOOK_MAX_INSTANCES, or use one shared HTTP server.`,
      );
    } else {
      logger.info(
        `[instance] registered pid=${self.pid} transport=${self.transport} profile=${self.profile} ` +
          `rss=${formatRssMb()} peers=${postPeers.length}`,
      );
    }

    registerExitCleanup(self.pid, recordPath(self.pid));

    return { self, livePeers: postPeers, liveCount: postLiveCount, warned, blocked: false };
  });
}

export async function unregisterServerInstance(pid = process.pid): Promise<void> {
  const paths = exitCleanupPaths.get(pid) ?? new Set<string>();
  paths.add(recordPath(pid));
  exitCleanupPaths.delete(pid);
  if (exitCleanupPaths.size === 0) process.removeListener('exit', cleanupInstanceRecordsOnExit);
  await Promise.all(
    [...paths].map(async (path) => {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- only recordPath() values are registered for instance cleanup.
      await unlink(path).catch(() => undefined);
    }),
  );
}
