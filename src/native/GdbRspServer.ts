/**
 * GDB Remote Serial Protocol (RSP) TCP server.
 *
 * Listens on a TCP port for GDB client connections, handles RSP packet
 * framing ($data#checksum, ACK/NAK), and dispatches commands to the
 * nemu emulator session (registers, memory, step/continue/trace).
 *
 * Commands supported:
 *   ?   halt reason       g/G  read/write registers
 *   m/M  read/write memory  s    single-step
 *   c    continue            Z0/z0 software breakpoints
 *   vCont extended continue  qSupported feature negotiation
 *   qXfer target description  qfThreadInfo/qsThreadInfo thread listing
 *   Hc/Hg set current thread
 *
 * @module native/GdbRspServer
 */

import * as net from 'node:net';
import type { Socket } from 'node:net';
import { EventEmitter } from 'node:events';
import type { GdbEmulatorSession, GdbEmulatorEngine } from './GdbRspServer.types.js';
import {
  GDB_REG_NAMES,
  decodeRspPacket,
  encodeRspPacket,
  rleEncode,
  bytesToHex,
  hexToBytes,
  generateTargetXml,
  generateThreadsXml,
} from './GdbRspProtocol';

// ── types ───────────────────────────────────────────────────────────────────

/** Advertised data limit plus $, #, and the two checksum characters. */
const MAX_PACKET_BUFFER = 0x3fff + 4;
const MAX_RSP_MEMORY_IO_BYTES = 4096;
const AARCH64_TBI_UNTAGGED_MASK = 0x00ff_ffff_ffff_ffffn;
const AARCH64_EL0_BIT55 = 1n << 55n;
const MAX_SAFE_ADDRESS_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function isHexToken(raw: string, minLen: number, maxLen: number): boolean {
  if (raw.length < minLen || raw.length > maxLen) {
    return false;
  }
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    const isDigit = code >= 0x30 && code <= 0x39;
    const isUpper = code >= 0x41 && code <= 0x46;
    const isLower = code >= 0x61 && code <= 0x66;
    if (!isDigit && !isUpper && !isLower) {
      return false;
    }
  }
  return true;
}

/**
 * Parse a non-empty unsigned hexadecimal RSP token into a 64-bit `bigint`,
 * rejecting negative signs, whitespace, or non-hex characters without 53-bit truncation.
 */
function parseRspUint64Hex(raw: string): bigint | null {
  if (!isHexToken(raw, 1, 16)) {
    return null;
  }
  return BigInt(`0x${raw}`);
}

/**
 * Parse an unsigned hexadecimal RSP byte length bounded to `[0, maxBytes]`.
 */
function parseRspLengthHex(raw: string, maxBytes = MAX_RSP_MEMORY_IO_BYTES): number | null {
  if (!isHexToken(raw, 1, 8)) {
    return null;
  }
  const len = Number(BigInt(`0x${raw}`));
  if (!Number.isInteger(len) || len < 0 || len > maxBytes) {
    return null;
  }
  return len;
}

/**
 * Convert a 64-bit guest address to a safe JS `number` for 53-bit `readMemory`/`writeMemory`
 * engines, stripping AArch64 EL0 Top-Byte-Ignore (TBI0, bits [63:56] when bit 55 is 0) tags
 * when present, or returning `null` if the untagged address still exceeds 53-bit safe integer range.
 */
function toSafeEngineNumberAddress(address: bigint): number | null {
  if (address < 0n) return null;
  if (address <= MAX_SAFE_ADDRESS_BIGINT) {
    return Number(address);
  }
  // AArch64 TBI0 user-space tagged pointer (e.g. Android Scudo/HWASan 0xb4000070...): bit 55 == 0
  if ((address & AARCH64_EL0_BIT55) === 0n) {
    const untagged = address & AARCH64_TBI_UNTAGGED_MASK;
    if (untagged <= MAX_SAFE_ADDRESS_BIGINT) {
      return Number(untagged);
    }
  }
  return null;
}

export interface GdbServerConfig {
  host: string;
  port: number;
  sessionId: string;
  /** Called to resolve the emulator session on each command. */
  getSession: (sessionId: string) => GdbEmulatorSession;
}

export interface GdbClientInfo {
  id: number;
  remoteAddress: string;
  connectedAt: Date;
  bytesReceived: number;
  bytesSent: number;
  packetsReceived: number;
  packetsSent: number;
}

