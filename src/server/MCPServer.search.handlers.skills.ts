/**
 * Skills as TOOLS, for clients that cannot read MCP resources.
 *
 * The SEP-2640 extension already serves every skill as `skill://jshook/<path>`
 * plus `skills/list` / `skills/get` methods. Clients that only implement
 * `tools/*` (a large share of the field) therefore never see the guides that
 * explain how to use this server. These two meta-tools expose the SAME loaded
 * source — catalog for membership/descriptions, its `SkillFiles` adapter for
 * content — so there is no second reader to drift from the resource surface.
 *
 * Kept out of the searchable domain catalog on purpose: they are bootstrap
 * aids, registered in every profile, and must not compete with real tool
 * matches for a top-k slot.
 */

import type { Skill } from '@modelcontextprotocol/server/ext/skills';
import type { MCPServerContext } from '@server/MCPServer.context';
import { argString } from '@server/domains/shared/parse-args';
import { R } from '@server/domains/shared/ResponseBuilder';
import { ToolError } from '@errors/ToolError';
import { PrerequisiteError } from '@errors/PrerequisiteError';
import type { ToolResponse } from '@server/types';
import type { LoadedJshookSkills } from '@server/skills/skills-extension';

/** `skill://jshook/<skill>/SKILL.md` → what the file adapter reads. */
const SKILL_URI_ROOT = 'skill://jshook/';

const DISABLED_MESSAGE =
  'skills are disabled: MCP_SKILLS_DIR is "off", points at a missing directory, or skills failed to load';

async function requireSource(ctx: MCPServerContext): Promise<LoadedJshookSkills> {
  const source = await ctx.skillsSourcePromise;
  if (source === null || source === undefined) throw new PrerequisiteError(DISABLED_MESSAGE);
  return source;
}

function findByName(entries: readonly Skill[], name: string): Skill | undefined {
  const wanted = name.toLowerCase();
  return entries.find(
    (entry) =>
      entry.frontmatter.name.toLowerCase() === wanted || entry.uri.toLowerCase() === wanted,
  );
}

/** UTF-8 round-trip test: binary files come back as base64 instead of mojibake. */
function decodeFile(bytes: Uint8Array): { text: string } | { base64: string } {
  const text = Buffer.from(bytes).toString('utf8');
  const raw = Buffer.from(bytes);
  return Buffer.from(text, 'utf8').equals(raw) ? { text } : { base64: raw.toString('base64') };
}

export async function handleListSkills(
  ctx: MCPServerContext,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  const source = await requireSource(ctx);
  const filter = argString(args, 'filter')?.trim().toLowerCase() ?? '';
  const skills = source.catalog.entries
    .filter(
      (entry) =>
        filter === '' ||
        entry.frontmatter.name.toLowerCase().includes(filter) ||
        entry.frontmatter.description.toLowerCase().includes(filter),
    )
    .map((entry) => ({
      name: entry.frontmatter.name,
      description: entry.frontmatter.description,
      uri: entry.uri,
      // Metadata only: the guides run 2-30 KiB each, and an agent that asked
      // for the index must not pay for all of them.
      files: entry.resources === 'dynamic' ? 'dynamic' : entry.resources.length,
    }));
  return R.ok()
    .set('count', skills.length)
    .set('total', source.catalog.entries.length)
    .set('skills', skills)
    .json();
}

export async function handleGetSkill(
  ctx: MCPServerContext,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  const source = await requireSource(ctx);
  const name = argString(args, 'name')?.trim();
  if (!name) {
    throw new ToolError('VALIDATION', 'name is required (see list_skills)', {
      toolName: 'get_skill',
    });
  }
  const entry = findByName(source.catalog.entries, name);
  if (entry === undefined) {
    throw new ToolError('NOT_FOUND', `no skill named "${name}"`, {
      toolName: 'get_skill',
      details: { available: source.catalog.entries.map((candidate) => candidate.frontmatter.name) },
    });
  }

  // `path` reaches a skill's secondary files without the caller knowing the
  // URI layout. Membership is checked against the published entry (never the
  // filesystem), so a path cannot escape the skill's own directory.
  const requested = argString(args, 'path')?.trim().replace(/^\/+/, '') ?? '';
  const uri = requested === '' ? entry.uri : entry.uri.replace(/SKILL\.md$/, '') + requested;
  if (entry.resources !== 'dynamic' && !entry.resources.some((file) => file.uri === uri)) {
    throw new ToolError(
      'NOT_FOUND',
      `skill "${entry.frontmatter.name}" has no file "${requested}"`,
      {
        toolName: 'get_skill',
        details: { uri, files: entry.resources.map((file) => file.uri) },
      },
    );
  }
  const adapterPath = uri.startsWith(SKILL_URI_ROOT) ? uri.slice(SKILL_URI_ROOT.length) : null;
  if (adapterPath === null) {
    throw new ToolError('RUNTIME', `skill URI outside the served namespace: ${uri}`, {
      toolName: 'get_skill',
    });
  }

  let bytes: Uint8Array;
  try {
    bytes = await source.files.read(adapterPath);
  } catch (error) {
    // The adapter throws for an unknown owner (removed skill directory).
    throw new ToolError('NOT_FOUND', `skill "${entry.frontmatter.name}" could not be read`, {
      toolName: 'get_skill',
      details: { uri },
      cause: error instanceof Error ? error : undefined,
    });
  }
  const decoded = decodeFile(bytes);
  return R.ok().set('name', entry.frontmatter.name).set('uri', uri).merge(decoded).json();
}
