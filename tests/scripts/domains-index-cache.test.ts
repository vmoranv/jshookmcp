import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface DomainsIndexCacheModule {
  computeDomainsIndexInputHash(options?: {
    scriptPath?: string;
    domainsDir?: string;
    registryDir?: string;
    rootDir?: string;
  }): Promise<string>;
  isDomainsIndexCacheHit(
    inputHash: string,
    options?: { cacheFile?: string; outputFiles?: readonly string[] },
  ): Promise<boolean>;
  writeDomainsIndexCache(
    inputHash: string,
    options?: { cacheFile?: string; outputFiles?: readonly string[] },
  ): Promise<void>;
}

const domainsIndexModuleUrl = pathToFileURL(resolve('scripts/generate/domains-index.mjs')).href;
const { computeDomainsIndexInputHash, isDomainsIndexCacheHit, writeDomainsIndexCache } =
  (await import(domainsIndexModuleUrl)) as DomainsIndexCacheModule;

describe('OPT-07 domains-index codegen cache', () => {
  let rootDir: string;
  let scriptPath: string;
  let domainsDir: string;
  let registryDir: string;
  let cacheFile: string;
  let outputFiles: [string, string, string];

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'opt07-domains-index-'));
    scriptPath = join(rootDir, 'scripts', 'domains-index.mjs');
    domainsDir = join(rootDir, 'src', 'server', 'domains');
    registryDir = join(rootDir, 'src', 'server', 'registry');
    cacheFile = join(rootDir, '.cache', 'domains-index.cache.json');
    outputFiles = [
      join(registryDir, 'generated-domains.ts'),
      join(registryDir, 'generated-tool-catalog.ts'),
      join(registryDir, 'generated-tool-domains.ts'),
    ];

    await mkdir(join(rootDir, 'scripts'), { recursive: true });
    await mkdir(join(domainsDir, 'alpha'), { recursive: true });
    await mkdir(registryDir, { recursive: true });

    await writeFile(scriptPath, '// generator v1\n', 'utf-8');
    await writeFile(
      join(domainsDir, 'alpha', 'manifest.ts'),
      'export const DOMAIN = "alpha";\n',
      'utf-8',
    );
    await writeFile(join(registryDir, 'index.ts'), 'export const registry = 1;\n', 'utf-8');
    await writeFile(outputFiles[0], '// domains\n', 'utf-8');
    await writeFile(outputFiles[1], '// catalog\n', 'utf-8');
    await writeFile(outputFiles[2], '// tool-domains\n', 'utf-8');
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it('invalidates on environment overrides of catalog defaults', async () => {
    const options = { scriptPath, domainsDir, registryDir, rootDir };
    try {
      vi.stubEnv('PAGE_EVAL_MAX_SIZE_BYTES', '1000');
      const initial = await computeDomainsIndexInputHash(options);
      vi.stubEnv('PAGE_EVAL_MAX_SIZE_BYTES', '2000');
      expect(await computeDomainsIndexInputHash(options)).not.toBe(initial);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not discard a source just because it shares a generated basename', async () => {
    const options = { scriptPath, domainsDir, registryDir, rootDir };
    const file = join(domainsDir, 'alpha', 'generated-domains.ts');
    await writeFile(file, 'export const data = 1;');
    const initial = await computeDomainsIndexInputHash(options);
    await writeFile(file, 'export const data = 2;');
    expect(await computeDomainsIndexInputHash(options)).not.toBe(initial);
  });

  it('invalidates the catalog when an imported default outside the domains changes', async () => {
    const opts = { scriptPath, domainsDir, registryDir, rootDir };
    const constants = join(rootDir, 'src', 'constants');
    await mkdir(constants, { recursive: true });
    const dependency = join(constants, 'browser.ts');
    await writeFile(dependency, 'export const LIMIT = 1;');
    await writeFile(
      join(domainsDir, 'alpha', 'definitions.ts'),
      "import { LIMIT } from '@src/constants/browser'; export const config = { default: LIMIT };",
    );
    const before = await computeDomainsIndexInputHash(opts);
    await writeFile(dependency, 'export const LIMIT = 2;');
    expect(await computeDomainsIndexInputHash(opts)).not.toBe(before);
  });

  it('produces a deterministic input hash and invalidates when manifest or script changes', async () => {
    const opts = { scriptPath, domainsDir, registryDir, rootDir };
    const hash1 = await computeDomainsIndexInputHash(opts);
    const hash2 = await computeDomainsIndexInputHash(opts);
    expect(hash1).toBe(hash2);
    expect(hash1).toMatch(/^[0-9a-f]{64}$/);

    // Modifying a generated output file does NOT alter the input hash.
    await writeFile(outputFiles[1], '// edited output\n', 'utf-8');
    expect(await computeDomainsIndexInputHash(opts)).toBe(hash1);

    // Modifying a domain manifest alters the input hash.
    await writeFile(
      join(domainsDir, 'alpha', 'manifest.ts'),
      'export const DOMAIN = "alpha-v2";\n',
      'utf-8',
    );
    const hash3 = await computeDomainsIndexInputHash(opts);
    expect(hash3).not.toBe(hash1);

    // Modifying the generator script alters the input hash.
    await writeFile(scriptPath, '// generator v2\n', 'utf-8');
    const hash4 = await computeDomainsIndexInputHash(opts);
    expect(hash4).not.toBe(hash3);
  });

  it('detects cache hits and invalidates when cache is missing, inputs change, or outputs drift', async () => {
    const hashOpts = { scriptPath, domainsDir, registryDir, rootDir };
    const cacheOpts = { cacheFile, outputFiles };
    const hash1 = await computeDomainsIndexInputHash(hashOpts);

    // Cold cache miss before writing metadata.
    expect(await isDomainsIndexCacheHit(hash1, cacheOpts)).toBe(false);

    // Warm cache hit after writing metadata.
    await writeDomainsIndexCache(hash1, cacheOpts);
    expect(await isDomainsIndexCacheHit(hash1, cacheOpts)).toBe(true);

    // Different input hash invalidates cache.
    expect(await isDomainsIndexCacheHit('0'.repeat(64), cacheOpts)).toBe(false);

    // Modifying a generated output file invalidates cache.
    await writeFile(outputFiles[0], '// tampered output\n', 'utf-8');
    expect(await isDomainsIndexCacheHit(hash1, cacheOpts)).toBe(false);

    // Restoring output restores hit; deleting an output invalidates cache.
    await writeFile(outputFiles[0], '// domains\n', 'utf-8');
    expect(await isDomainsIndexCacheHit(hash1, cacheOpts)).toBe(true);
    await rm(outputFiles[2]);
    expect(await isDomainsIndexCacheHit(hash1, cacheOpts)).toBe(false);
  });
});
