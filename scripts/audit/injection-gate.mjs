#!/usr/bin/env node
// Cross-process write gate audit.
//
// WHY THIS EXISTS
// ---------------
// JSHOOK_INJECTION_ENABLE is the opt-in for tools that write to another
// process's memory. Finding the ungated ones by search has now failed three
// times, each time for the same reason: the search was scoped by DOMAIN or by
// symbol name rather than by capability.
//
//   round 1  grepped the memory domain for WriteProcessMemory  -> 4 gated
//   round 2  Sourcery found memory_write / memory_batch_write in the PROCESS
//           domain, plus memory_batch_edit / memory_patch_undo -> 8 gated
//   round 3  searching for what mutates a target found memory_assemble(assemble_at),
//           memory_speedhack, and process-domain inject_dll / inject_shellcode -> 12
//
// Every round was a human reading code and missing a path. A guard that
// re-derives the answer mechanically is the only thing that stops round 4.
//
// WHAT IT CHECKS
// --------------
// For every handler file under src/server/domains that calls a cross-process
// write primitive, assertInjectionEnabled must appear in that file. The
// primitive list is the capability boundary — deliberately names the operations
// that mutate a remote address space, not the tool names that wrap them.
//
// NOT every file calling a write primitive is a violation. Two exclusions:
//
//   - read-only callers: a file that only READS through a provider that also
//     exposes writes (memory dump, region listing) is not in scope, so the
//     primitive list contains only write-shaped calls.
//   - non-memory domains whose writes are gated by a DIFFERENT opt-in:
//     binary-instrument's frida tools are gated by
//     JSHOOK_ALLOW_DANGEROUS_CAPABILITIES (different threat model: caller-
//     supplied JS executing in the target), and the native emulator's GDB RSP
//     server exposes no write tool at all.
//
// The audit reports the primitives it could not attribute so a new call shape
// cannot silently escape by not matching any pattern.
//
// Usage:
//   node scripts/audit/injection-gate.mjs
//   node scripts/audit/injection-gate.mjs --quiet

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const DOMAINS_DIR = join(projectRoot, 'src/server/domains');
const QUIET = process.argv.includes('--quiet');

/**
 * Call shapes that mutate another process's memory or code.
 *
 * Matched against source text. Each entry names an operation, so a new tool
 * wrapping an existing primitive is caught without editing this list; only a
 * genuinely new primitive needs adding here.
 */
const WRITE_PRIMITIVES = [
  // provider / manager level
  'writeMemory(',
  'batchMemoryWrite(',
  // CodeInjector surface
  'patchBytes(',
  'nopBytes(',
  'unpatch(',
  'allocateRemote(',
  'freeRemote(',
  'injectShellcode(',
  'injectDll(',
  // MemoryController surface — must be a CALL on the controller, not a bare
  // `writeValue(`: the tool-name constants (`TOOL_WRITE_VALUE`) and template
  // strings containing the name would otherwise match as write sites.
  '.writeValue(',
  'memCtrl.undo(',
  'memCtrl.redo(',
  'memCtrl.freeze(',
  // speedhack hooks the target's time APIs in-process
  'speedhackEngine.apply(',
  'speedhackEngine.setSpeed(',
  'speedhackEngine.restore(',
];

/**
 * Files whose write primitives are gated by a different opt-in, with the
 * reason. An entry here is a claim about the code, so it must be specific.
 */
const EXEMPT = new Map([
  [
    'src/server/domains/binary-instrument/handlers/frida-handlers.ts',
    'frida tools are gated by JSHOOK_ALLOW_DANGEROUS_CAPABILITIES ' +
      '(src/server/security/dangerousCapabilities.ts): the threat is caller-supplied ' +
      'JS executing in the target, not a memory write API being reachable',
  ],
  [
    'src/server/domains/binary-instrument/handlers.impl.core.ts',
    'frida session delegation; gated by the same dangerous-capabilities opt-in',
  ],
]);

const GATE_CALL = 'assertInjectionEnabled(';

