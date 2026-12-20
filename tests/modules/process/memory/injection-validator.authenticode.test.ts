/**
 * Real Windows PowerShell 5.1 Authenticode verification test for InjectionValidator.
 *
 * Exercises the unmocked `powershell.exe` execution path against `kernel32.dll`
 * and a temporary unsigned file on Windows hosts.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const processState = vi.hoisted(() => ({
  executablePath: '',
  name: 'target.exe',
}));

vi.mock('@modules/process/UnifiedProcessManager', () => ({
  UnifiedProcessManager: class {
    async getProcessByPid(pid: number) {
      return {
        pid,
        name: processState.name,
        executablePath: processState.executablePath,
      };
    }

    getPlatform() {
      return process.platform;
    }
  },
}));

import {
  InjectionValidationMode,
  InjectionValidator,
} from '@modules/process/memory/injection-validator';

describe.runIf(process.platform === 'win32')(
  'InjectionValidator Windows PowerShell 5.1 Authenticode integration',
  () => {
    it('verifies Microsoft Authenticode signature on kernel32.dll via powershell.exe', async () => {
      const windowsRoot = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
      const kernel32Path = join(windowsRoot, 'System32', 'kernel32.dll');
      expect(existsSync(kernel32Path)).toBe(true);

      processState.name = 'signed-host.exe';
      processState.executablePath = kernel32Path;

      const validator = new InjectionValidator({
        mode: InjectionValidationMode.STRICT,
        maxShellcodeSize: 1024 * 1024,
        requireHashForDll: false,
      });

      const result = await validator.validateTargetProcess(4242);

      expect(result.valid).toBe(true);
      expect(result.isSigned).toBe(true);
      expect(result.signatureValid).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it('reports isSigned=false for an unsigned binary on disk without PowerShell parser errors', async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'jshook-authenticode-'));
      const unsignedFile = join(tempDir, 'unsigned.dll');
      writeFileSync(unsignedFile, Buffer.from('MZ-not-a-signed-pe-image'));

      try {
        processState.name = 'unsigned-app.exe';
        processState.executablePath = unsignedFile;

        const validator = new InjectionValidator({
          mode: InjectionValidationMode.BALANCED,
          maxShellcodeSize: 1024 * 1024,
          requireHashForDll: false,
        });

        const result = await validator.validateTargetProcess(4343);

        expect(result.valid).toBe(true);
        expect(result.isSigned).toBe(false);
        expect(result.signatureValid).toBe(false);
        expect(result.warnings).toContain('Process is not digitally signed: unsigned-app.exe');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  },
);
