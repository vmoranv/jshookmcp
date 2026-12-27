import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { EtwTraceResult } from '@modules/hardware/types';

const execFileAsync = promisify(execFile);
const LOGMAN = 'C:\\Windows\\System32\\logman.exe';
const SESSION_NAME = /^[A-Za-z0-9_.-]{1,64}$/u;
const PROVIDER = /^(\{[0-9A-Fa-f-]{36}\}|[A-Za-z0-9_.-]{1,128})$/u;

export interface EtwRequest {
  action: 'sessions' | 'start' | 'stop';
  sessionName?: string;
  provider?: string;
  outputPath?: string;
}

function validateRequest(request: EtwRequest): void {
  if (request.action === 'sessions') return;
  if (!request.sessionName || !SESSION_NAME.test(request.sessionName)) {
    throw new Error('sessionName must match [A-Za-z0-9_.-]{1,64}');
  }
  if (request.action === 'start') {
    if (!request.provider || !PROVIDER.test(request.provider)) {
      throw new Error('provider must be an ETW provider GUID or a simple provider name');
    }
    if (!request.outputPath || request.outputPath.trim().length === 0) {
      throw new Error('outputPath is required when action=start');
    }
  }
}

function decodeConsole(buffer: Buffer): string {
  try {
    return new TextDecoder('gbk').decode(buffer);
  } catch {
    return buffer.toString('utf8');
  }
}

function parseSessions(stdout: string): string[] {
  const names = new Set<string>();
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^\s*([A-Za-z0-9_.-]{1,64})\s{2,}/u.exec(line);
    if (match?.[1]) names.add(match[1]);
  }
  return [...names];
}

/** List, start, or stop an ETW trace session with logman (no shell). */
export async function controlEtwTrace(request: EtwRequest): Promise<EtwTraceResult> {
  validateRequest(request);
  const args =
    request.action === 'sessions'
      ? ['query', '-ets']
      : request.action === 'start'
        ? [
            'start',
            request.sessionName ?? '',
            '-p',
            request.provider ?? '',
            '-o',
            request.outputPath ?? '',
            '-ets',
          ]
        : ['stop', request.sessionName ?? '', '-ets'];
  try {
    const result = (await execFileAsync(LOGMAN, args, {
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      encoding: 'buffer',
    })) as unknown as { stdout: Buffer; stderr: Buffer };
    const stdout = decodeConsole(result.stdout);
    const stderr = decodeConsole(result.stderr);
    return {
      action: request.action,
      ...(request.sessionName ? { sessionName: request.sessionName } : {}),
      exitCode: 0,
      stdout,
      stderr,
      ...(request.action === 'sessions' ? { sessions: parseSessions(stdout) } : {}),
    };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      action: request.action,
      ...(request.sessionName ? { sessionName: request.sessionName } : {}),
      exitCode: typeof failure.code === 'number' ? failure.code : 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? failure.message ?? String(error),
      ...(request.action === 'sessions' ? { sessions: parseSessions(failure.stdout ?? '') } : {}),
    };
  }
}
