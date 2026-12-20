/**
 * Minimal execution surface required by the GDB RSP transport.
 *
 * Kept in the native layer so the wire server does not depend on the
 * native-emulator module's orchestration/session implementation.
 */
export interface GdbEmulatorEngine {
  readRegister(name: string): number;
  /** Exact integer read surface for engines whose registers exceed JS number precision. */
  readRegisterValue?(name: string): bigint;
  writeRegister(name: string, value: number | bigint): void;
  readMemory(address: number, length: number): Uint8Array;
  /** Optional 64-bit address memory read surface preserving >53-bit and TBI-tagged pointers. */
  readMemory64?(address: bigint, length: number): Uint8Array;
  /**
   * Optional memory write. Engines that cannot write memory must omit this;
   * the RSP server then reports writes as unsupported instead of lying with OK.
   */
  writeMemory?(address: number, bytes: Uint8Array): void;
  /** Optional 64-bit address memory write surface preserving >53-bit and TBI-tagged pointers. */
  writeMemory64?(address: bigint, bytes: Uint8Array): void;
}

export interface GdbEmulatorSession {
  readonly id: string;
  readonly emulator: {
    readonly engine: GdbEmulatorEngine;
  };
  readonly createdAt: number;
  lastUsedAt: number;
}
