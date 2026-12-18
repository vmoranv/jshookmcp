import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const children: ReturnType<typeof spawn>[] = [];
const tempDirs: string[] = [];

function waitForClose(
  child: ReturnType<typeof spawn>,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

function waitForReady(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('close', onClose);
    };
    const onMessage = (message: unknown) => {
      if (message !== 'ready') return;
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Child exited before installing its exit handler'));
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Child did not report readiness'));
    }, 5_000);
    child.on('message', onMessage);
    child.once('error', onError);
    child.once('close', onClose);
  });
}

afterEach(() => {
  for (const child of children.splice(0)) {
    if (!child.killed) child.kill();
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// These tests establish Node's process boundary, not driver or callback recovery.
describe('Node process exit boundary', () => {
  it('runs synchronous exit cleanup in a real child process', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jshook-exit-'));
    tempDirs.push(dir);
    const marker = join(dir, 'marker');
    const script = [
      "const fs = require('node:fs');",
      "process.on('exit', () => fs.writeFileSync('marker', 'exit'));",
      'process.exit(0);',
    ].join('\n');
    const child = spawn(process.execPath, ['-e', script], {
      stdio: 'ignore',
      windowsHide: true,
      cwd: dir,
    });
    children.push(child);
    const result = await waitForClose(child);
    expect(result).toEqual({ code: 0, signal: null });
    expect(readFileSync(marker, 'utf8')).toBe('exit');
  }, 10_000);

  it('documents that hard termination bypasses synchronous cleanup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jshook-hard-exit-'));
    tempDirs.push(dir);
    const marker = join(dir, 'marker');
    const script = [
      "const fs = require('node:fs');",
      "process.on('exit', () => fs.writeFileSync('marker', 'exit'));",
      "process.send('ready');",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const child = spawn(process.execPath, ['-e', script], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
      cwd: dir,
    });
    children.push(child);
    const closed = waitForClose(child);
    await waitForReady(child);
    expect(child.kill('SIGKILL')).toBe(true);
    const result = await closed;
    expect(result.code).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
  }, 10_000);
});
