import { createHash } from 'node:crypto';
import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DOMAINS_DIR = path.resolve('src/server/domains');
const REGISTRY_DIR = path.resolve('src/server/registry');
const OUT_FILE = path.resolve('src/server/registry/generated-domains.ts');
const CATALOG_OUT_FILE = path.resolve('src/server/registry/generated-tool-catalog.ts');
const TOOL_DOMAIN_OUT_FILE = path.resolve('src/server/registry/generated-tool-domains.ts');
const CACHE_FILE = path.resolve('.cache', 'domains-index.cache.json');
const CACHE_SCHEMA_VERSION = 2;
// Only configuration defaults embedded in the generated schema belong in this key.
const CATALOG_DEFAULTS = [
  'PAGE_EVAL_MAX_SIZE_BYTES',
  'DEBUGGER_WAIT_FOR_PAUSED_TIMEOUT_MS',
  'ADB_WEBVIEW_HOST_PORT_DEFAULT',
  'DART_MAX_SMI_VALUE',
  'DART_MAX_MAP_BYTES',
  'DART_MIN_LENGTH',
  'DART_EXEC_MAX_STEPS',
  'DART_MAX_OFFSETS_PER_STRING',
  'DART_TRACE_MAX_STEPS',
  'BINARY_STRINGS_MIN_LENGTH_DEFAULT',
  'BINARY_STRINGS_MAX_RESULTS_DEFAULT',
];
const HASHED_EXTENSIONS = new Set(['.ts', '.mts', '.js', '.mjs', '.json']);
const GENERATED_BASENAMES = new Set([
  'generated-domains.ts',
  'generated-tool-catalog.ts',
  'generated-tool-domains.ts',
]);
const require = createRequire(import.meta.url);

/**
 * Recursively collect all source files under `dir` matching `HASHED_EXTENSIONS`,
 * returning paths sorted canonically by POSIX relative path.
 */
async function collectHashableFiles(rootDir, excludedPaths) {
  const collected = [];
  const walk = async (dir) => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return;
    }
    const subdirs = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(fullPath);
      } else if (entry.isFile()) {
        if (excludedPaths.has(fullPath)) continue;
        if (!HASHED_EXTENSIONS.has(path.extname(entry.name))) continue;
        collected.push(fullPath);
      }
    }
    if (subdirs.length > 0) {
      await Promise.all(subdirs.map(walk));
    }
  };
  await walk(rootDir);
  return collected;
}

/**
 * Compute a SHA-256 hex digest of a single file, or null when missing/unreadable.
 */
