import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@alexaltea/capstone-js', () => ({
  default: vi.fn(async () => {
    throw new Error('stub capstone unavailable');
  }),
}));

import { networkAuthorizationSchema } from '@server/domains/shared/authorization-schema';
import { networkAuthorizationSchema as legacyNetworkAuthorizationSchema } from '@server/domains/network/authorization-schema';
import { buildGrpcBody, parseGrpcFrames } from '@server/domains/shared/grpc-raw';
import {
  buildGrpcBody as legacyBuildGrpcBody,
  parseGrpcFrames as legacyParseGrpcFrames,
} from '@server/domains/network/grpc-raw';
import { Disassembler } from '@modules/disasm/CapstoneDisassembler';
import { Disassembler as LegacyDisassembler } from '@server/domains/exploit-dev/utils/disasm';

describe('promoted shared cross-domain helpers (PR-24a)', () => {
  it('re-exports authorization-schema identically from network shim', () => {
    expect(legacyNetworkAuthorizationSchema).toBe(networkAuthorizationSchema);
    expect(networkAuthorizationSchema).toHaveProperty('allowedHosts');
    expect(networkAuthorizationSchema).toHaveProperty('allowPrivateNetwork');
  });

  it('re-exports grpc-raw identically from network shim and round-trips frames', () => {
    expect(legacyBuildGrpcBody).toBe(buildGrpcBody);
    expect(legacyParseGrpcFrames).toBe(parseGrpcFrames);

    const built = buildGrpcBody([{ payloadHex: 'deadbeef' }]);
    const parsed = parseGrpcFrames(built.base64, 'base64');
    expect(parsed.frames).toHaveLength(1);
    expect(parsed.frames[0]?.payloadHex).toBe('deadbeef');
  });

  it('re-exports Disassembler identically from exploit-dev shim and runs fallback disassembly', async () => {
    expect(LegacyDisassembler).toBe(Disassembler);
    const disasm = new Disassembler();
    // 0x90 = nop, 0xc3 = ret (covered by deterministic fallback when WASM is unavailable)
    const instructions = await disasm.disassemble(Buffer.from([0x90, 0xc3]), { arch: 'x64' });
    expect(instructions.map((ins) => ins.mnemonic)).toEqual(['nop', 'ret']);
  });

  it('keeps analysis/shared/ast-utils as a backward-compatible shim to domains/shared/ast-utils', () => {
    const shimPath = resolve(process.cwd(), 'src/server/domains/analysis/shared/ast-utils.ts');
    const shimSource = readFileSync(shimPath, 'utf8').trim();
    expect(shimSource).toBe("export * from '@server/domains/shared/ast-utils';");
  });
});