export interface GdbServerStatus {
  running: boolean;
  host: string;
  port: number;
  sessionId: string;
  clients: GdbClientInfo[];
  totalConnections: number;
  startedAt: Date | null;
  noAckMode: boolean;
}

/**
 * Apply an RSP `M addr,len:hex` payload to an emulator engine.
 *
 * Returns false when the payload is malformed or the engine has no write
 * surface — callers must then answer with an error packet, never `OK`.
 */
export function applyGdbMemoryWrite(
  engine: GdbEmulatorEngine,
  address: number | bigint,
  len: number,
  hexData: string,
): boolean {
  if (typeof address === 'bigint' && (address < 0n || address > 0xffff_ffff_ffff_ffffn)) {
    return false;
  }
  if (!Number.isInteger(len) || len < 0 || len > MAX_RSP_MEMORY_IO_BYTES) {
    return false;
  }
  if (hexData.length !== len * 2 || !isHexToken(hexData, 0, MAX_RSP_MEMORY_IO_BYTES * 2)) {
    return false;
  }
  const writeMem64 =
    typeof engine.writeMemory64 === 'function' ? engine.writeMemory64.bind(engine) : null;
  const writeMem32 =
    typeof engine.writeMemory === 'function' ? engine.writeMemory.bind(engine) : null;
  if (!writeMem64 && !writeMem32) {
    return false;
  }
  try {
    const bytes = hexToBytes(hexData);
    if (typeof address === 'bigint') {
      if (writeMem64) {
        writeMem64(address, bytes);
        return true;
      }
      const safeNum = toSafeEngineNumberAddress(address);
      if (safeNum === null || !writeMem32) {
        return false;
      }
      writeMem32(safeNum, bytes);
      return true;
    }
    if (!Number.isSafeInteger(address) || address < 0) {
      return false;
    }
    if (writeMem32) {
      writeMem32(address, bytes);
      return true;
    }
    if (writeMem64) {
      writeMem64(BigInt(address), bytes);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

// ── server implementation ───────────────────────────────────────────────────

export class GdbRspServer extends EventEmitter {
  private config: GdbServerConfig;
  private server: net.Server | null = null;
  private clients = new Map<number, { socket: Socket; info: GdbClientInfo }>();
  private nextClientId = 1;
  private totalConnections = 0;
  private startedAt: Date | null = null;
  /** Clients that negotiated `QStartNoAckMode` (per-connection state). */
  private noAckClients = new Set<number>();
  private serverRunning = false;

  constructor(config: GdbServerConfig) {
    super();
    this.config = config;
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  get running(): boolean {
    return this.serverRunning;
  }

  get status(): GdbServerStatus {
    // Read the actual bound port from the server (important when port: 0 was used).
    const actualPort = this.server
      ? ((this.server.address() as net.AddressInfo)?.port ?? this.config.port)
      : this.config.port;

    return {
      running: this.serverRunning,
      host: this.config.host,
      port: actualPort,
      sessionId: this.config.sessionId,
      clients: Array.from(this.clients.values()).map((c) => ({ ...c.info })),
      totalConnections: this.totalConnections,
      startedAt: this.startedAt,
      noAckMode: this.noAckClients.size > 0,
    };
  }

  async start(): Promise<void> {
    if (this.serverRunning) return;

    return new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => this.handleConnection(socket));
      this.server = server;

      server.on('error', (err) => {
        this.serverRunning = false;
        // A failed listen leaves an unusable server instance behind; drop it so
        // a later start() creates a fresh one instead of leaking the old one.
        if (this.server === server) {
          this.server = null;
          this.startedAt = null;
        }
        try {
          server.close();
        } catch {
          /* not listening / already closed */
        }
        this.emit('server-error', err);
        reject(err); // no-op once start() has already resolved
      });

      server.listen(this.config.port, this.config.host, () => {
        this.serverRunning = true;
        this.startedAt = new Date();
        this.emit('started', { host: this.config.host, port: this.config.port });
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.serverRunning) return;

    return new Promise<void>((resolve) => {
      // Close all client sockets.
      for (const [, client] of this.clients) {
        client.socket.destroy();
      }
      this.clients.clear();
      this.noAckClients.clear();

      if (this.server) {
        this.server.close(() => {
          this.serverRunning = false;
          this.server = null;
          this.startedAt = null;
          this.emit('stopped');
          resolve();
        });
      } else {
        this.serverRunning = false;
        resolve();
      }
    });
  }

  // ── connection handling ──────────────────────────────────────────────────

  private handleConnection(socket: Socket): void {
    const id = this.nextClientId++;
    this.totalConnections++;

    const info: GdbClientInfo = {
      id,
      remoteAddress: `${socket.remoteAddress}:${socket.remotePort}`,
      connectedAt: new Date(),
      bytesReceived: 0,
      bytesSent: 0,
      packetsReceived: 0,
      packetsSent: 0,
    };

    this.clients.set(id, { socket, info });
    this.emit('client-connected', info);

    let buffer = '';

    socket.on('data', (chunk: Buffer) => {
      info.bytesReceived += chunk.length;
      buffer += chunk.toString('utf8');

      // Process complete packets delimited by $
      while (true) {
        // Look for ACK/NAK at start
        if (buffer.startsWith('+')) {
          buffer = buffer.slice(1);
          continue;
        }
        if (buffer.startsWith('-')) {
          buffer = buffer.slice(1);
          // Client sent NAK — resend last response if we tracked it.
          continue;
        }
        // Interrupt (Ctrl-C): 0x03
        if (buffer.startsWith('\x03')) {
          buffer = buffer.slice(1);
          // Send halt reason immediately.
          this.sendResponse(socket, info, encodeRspPacket('S02'));
          continue;
        }

        const dollarIdx = buffer.indexOf('$');
        if (dollarIdx < 0) {
          // Anything before a packet start is noise per the RSP spec. Drop it
          // so a client streaming garbage cannot grow the buffer without bound.
          buffer = '';
          break;
        }

        // Discard anything before $ (GDB spec: ignore stray chars)
        if (dollarIdx > 0) {
          buffer = buffer.slice(dollarIdx);
        }

        // Enforce the same limit for incomplete and complete frames.
        const hashIdx = buffer.indexOf('#');
        const packetLength = hashIdx < 0 ? buffer.length : hashIdx + 3;
        if (packetLength > MAX_PACKET_BUFFER) {
          buffer = hashIdx < 0 ? '' : buffer.slice(packetLength);
          if (!this.noAckClients.has(id)) {
            socket.write('-');
            info.bytesSent++;
          }
          continue;
        }

        if (hashIdx < 0 || buffer.length < packetLength) {
          break;
        }

        const packet = buffer.slice(0, packetLength);
        buffer = buffer.slice(packetLength);
        info.packetsReceived++;
        const { valid } = decodeRspPacket(packet);

        if (!this.noAckClients.has(id)) {
          socket.write(valid ? '+' : '-');
          info.bytesSent++;
        }
        if (!valid) continue;

        const response = this.processPacket(packet, id);
        this.sendResponse(socket, info, response);
      }
    });

    socket.on('close', () => {
      this.clients.delete(id);
      this.noAckClients.delete(id);
      this.emit('client-disconnected', info);
    });

    socket.on('error', (err) => {
      this.emit('client-error', { id, error: err.message });
      this.clients.delete(id);
      this.noAckClients.delete(id);
    });
  }

  private sendResponse(socket: Socket, info: GdbClientInfo, response: string): void {
    // response is already RSP-encoded ($data#checksum)
    const buf = Buffer.from(response, 'utf8');
    socket.write(buf);
    info.bytesSent += buf.length;
    info.packetsSent++;
  }

  // ── packet dispatch ───────────────────────────────────────────────────────

  private processPacket(packet: string, clientId: number): string {
    const { data, valid } = decodeRspPacket(packet);
    if (!valid || packet.length > MAX_PACKET_BUFFER) {
      return encodeRspPacket('E01');
    }

    // Handle qSupported for no-ack mode and feature negotiation.
    if (data.startsWith('qSupported')) {
      return this.handleQSupported(data);
    }

    // Handle QStartNoAckMode
    if (data === 'QStartNoAckMode') {
      // No-ack is per-connection; toggling it server-wide would desynchronize
      // other clients that still expect ACKs.
      this.noAckClients.add(clientId);
      return encodeRspPacket('OK');
    }

    // Handle vCont
    if (data.startsWith('vCont')) {
      return this.handleVCont(data);
    }

    // Handle qXfer
    if (data.startsWith('qXfer')) {
      return this.handleQXfer(data);
    }

    // Handle qfThreadInfo / qsThreadInfo
    if (data.startsWith('qfThreadInfo')) {
      return encodeRspPacket('m1'); // Thread 1 only
    }
    if (data.startsWith('qsThreadInfo')) {
      return encodeRspPacket('l'); // No more threads
    }

    // Handle qC (current thread)
    if (data === 'qC') {
      return encodeRspPacket('QC1');
    }

    // Handle qAttached
    if (['qAttached', 'qAttached:1'].includes(data)) {
      return encodeRspPacket('1'); // Attached to an existing process
    }

    // Handle qOffsets
    if (data === 'qOffsets') {
      return encodeRspPacket('Text=0;Data=0;Bss=0');
    }

    // Handle qSymbol (no symbol lookup needed)
    if (data.startsWith('qSymbol')) {
      return encodeRspPacket('OK');
    }

    // Handle qTStatus (trace status — no trace experiments)
    if (data === 'qTStatus') {
      return encodeRspPacket('T0');
    }

    // Handle Hc / Hg — set thread for continue/general operations
    if (data.startsWith('Hc') || data.startsWith('Hg')) {
      // Accept any thread (we only have thread 1)
      return encodeRspPacket('OK');
    }

    // Handle T (thread alive check)
    if (data.startsWith('T')) {
      const tid = data.slice(1);
      return tid === '1' ? encodeRspPacket('OK') : encodeRspPacket('E01');
    }

    // Handle packets with a simple command prefix
    const cmd = data[0];
    if (!cmd) return encodeRspPacket('');

    try {
      switch (cmd) {
        case '?':
          return this.handleHaltReason();
        case 'g':
          return this.handleReadRegisters();
        case 'G':
          return this.handleWriteRegisters(data.slice(1));
        case 'm':
          return this.handleReadMemory(data);
        case 'M':
          return this.handleWriteMemory(data);
        case 's':
          return this.handleStep();
        case 'c':
          return this.handleContinue(data);
        case 'Z':
          return this.handleSetBreakpoint(data);
        case 'z':
          return this.handleClearBreakpoint(data);
        case 'D':
          return this.handleDetach();
        case 'k':
          return this.handleKill();
        default:
          return encodeRspPacket(''); // Empty response = unsupported
      }
    } catch (err) {
      this.emit('command-error', { command: cmd, error: String(err) });
      // GDB RSP specification mandates strictly 2 hexadecimal digits (`EXX`) for error replies.
      return encodeRspPacket('E01');
    }
  }

  // ── command handlers ──────────────────────────────────────────────────────

  private handleQSupported(data: string): string {
    void data;
    // Advertise supported features
    const features = [
      'PacketSize=3fff',
      'QStartNoAckMode+',
      'qXfer:features:read+',
      'qXfer:threads:read+',
      'vContSupported+',
      'multiprocess+',
      'swbreak-',
      'hwbreak-',
      'no-resumed+',
    ];
    return encodeRspPacket(features.join(';'));
  }

  private handleHaltReason(): string {
    return encodeRspPacket('S05'); // SIGTRAP
  }

  private handleReadRegisters(): string {
    const session = this.config.getSession(this.config.sessionId);
    const eng = session.emulator.engine;
    try {
      const regHex = GDB_REG_NAMES.map((name) => {
        const value = eng.readRegisterValue?.(name) ?? eng.readRegister(name);
        if (typeof value === 'number' && !Number.isSafeInteger(value)) {
          throw new Error(`Register ${name} cannot be read without losing precision`);
        }
        const bytes = Buffer.alloc(8);
        bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)));
        return bytes.toString('hex');
      }).join('');
      return encodeRspPacket(rleEncode(regHex));
    } catch {
      return encodeRspPacket('E01');
    }
  }

  private handleWriteRegisters(hexData: string): string {
    if (hexData.length !== GDB_REG_NAMES.length * 16 || !/^[0-9a-fA-F]+$/.test(hexData)) {
      return encodeRspPacket('E01');
    }

    const session = this.config.getSession(this.config.sessionId);
    const eng = session.emulator.engine;
    try {
      const registers = Buffer.from(hexData, 'hex');
      for (const [i, name] of GDB_REG_NAMES.entries()) {
        const value = registers.readBigUInt64LE(i * 8);
        eng.writeRegister(name, value);
      }
      return encodeRspPacket('OK');
    } catch {
      return encodeRspPacket('E01');
    }
  }

  private handleReadMemory(data: string): string {
    // Format: m<addr>,<len>
    const commaIdx = data.indexOf(',');
    if (commaIdx < 0) return encodeRspPacket('E03');

    const addrStr = data.slice(1, commaIdx);
    const lenStr = data.slice(commaIdx + 1);
    if (!addrStr || !lenStr) return encodeRspPacket('E03');

    const addrBig = parseRspUint64Hex(addrStr);
    const len = parseRspLengthHex(lenStr);
    if (addrBig === null || len === null) {
      return encodeRspPacket('E03');
    }

    const session = this.config.getSession(this.config.sessionId);
    const eng = session.emulator.engine;
    let mem: Uint8Array;
    if (typeof eng.readMemory64 === 'function') {
      mem = eng.readMemory64(addrBig, len);
    } else {
      const safeAddr = toSafeEngineNumberAddress(addrBig);
      if (safeAddr === null) {
        return encodeRspPacket('E03');
      }
      mem = eng.readMemory(safeAddr, len);
    }
    const hex = rleEncode(bytesToHex(mem));
    return encodeRspPacket(hex);
  }

  private handleWriteMemory(data: string): string {
    // Format: M<addr>,<len>:<hexdata>
    const commaIdx = data.indexOf(',');
    const colonIdx = data.indexOf(':');
    if (commaIdx < 0 || colonIdx < 0 || colonIdx < commaIdx) return encodeRspPacket('E04');

    const addrStr = data.slice(1, commaIdx);
    const lenStr = data.slice(commaIdx + 1, colonIdx);
    const hexData = data.slice(colonIdx + 1);
    if (!addrStr || !lenStr) return encodeRspPacket('E04');

    const addrBig = parseRspUint64Hex(addrStr);
    const len = parseRspLengthHex(lenStr);
    if (addrBig === null || len === null) {
      return encodeRspPacket('E04');
    }

    // Validate the payload before touching memory: exactly `len` bytes of hex.
    // Full write support requires the engine to expose writeMemory/writeMemory64;
    // otherwise reporting OK would falsely confirm patches that were never applied.
    const session = this.config.getSession(this.config.sessionId);
    const eng = session.emulator.engine;
    return encodeRspPacket(applyGdbMemoryWrite(eng, addrBig, len, hexData) ? 'OK' : 'E04');
  }

  /**
   * Simulated single-step.
   *
   * Simulated execution: this increments PC by 4 and returns SIGTRAP.
   * Real instruction-level execution control requires CpuEngine.runUntilBreakpoint()
   * which is not yet exposed. GDB clients that need accurate step/continue
   * should treat this as a stub.
   */
  private handleStep(): string {
    // Simulate by advancing PC by 4 (ARM64 fixed-width instruction).
    const session = this.config.getSession(this.config.sessionId);
    try {
      const eng = session.emulator.engine;
      if (typeof eng.readRegisterValue === 'function') {
        const pc64 = eng.readRegisterValue('pc');
        eng.writeRegister('pc', BigInt.asUintN(64, pc64 + 4n));
      } else {
        const pc = eng.readRegister('pc');
        eng.writeRegister('pc', pc + 4);
      }
      return encodeRspPacket('S05;thread:1;');
    } catch {
      return encodeRspPacket('E01');
    }
  }

  /**
   * Simulated continue.
   *
   * Simulated execution: writes the optional target address to PC and returns
   * SIGTRAP immediately. Real instruction-level execution control requires
   * CpuEngine.runUntilBreakpoint() which is not yet exposed. GDB clients that
   * need accurate step/continue should treat this as a stub.
   */
  private handleContinue(data: string): string {
    // c [addr] — continue from current PC or optional addr.
    const session = this.config.getSession(this.config.sessionId);
    try {
      const eng = session.emulator.engine;
      if (data.length > 1) {
        const addrBig = parseRspUint64Hex(data.slice(1));
        if (addrBig === null) {
          return encodeRspPacket('E01');
        }
        eng.writeRegister('pc', addrBig <= MAX_SAFE_ADDRESS_BIGINT ? Number(addrBig) : addrBig);
      }
      // Return stop reply (simulated continue — nemu doesn't support
      // unbounded execution; full execution control uses nemu_call_symbol/nemu_trace).
      return encodeRspPacket('S05;thread:1;');
    } catch {
      return encodeRspPacket('E01');
    }
  }

  private handleSetBreakpoint(data: string): string {
    // Z0,addr,kind — set software breakpoint.
    // Z1,addr,kind — set hardware breakpoint.
    // This emulator transport does not install breakpoints in the target and
    // step/continue never check hit state, so acknowledging with OK would make
    // GDB believe a breakpoint exists. An empty response = unsupported packet.
    void data;
    return encodeRspPacket('');
  }

  private handleClearBreakpoint(data: string): string {
    // z0/z1 — no breakpoints are ever installed, so there is nothing to clear.
    // Reply "unsupported" rather than falsely confirming removal.
    void data;
    return encodeRspPacket('');
  }

  private handleVCont(data: string): string {
    // vCont? — query supported actions.
    if (data === 'vCont?') {
      return encodeRspPacket('vCont;c;C;s;S;t');
    }

    // vCont;c[:tid] — continue
    // vCont;s[:tid] — single step
    // vCont;t[:tid] — stop

    const session = this.config.getSession(this.config.sessionId);
    const eng = session.emulator.engine;

    if (data.includes(';s')) {
      // Single step: advance PC by 4 (ARM64 fixed-width instruction).
      try {
        const pc = eng.readRegister('pc');
        eng.writeRegister('pc', pc + 4);
        return encodeRspPacket('S05;thread:1;');
      } catch {
        return encodeRspPacket('E01');
      }
    }

    if (data.includes(';c')) {
      // Continue — return stop reply.
      return encodeRspPacket('S05;thread:1;');
    }

    if (data.includes(';t')) {
      // Stop — ack with signal.
      return encodeRspPacket('S02');
    }

    return encodeRspPacket('');
  }

  private handleQXfer(data: string): string {
    // qXfer:features:read:target.xml:offset,length
    // qXfer:threads:read::offset,length
    if (data.includes('features:read:target.xml')) {
      const offsetLen = data.slice(data.lastIndexOf(':') + 1);
      const parts = offsetLen.split(',');
      const offset = parseInt(parts[0] ?? '0', 16) || 0;
      const length = parseInt(parts[1] ?? '0', 16) || 4096;

      const xml = generateTargetXml();
      const chunk = xml.slice(offset, offset + length);
      const isLast = offset + length >= xml.length;
      const prefix = isLast ? 'l' : 'm'; // l = last, m = more

      return encodeRspPacket(
        prefix +
          chunk.replace(/[^ -~]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`),
      );
    }

    if (data.includes('threads:read')) {
      const offsetLen = data.slice(data.lastIndexOf(':') + 1);
      const parts = offsetLen.split(',');
      const offset = parseInt(parts[0] ?? '0', 16) || 0;
      const length = parseInt(parts[1] ?? '0', 16) || 4096;

      const xml = generateThreadsXml();
      const chunk = xml.slice(offset, offset + length);
      const isLast = offset + length >= xml.length;

      return encodeRspPacket((isLast ? 'l' : 'm') + chunk);
    }

    return encodeRspPacket('');
  }

  private handleDetach(): string {
    // D — detach from the target. Unlike a real gdbserver (which exits on
    // detach), the listener is kept running so another client can reconnect
    // without a nemu_gdbserver start round-trip — intentional difference.
    return encodeRspPacket('OK');
  }

  private handleKill(): string {
    // k — kill request.
    // Emit event so the server owner can decide what to do.
    this.emit('kill-requested');
    return encodeRspPacket('OK');
  }
}

// ── server registry ───────────────────────────────────────────────────────

const serverRegistry = new Map<string, GdbRspServer>();

export function getOrCreateGdbServer(key: string, config: GdbServerConfig): GdbRspServer {
  let server = serverRegistry.get(key);
  if (!server) {
    const created = new GdbRspServer(config);
    server = created;
    serverRegistry.set(key, created);
    const evictIfSame = (): void => {
      if (serverRegistry.get(key) === created) {
        serverRegistry.delete(key);
      }
    };
    created.on('stopped', evictIfSame);
    created.on('server-error', () => {
      if (!created.running) {
        evictIfSame();
      }
    });
  }
  return server;
}

export function getGdbServer(key: string): GdbRspServer | undefined {
  return serverRegistry.get(key);
}

export function removeGdbServer(key: string): boolean {
  const server = serverRegistry.get(key);
  if (server) {
    server.stop().catch(() => {});
    serverRegistry.delete(key);
    return true;
  }
  return false;
}

export function listGdbServers(): GdbServerStatus[] {
  return Array.from(serverRegistry.values()).map((s) => s.status);
}
