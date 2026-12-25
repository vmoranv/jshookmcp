import { existsSync } from 'node:fs';
import { access, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SkillFileEntry, SkillFiles } from '@modelcontextprotocol/server/ext/skills';
import { nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node';
import { readEnvNullableString } from '@src/config/environment';
import {
  DEFAULT_PLUGIN_ROOTS,
  parseRoots,
  resolveRoots,
} from '@server/extensions/ExtensionManager.roots';
import { logger } from '@utils/logger';

/**
 * Skill-name conflict policy across roots: the first root that declares a skill
 * wins; later duplicates are dropped with a warning so one catalog can serve
 * the bundled guides and every plugin's `skills/` folder (the SDK allows only
 * one skills extension per server, so multiple sources must merge into a
 * single catalog through this adapter).
 */
export function multiRootSkillFiles(skillsDirs: string[]): SkillFiles {
  // Lazily built once (single-flight): skill name -> owning directory (first root wins),
  // alongside the set of roots that actually existed during the scan so list('')
  // avoids redundant sync existsSync() checks.
  let indexPromise: Promise<{ ownerIndex: Map<string, number>; existingDirs: Set<number> }> | null =
    null;

  const getIndex = (): Promise<{ ownerIndex: Map<string, number>; existingDirs: Set<number> }> => {
    if (indexPromise) return indexPromise;
    indexPromise = (async () => {
      const scanResults = await Promise.all(
        skillsDirs.map(async (dir, index) => {
          try {
            const entries = await readdir(dir, { withFileTypes: true });
            return { index, dir, entries };
          } catch {
            return null;
          }
        }),
      );
      const ownerIndex = new Map<string, number>();
      const existingDirs = new Set<number>();
      for (const result of scanResults) {
        if (!result) continue;
        existingDirs.add(result.index);
        for (const entry of result.entries) {
          if (!entry.isDirectory()) continue;
          const previous = ownerIndex.get(entry.name);
          if (previous !== undefined) {
            logger.warn(
              `[skills] duplicate skill "${entry.name}" in ${result.dir} ignored — first definition from ${skillsDirs[previous]} wins`,
            );
            continue;
          }
          ownerIndex.set(entry.name, result.index);
        }
      }
      return { ownerIndex, existingDirs };
    })();
    return indexPromise;
  };

  const ownerOf = async (path: string): Promise<SkillFiles | null> => {
    const skillName = path.split('/', 1)[0];
    if (skillName === undefined || skillName === '') return null;
    const { ownerIndex } = await getIndex();
    const index = ownerIndex.get(skillName);
    if (index === undefined) return null;
    return nodeSkillFiles(skillsDirs[index]!);
  };

  return {
    async list(dir) {
      if (dir === '') {
        // Aggregate the roots' native top-level entries (files included, so
        // behavior matches a single root), first root wins on name clashes.
        const seen = new Map<string, SkillFileEntry>();
        const { existingDirs } = await getIndex(); // fire duplicate-skill warnings first
        const presentDirs = skillsDirs.filter((_, index) => existingDirs.has(index));
        const listings = await Promise.all(
          presentDirs.map((dirPath) => nodeSkillFiles(dirPath).list('')),
        );
        for (const entries of listings) {
          for (const entry of entries) {
            if (!seen.has(entry.name)) seen.set(entry.name, entry);
          }
        }
        return [...seen.values()];
      }
      const delegate = await ownerOf(dir);
      if (!delegate) return [];
      return delegate.list(dir);
    },
    async read(path) {
      const delegate = await ownerOf(path);
      if (!delegate) {
        throw new TypeError(`no skill owns path "${path}"`);
      }
      return delegate.read(path);
    },
  };
}

/**
 * Plugin roots from `MCP_PLUGIN_ROOTS` (same env the ExtensionManager reads),
 * resolved the same way so the skills aggregator sees exactly the roots the
 * plugin loader would scan.
 */
export function resolvePluginRoots(): string[] {
  return resolveRoots(
    parseRoots(readEnvNullableString('MCP_PLUGIN_ROOTS') ?? undefined, DEFAULT_PLUGIN_ROOTS),
  );
}

/**
 * Convention: each plugin root may expose a `skills/` folder whose subfolders
 * follow the same SKILL.md layout as the bundled guides. Only existing folders
 * are collected.
 */
export function collectPluginSkillDirs(pluginRoots: string[] = resolvePluginRoots()): string[] {
  return pluginRoots.map((root) => join(root, 'skills')).filter((dir) => existsSync(dir));
}

/**
 * Async counterpart of {@link collectPluginSkillDirs} used on the server
 * startup path so constructor-triggered skill loading performs zero sync FS I/O.
 */
export async function collectPluginSkillDirsAsync(
  pluginRoots: string[] = resolvePluginRoots(),
): Promise<string[]> {
  const candidates = pluginRoots.map((root) => join(root, 'skills'));
  const checks = await Promise.all(
    candidates.map(async (dir) => {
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
