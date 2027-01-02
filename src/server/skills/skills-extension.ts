import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import type { SkillCatalog, SkillFiles } from '@modelcontextprotocol/server/ext/skills';
import { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { runtimeProjectRoot } from '@src/config/env-bootstrap';
import { MCP_SKILLS_DIR } from '@src/constants/server';
import {
  collectPluginSkillDirs,
  collectPluginSkillDirsAsync,
  multiRootSkillFiles,
} from '@server/skills/multi-root-skill-files';
import { logger } from '@utils/logger';

/** URI namespace: skills surface as `skill://jshook/<skill>/...`. */
const SKILL_URI_PREFIX = 'jshook';

/**
 * Resolve the effective skills directory from `MCP_SKILLS_DIR`.
 * Returns `null` when the extension is disabled (`off`, case-insensitive).
 */
export function resolveSkillsDir(configured: string = MCP_SKILLS_DIR): string | null {
  const trimmed = configured.trim();
  if (trimmed.toLowerCase() === 'off') return null;
  if (trimmed === '') return join(runtimeProjectRoot, 'skills');
  return trimmed;
}

/**
 * Full source list for the single catalog: the bundled guides (when present)
 * plus every plugin root's `skills/` folder (convention, see
 * collectPluginSkillDirs). Returns `null` when the extension is disabled or
 * no source directory exists.
 */
export function resolveSkillsDirs(configured: string = MCP_SKILLS_DIR): string[] | null {
  const primary = resolveSkillsDir(configured);
  if (primary === null) return null;
  const dirs: string[] = [];
  if (existsSync(primary)) dirs.push(primary);
  dirs.push(...collectPluginSkillDirs());
  return dirs.length > 0 ? dirs : null;
}

/**
 * Async counterpart of {@link resolveSkillsDirs}. Avoids synchronous `existsSync`
 * calls during `MCPServer` construction while probing primary + plugin roots in parallel.
 */
async function resolveSkillsDirsAsync(
  configured: string = MCP_SKILLS_DIR,
): Promise<string[] | null> {
  const primary = resolveSkillsDir(configured);
  if (primary === null) return null;
  const [primaryExists, pluginDirs] = await Promise.all([
    access(primary).then(
      () => true,
      () => false,
    ),
    collectPluginSkillDirsAsync(),
  ]);
  const dirs: string[] = [];
  if (primaryExists) dirs.push(primary);
  dirs.push(...pluginDirs);
  return dirs.length > 0 ? dirs : null;
}

async function filterExistingDirsAsync(dirs: string[]): Promise<string[]> {
  const checks = await Promise.all(
    dirs.map(async (dir) => {
      try {
        await access(dir);
        return dir;
      } catch {
        return null;
      }
    }),
  );
  return checks.filter((dir): dir is string => dir !== null);
}

/**
 * Load the bundled operation guides plus plugin-contributed skills into one
 * catalog (the SDK allows a single skills extension per server, so all
 * sources merge through multiRootSkillFiles). Returns `null` when disabled or
 * no source directory exists — skills are an optional enhancement and must
 * never block server startup.
 */
/**
 * A loaded catalog together with the adapter it reads through.
 *
 * The adapter is not an implementation detail here: `SkillCatalog` exposes
 * metadata only (`entries`), so anything that needs a skill's TEXT — the
 * `get_skill` tool — must read through the same adapter, with the same
 * path resolution and the same multi-root ownership rules. Rebuilding a
 * second reader over the same directories is how the two surfaces drift.
 */
export interface LoadedJshookSkills {
  readonly catalog: SkillCatalog;
  readonly files: SkillFiles;
}

export async function loadJshookSkillsWithSource(
  skillsDirs?: string[] | null,
): Promise<LoadedJshookSkills | null> {
  const resolvedAutomatically = skillsDirs === undefined;
  const effectiveDirs = resolvedAutomatically ? await resolveSkillsDirsAsync() : skillsDirs;
  if (effectiveDirs === null) {
    logger.info('[skills] extension disabled via MCP_SKILLS_DIR=off');
    return null;
  }
  if (effectiveDirs.length === 0) {
    logger.warn('[skills] no skills directory found, serving without skills');
    return null;
  }
  // When resolved automatically, existence was already verified asynchronously above.
  const existing = resolvedAutomatically
    ? effectiveDirs
    : await filterExistingDirsAsync(effectiveDirs);
  if (existing.length === 0) {
    logger.warn(
      `[skills] none of the skills directories exist, serving without skills: ${effectiveDirs.join(', ')}`,
    );
    return null;
  }
  // Loader failures (unreadable files, malformed SKILL.md under strict
  // validation, IO errors) must not reject: the promise flows into
  // MCPServer.start(), where a rejection would abort startup entirely.
  let catalog: SkillCatalog;
  const files = multiRootSkillFiles(existing);
  try {
    catalog = await SkillsExtension.load(files, {
      prefix: SKILL_URI_PREFIX,
    });
  } catch (err) {
    logger.warn(
      `[skills] failed to load skills, serving without skills: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  logger.info(
    `[skills] loaded ${catalog.entries.length} skills from ${effectiveDirs.length} source(s)`,
  );
  return { catalog, files };
}

/** Catalog only — the shape every caller that does not serve content needs. */
export async function loadJshookSkills(skillsDirs?: string[] | null): Promise<SkillCatalog | null> {
  return (await loadJshookSkillsWithSource(skillsDirs))?.catalog ?? null;
}

/**
 * Attach a loaded catalog to the server shell. Must run before connecting a
 * transport (SDK contract); a failure here degrades to running without skills.
 */
export function attachJshookSkills(mcp: McpServer, catalog: SkillCatalog): void {
  try {
    catalog.attach(mcp);
    logger.info('[skills] extension attached to MCP server');
  } catch (err) {
    logger.warn(
      `[skills] attach failed, continuing without skills: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