async function hashFileOrNull(filePath) {
  try {
    const buf = await fs.readFile(filePath);
    return createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Compute a deterministic SHA-256 fingerprint across the generator script,
 * source inputs (including imported defaults), and dependency metadata.
 */
export async function computeDomainsIndexInputHash(options = {}) {
  const scriptPath = options.scriptPath ?? SCRIPT_PATH;
  const domainsDir = options.domainsDir ?? DOMAINS_DIR;
  const registryDir = options.registryDir ?? REGISTRY_DIR;
  const rootDir = options.rootDir ?? path.resolve('.');

  // A definition can import defaults from constants, modules, or the SDK.
  // Hash the source trees conservatively, but never hash our own outputs.
  const sourceRoot = path.resolve(rootDir, 'src');
  const roots = [sourceRoot, path.resolve(rootDir, 'packages/extension-sdk/src')];
  for (const dir of [domainsDir, registryDir]) {
    if (path.relative(sourceRoot, dir).startsWith('..')) roots.push(dir);
  }
  const outputs = new Set(
    Array.from(GENERATED_BASENAMES, (name) => path.resolve(registryDir, name)),
  );
  const inputs = await Promise.all(roots.map((dir) => collectHashableFiles(dir, outputs)));
  const metadata = ['package.json', 'pnpm-lock.yaml', 'tsconfig.json']
    .map((file) => path.resolve(rootDir, file))
    .filter((file) => existsSync(file));
  const allFiles = [scriptPath, ...inputs.flat(), ...metadata]
    .map((filePath) => ({
      filePath,
      relKey: path.relative(rootDir, filePath).replace(/\\/g, '/'),
    }))
    .toSorted((a, b) => (a.relKey < b.relKey ? -1 : a.relKey > b.relKey ? 1 : 0));

  const batchSize = 64;
  const hash = createHash('sha256');
  hash.update(`v${CACHE_SCHEMA_VERSION}\0`);
  hash.update(JSON.stringify(CATALOG_DEFAULTS.map((name) => process.env[name] ?? null)));
  for (let i = 0; i < allFiles.length; i += batchSize) {
    const batch = allFiles.slice(i, i + batchSize);
    const contents = await Promise.all(
      batch.map(async ({ filePath, relKey }) => ({
        relKey,
        bytes: await fs.readFile(filePath),
      })),
    );
    for (const { relKey, bytes } of contents) {
      hash.update(relKey);
      hash.update('\0');
      hash.update(bytes);
      hash.update('\0');
    }
  }
  return hash.digest('hex');
}

/**
 * Verify whether cached metadata matches `inputHash` and every generated output
 * file still exists with its recorded digest.
 */
export async function isDomainsIndexCacheHit(inputHash, options = {}) {
  const cacheFile = options.cacheFile ?? CACHE_FILE;
  const outputFiles = options.outputFiles ?? [OUT_FILE, CATALOG_OUT_FILE, TOOL_DOMAIN_OUT_FILE];

  let cached;
  try {
    cached = JSON.parse(await fs.readFile(cacheFile, 'utf-8'));
  } catch {
    return false;
  }

  if (
    !cached ||
    cached.version !== CACHE_SCHEMA_VERSION ||
    cached.inputHash !== inputHash ||
    !Array.isArray(cached.outputHashes) ||
    cached.outputHashes.length !== outputFiles.length
  ) {
    return false;
  }

  const actualHashes = await Promise.all(outputFiles.map((filePath) => hashFileOrNull(filePath)));
  for (let i = 0; i < outputFiles.length; i++) {
    if (!actualHashes[i] || actualHashes[i] !== cached.outputHashes[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Persist input + generated output digests to the local build cache.
 */
export async function writeDomainsIndexCache(inputHash, options = {}) {
  const cacheFile = options.cacheFile ?? CACHE_FILE;
  const outputFiles = options.outputFiles ?? [OUT_FILE, CATALOG_OUT_FILE, TOOL_DOMAIN_OUT_FILE];

  const outputHashes = await Promise.all(outputFiles.map((filePath) => hashFileOrNull(filePath)));
  if (outputHashes.some((h) => !h)) return;

  await fs.mkdir(path.dirname(cacheFile), { recursive: true });
  await fs.writeFile(
    cacheFile,
    JSON.stringify(
      {
        version: CACHE_SCHEMA_VERSION,
        inputHash,
        outputHashes,
      },
      null,
      2,
    ) + '\n',
    'utf-8',
  );
}

// The catalog embeds a JSON.stringify blob, which is not oxfmt-style (double
// quotes, quoted keys). Lefthook pre-commit formats staged .ts files, so the
// committed copy is always oxfmt-formatted — reformat generated output here to
// match, otherwise every build rewrites ~55k lines and dirties the worktree.
// generated-domains.ts is already emitted oxfmt-clean; formatting it is a no-op.
function formatGeneratedFiles() {
  const bin = path.resolve(
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'oxfmt.cmd' : 'oxfmt',
  );
  if (!existsSync(bin)) {
    console.warn('[generate-domains-index] oxfmt not found; generated files left unformatted.');
    return;
  }
  const result = spawnSync(bin, [OUT_FILE, CATALOG_OUT_FILE, TOOL_DOMAIN_OUT_FILE, '--write'], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    const details = [result.stderr, result.stdout].filter(Boolean).join('\n').trim();
    console.warn(
      `[generate-domains-index] oxfmt failed (status=${result.status}); generated files left unformatted.${details ? `\n${details}` : ''}`,
    );
  }
}

const catalogProbe = `
import { initRegistry, getAllManifests, getAllRegistrations } from './src/server/registry/index.ts';

(async () => {
  await initRegistry();
  const sceneKeywords = new Map();
  for (const manifest of getAllManifests()) {
    for (const [toolName, keywords] of Object.entries(manifest.sceneKeywords ?? {})) {
      sceneKeywords.set(toolName, keywords);
    }
  }
  const entries = [...getAllRegistrations()]
    .map((registration) => ({
      tool: registration.tool,
      domain: registration.domain,
      ...(registration.profiles ? { profiles: registration.profiles } : {}),
      ...(sceneKeywords.has(registration.tool.name)
        ? { sceneKeywords: sceneKeywords.get(registration.tool.name) }
        : {}),
    }))
    .sort((a, b) => a.tool.name.localeCompare(b.tool.name));
  const domainToolCounts = {};
  for (const entry of entries) {
    domainToolCounts[entry.domain] = (domainToolCounts[entry.domain] ?? 0) + 1;
  }
  console.log(JSON.stringify({ entries, domainToolCounts }));
})();
`;

/**
 * Extract a string value from a const assignment like:
 *   const DEP_KEY = 'browserHandlers' as const;
 *   const DEP_KEY = 'adbBridgeHandlers';
 */
function extractConstString(source, varName) {
  // Try const DEP_KEY = '...'
  const re = new RegExp('const\\s+' + varName + '\\s*=\\s*[\'"]([^\'"]+)[\'"]');
  const m = source.match(re);
  if (m) return m[1];
  return null;
}

function extractObjectString(source, propName) {
  const re = new RegExp(propName + '\\s*:\\s*[\'"]([^\'"]+)[\'"]');
  const m = source.match(re);
  return m ? m[1] : null;
}

function extractConstArray(source, varName) {
  const re = new RegExp(`const\\s+${varName}\\s*=\\s*\\[([^\\]]*)\\]`);
  const m = source.match(re);
  if (!m) return null;
  return m[1]
    .split(',')
    .map((s) => s.trim().replace(/['"`]/g, ''))
    .filter(Boolean);
}

/**
 * Extract an array literal from source like:
 *   profiles: ['workflow', 'full'],
 */
function extractStringArray(searchSource, propName, fullSource = searchSource) {
  const re = new RegExp(`${propName}\\s*:\\s*\\[([^\\]]*)\\]`);
  const m = searchSource.match(re);
  if (m) {
    return m[1]
      .split(',')
      .map((s) => s.trim().replace(/['"`]/g, ''))
      .filter(Boolean);
  }

  const constRef = searchSource.match(new RegExp(`${propName}\\s*:\\s*([A-Z0-9_]+)`));
  if (!constRef) return [];

  return extractConstArray(fullSource, constRef[1]) ?? [];
}

/**
 * Format an object property key, quoting it only when it isn't a valid JS
 * identifier (e.g. 'adb-bridge'). Matches oxfmt's as-needed quote style so
 * regenerated output stays format-clean and produces no diff on rebuild.
 */
function formatPropertyKey(key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : `'${key}'`;
}

function formatLoaderEntry(e) {
  const profilesStr = e.profiles.map((p) => `'${p}'`).join(', ');
  const secondaryStr = e.secondaryDepKeys.map((k) => `'${k}'`).join(', ');
  const singleLine = `  { domain: '${e.domain}', depKey: '${e.depKey}', profiles: [${profilesStr}] as const, secondaryDepKeys: [${secondaryStr}] as const, load: () => import('../domains/${e.directory}/manifest.js') },`;
  if (singleLine.length <= 120) return singleLine;
  return [
    `  {`,
    `    domain: '${e.domain}',`,
    `    depKey: '${e.depKey}',`,
    `    profiles: [${profilesStr}] as const,`,
    `    secondaryDepKeys: [${secondaryStr}] as const,`,
    `    load: () => import('../domains/${e.directory}/manifest.js'),`,
    `  },`,
  ].join('\n');
}

async function main() {
  const force =
    process.argv.includes('--force') ||
    process.env.FORCE_DOMAINS_INDEX === '1' ||
    process.env.FORCE_DOMAINS_INDEX === 'true';

  // The probe may read local overrides via dotenv. Never cache a local .env build.
  const inputHash = existsSync(path.resolve('.env')) ? null : await computeDomainsIndexInputHash();
  if (!force && inputHash && (await isDomainsIndexCacheHit(inputHash))) {
    console.log(
      `[generate-domains-index] Manifests unchanged (hash=${inputHash.slice(0, 12)}); skipping regeneration.`,
    );
    return;
  }

  const entries = await fs.readdir(DOMAINS_DIR, { withFileTypes: true });
  const domains = [];

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const manifestPathTs = path.join(DOMAINS_DIR, entry.name, 'manifest.ts');
      const manifestPathJs = path.join(DOMAINS_DIR, entry.name, 'manifest.js');
      const found =
        (await fs
          .stat(manifestPathTs)
          .then((s) => s.isFile())
          .catch(() => false)) ||
        (await fs
          .stat(manifestPathJs)
          .then((s) => s.isFile())
          .catch(() => false));
      if (found) {
        domains.push(entry.name);
      }
    }
  }

  const loaderEntries = [];

  for (const domain of domains) {
    const manifestPath = path.join(DOMAINS_DIR, domain, 'manifest.ts');
    let source = '';
    try {
      source = await fs.readFile(manifestPath, 'utf-8');
    } catch {
      continue;
    }

    // Follow re-exports: "export { default } from './handlers/impl'"
    if (!source.includes('DEP_KEY') && !source.includes('depKey')) {
      const reexportMatch = source.match(/from\s+['"]\.\/([^'"]+)['"]/);
      if (reexportMatch) {
        const implPath = path.join(DOMAINS_DIR, domain, reexportMatch[1] + '.ts');
        try {
          source = await fs.readFile(implPath, 'utf-8');
        } catch {
          /* keep original source */
        }
      }
    }

    const manifestStart = source.indexOf('const manifest');
    const manifestSource = manifestStart >= 0 ? source.slice(manifestStart) : source;

    const manifestDomain =
      extractConstString(source, 'DOMAIN') ?? extractObjectString(source, 'domain') ?? domain;
    const depKey =
      extractConstString(source, 'DEP_KEY') ??
      extractObjectString(manifestSource, 'depKey') ??
      `${domain}Handlers`;
    const profiles = extractStringArray(manifestSource, 'profiles', source);
    const secondaryDepKeys = extractStringArray(manifestSource, 'secondaryDepKeys', source);

    loaderEntries.push({
      directory: domain,
      domain: manifestDomain,
      depKey,
      profiles: profiles.length > 0 ? profiles : ['full'],
      secondaryDepKeys,
    });
  }

  const loaders = loaderEntries.map(formatLoaderEntry).join('\n');

  const array = `\nexport const generatedManifestLoaders = [\n${loaders}\n] as const;`;
  const content = `// AUTO-GENERATED BY scripts/generate/domains-index.mjs\n// DO NOT EDIT DIRECTLY\n${array}\n`;
  const metaLines = loaderEntries.map(
    (e) => `  ${formatPropertyKey(e.domain)}: [${e.profiles.map((p) => `'${p}'`).join(', ')}],`,
  );
  const metaExport = `\n/** Domains included in each profile tier (derived at build time from manifest sources). */\nexport const DOMAIN_PROFILE_MAP: Readonly<Record<string, readonly string[]>> = {\n${metaLines.join('\n')}\n};\n`;

  // The probe imports this loader file, so write it once before loading registrations.
  await fs.writeFile(OUT_FILE, content + metaExport, 'utf-8');

  const tsxPackagePath = require.resolve('tsx/package.json');
  const tsxCliPath = path.join(path.dirname(tsxPackagePath), 'dist', 'cli.mjs');
  const probe = spawnSync(process.execPath, [tsxCliPath, '--eval', catalogProbe], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      JSHOOK_REGISTRY_PLATFORM: 'win32',
      LOG_LEVEL: 'error',
    },
  });
  if (probe.status !== 0) {
    const details = [probe.stderr, probe.stdout].filter(Boolean).join('\n').trim();
    throw new Error(`Failed to generate tool search catalog.${details ? `\n${details}` : ''}`);
  }
  const catalog = JSON.parse(probe.stdout.trim());
  const countLines = Object.entries(catalog.domainToolCounts)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([domain, count]) => `  ${formatPropertyKey(domain)}: ${count},`);
  const countExport = `\n/** Built-in tool counts by domain, available without importing manifests. */\nexport const DOMAIN_TOOL_COUNT_MAP: Readonly<Record<string, number>> = {\n${countLines.join('\n')}\n};\n`;
  await fs.writeFile(OUT_FILE, content + metaExport + countExport, 'utf-8');

  const catalogSource = `// AUTO-GENERATED BY scripts/generate/domains-index.mjs\n// DO NOT EDIT DIRECTLY\nimport type { Tool } from '@modelcontextprotocol/server';\n\nexport interface GeneratedToolCatalogEntry {\n  readonly tool: Tool;\n  readonly domain: string;\n  readonly profiles?: readonly ('search' | 'workflow' | 'full')[];\n  readonly sceneKeywords?: readonly string[];\n}\n\nexport const GENERATED_TOOL_CATALOG = ${JSON.stringify(catalog.entries, null, 2)} as unknown as readonly GeneratedToolCatalogEntry[];\n`;
  await fs.writeFile(CATALOG_OUT_FILE, catalogSource, 'utf-8');

  const toolDomainPairs = catalog.entries.map((entry) => [entry.tool.name, entry.domain]);
  const domainNames = [...new Set(catalog.entries.map((entry) => entry.domain))].toSorted((a, b) =>
    a.localeCompare(b),
  );
  const toolDomainSource = `// AUTO-GENERATED BY scripts/generate/domains-index.mjs
// DO NOT EDIT DIRECTLY

/**
 * Tool name -> owning domain, for every built-in tool.
 *
 * Compact form of \`GENERATED_TOOL_CATALOG\`: that catalog embeds every tool's
 * JSON schema (~900 KB) and is loaded lazily by the search index, so callers
 * that only need the domain must import this map instead.
 *
 * Generated on purpose rather than hand-maintained: a parallel copy of the
 * registry rots silently when a tool or a domain is renamed, and nothing fails
 * until a workflow silently stops being suggestible.
 */
export const GENERATED_TOOL_DOMAIN_MAP: Readonly<Record<string, string>> = ${JSON.stringify(Object.fromEntries(toolDomainPairs), null, 2)};

/** Every domain that owns at least one built-in tool, sorted. */
export const GENERATED_DOMAIN_NAMES: readonly string[] = ${JSON.stringify(domainNames, null, 2)};
`;
  await fs.writeFile(TOOL_DOMAIN_OUT_FILE, toolDomainSource, 'utf-8');
  formatGeneratedFiles();
  if (inputHash) {
    await writeDomainsIndexCache(inputHash).catch(() => {
      console.warn('[generate-domains-index] Could not persist build cache; outputs are current.');
    });
  }
  console.log(
    `[generate-domains-index] Generated registry with ${domains.length} domains and ${catalog.entries.length} search entries.`,
  );
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH);

if (isMain) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