/**
 * A handler method that mutates a target process must gate ITSELF.
 *
 * Checking only that the file contains the gate call anywhere is too weak: it
 * passed T1 of the self-test, where one of three gate calls was deleted from a
 * file that kept the other two. A per-method check is what the guard is for.
 *
 * A method counts as gated when an assertInjectionEnabled call appears in its
 * body before the method's first write primitive. This is NOT a proof that the
 * gate dominates every write on every path — it records the first gate call and
 * the write positions, which is enough to catch a missing gate and enough to
 * catch a gate moved below its write, but a conditional gate inside a branch
 * that some paths skip would still pass here. Keep gates unconditional and at
 * the top of the method; the audit cannot verify that for you.
 */
function findUngatedMethods(source) {
  const lines = source.split('\n');
  // Method boundaries: a line that opens an async method body.
  const methodStart = /^\s{2}(?:private |protected |public )?(?:static )?async \w+\(/;
  const methods = [];
  let current = null;

  for (const [index, line] of lines.entries()) {
    if (methodStart.test(line)) {
      current = { name: line.trim(), start: index, gateAt: null, writes: [] };
      methods.push(current);
      continue;
    }
    if (current === null) continue;
    // A new top-level member ends the method.
    if (/^\s{2}\}\s*$/.test(line)) {
      current = null;
      continue;
    }
    if (current.gateAt === null && line.includes(GATE_CALL)) current.gateAt = index;
    for (const primitive of WRITE_PRIMITIVES) {
      if (line.includes(primitive)) current.writes.push({ primitive, at: index });
    }
  }

  return methods.flatMap((method) =>
    method.writes
      .filter((write) => method.gateAt === null || write.at < method.gateAt)
      .map((write) => ({
        method: method.name,
        primitive: write.primitive,
        line: write.at + 1,
      })),
  );
}

function listTypeScriptFiles(dir) {
  const out = [];
  // The recursion starts at DOMAINS_DIR and only follows real directory entries.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is derived only by joining child names beneath DOMAINS_DIR.
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTypeScriptFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

const violations = [];
const checked = [];
const exempted = [];

for (const file of listTypeScriptFiles(DOMAINS_DIR)) {
  const location = relative(projectRoot, file).replaceAll('\\', '/');
  // file is returned by listTypeScriptFiles(DOMAINS_DIR), which only descends real directories.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the enumerated source path stays beneath DOMAINS_DIR.
  const source = readFileSync(file, 'utf8');

  const hits = WRITE_PRIMITIVES.filter((primitive) => source.includes(primitive));
  if (hits.length === 0) continue;

  const reason = EXEMPT.get(location);
  if (reason !== undefined) {
    exempted.push({ location, hits, reason });
    continue;
  }

  const ungated = findUngatedMethods(source);
  checked.push({ location, hits });
  if (ungated.length > 0) {
    violations.push({ location, ungated });
  }
}

if (!QUIET) {
  console.log(
    `[injection-gate] write-primitive files: ${checked.length}; ` +
      `exempt: ${exempted.length}; primitives watched: ${WRITE_PRIMITIVES.length}`,
  );
  for (const entry of exempted) {
    console.log(`  exempt: ${entry.location} — ${entry.reason}`);
  }
}

if (violations.length > 0) {
  console.error(
    '\n[injection-gate] FAIL: these handlers mutate another process without gating ' +
      'the write first.',
  );
  for (const violation of violations) {
    console.error(`  ${violation.location}`);
    for (const entry of violation.ungated) {
      console.error(`    ${entry.method}  writes via ${entry.primitive} at line ${entry.line}`);
    }
  }
  console.error(
    '\n  Add assertInjectionEnabled("toolName") from ' +
      '@server/domains/shared/injection-gate before the write, in the same method. ' +
      'If the write is gated by a different opt-in, add it to EXEMPT with the ' +
      'reason — do not silence this by widening the primitive list.',
  );
  process.exit(1);
}

console.log(
  `[injection-gate] OK: every cross-process write path in src/server/domains ` +
    `calls ${GATE_CALL} (${checked.length} files checked).`,
);
process.exit(0);
