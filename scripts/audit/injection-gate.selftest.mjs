#!/usr/bin/env node
// Self-test for scripts/audit/injection-gate.mjs.
//
// A guard that never fails protects nothing, and one that fails for the wrong
// reason gets deleted. Each case mutates exactly one file, runs the audit,
// asserts the exit code and the text, then restores the file and re-hashes it.
// A restore that does not reproduce the original bytes aborts the run.
//
// NOT part of `pnpm check`: it writes to src/ by design. Run it by hand when
// the audit changes: `pnpm audit:injection-gate:selftest`.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const AUDIT = join(projectRoot, 'scripts', 'audit', 'injection-gate.mjs');

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function resolveCasePath(relativePath) {
  const target = resolve(projectRoot, relativePath);
  const fromRoot = relative(projectRoot, target);
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error(`Self-test path escapes the project root: ${relativePath}`);
  }
  return target;
}

function readCaseFile(target) {
  // CASES contains fixed repository-relative paths validated by resolveCasePath.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed self-test paths are checked to remain inside the project root.
  return readFileSync(target, 'utf8');
}

function writeCaseFile(target, content) {
  // CASES contains fixed repository-relative paths validated by resolveCasePath.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed self-test paths are checked to remain inside the project root.
  writeFileSync(target, content);
}

const CASES = [
  {
    id: 'T1',
    what: 'fails when a gated file loses its assertInjectionEnabled call',
    // The exact regression the guard exists for: a write path whose gate is
    // removed, whether by a refactor or by a new tool added to a gated file.
    file: 'src/server/domains/memory/handlers/readwrite.ts',
    patch: (source) => source.replaceAll('assertInjectionEnabled(TOOL_WRITE_VALUE);', ''),
    expectExit: 1,
    expectInOutput: ['readwrite.ts', 'writeValue('],
  },
  {
    id: 'T2',
    what: 'stays green when the file is untouched (positive control)',
    file: 'src/server/domains/memory/handlers/readwrite.ts',
    patch: (source) => `${source}\n// selftest: no-op comment\n`,
    expectExit: 0,
    expectInOutput: ['OK: every cross-process write path'],
  },
  {
    id: 'T3',
    what: 'does not flag a file that only reads (Object.freeze is not a memory write)',
    // `.freeze(` originally matched Object.freeze across the repo and produced
    // two false positives. The primitive is now `memCtrl.freeze(`, and this
    // case pins that: transform/shared.ts calls Object.freeze and must stay
    // unreported even if a read primitive were ever added to the list.
    file: 'src/server/domains/transform/handlers/shared.ts',
    patch: (source) => `${source}\n// selftest: no-op comment\n`,
    expectExit: 0,
    expectNotInOutput: ['transform/handlers/shared.ts'],
  },
  {
    id: 'T4',
    what: 'reports the method and primitive when a gate is missing entirely (per-method, not per-file)',
    // The per-method check claims to name the offending method and primitive.
    // Without this case that claim is unverified: a guard that fails but
    // reports nothing useful costs the same debugging time as no guard.
    //
    // NOTE: this does NOT assert anything about gate ordering. An earlier
    // version of this case moved the gate below the write and expected a
    // failure; that expectation was wrong. The guard records the FIRST gate
    // call in a method, and the write sits far below it either way, so a gate
    // reordered within the method's prologue still precedes the write and is
    // correctly accepted. Ordering within a method is not what this guard
    // enforces, and claiming otherwise would be a false promise.
    file: 'src/server/domains/memory/handlers/readwrite.ts',
    patch: (source) => source.replaceAll('assertInjectionEnabled(TOOL_WRITE_VALUE);', ''),
    expectExit: 1,
    expectInOutput: ['handleWriteValue', '.writeValue('],
  },
];

let failed = 0;

for (const testCase of CASES) {
  const target = resolveCasePath(testCase.file);
  const original = readCaseFile(target);
  const before = sha256(original);
  const patched = testCase.patch(original);

  if (patched === original) {
    failed += 1;
    console.error(`[selftest] ${testCase.id} FAIL — patch changed nothing (anchor moved?)`);
    continue;
  }

  let result;
  try {
    writeCaseFile(target, patched);
    result = spawnSync(process.execPath, [AUDIT], {
      cwd: projectRoot,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
  } finally {
    writeCaseFile(target, original);
    if (sha256(readCaseFile(target)) !== before) {
      console.error(`[selftest] FATAL: could not restore ${testCase.file}`);
      console.error(`    expected sha256 ${before}`);
      process.exit(2);
    }
  }

  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.replaceAll('\\', '/');
  const problems = [];
  if (result.status !== testCase.expectExit) {
    problems.push(`exit code ${result.status}, expected ${testCase.expectExit}`);
  }
  for (const needle of testCase.expectInOutput ?? []) {
    if (!output.includes(needle)) problems.push(`output never mentions "${needle}"`);
  }
  for (const needle of testCase.expectNotInOutput ?? []) {
    if (output.includes(needle)) problems.push(`output unexpectedly mentions "${needle}"`);
  }

  if (problems.length === 0) {
    console.log(`[selftest] ${testCase.id} PASS — ${testCase.what}`);
    continue;
  }

  failed += 1;
  console.error(`[selftest] ${testCase.id} FAIL — ${testCase.what}`);
  for (const problem of problems) console.error(`    ${problem}`);
  console.error('    ── audit output ──');
  for (const line of output.split('\n')) console.error(`    ${line}`);
}

console.log(`\n[selftest] ${CASES.length - failed}/${CASES.length} cases passed.`);
process.exit(failed === 0 ? 0 : 1);
