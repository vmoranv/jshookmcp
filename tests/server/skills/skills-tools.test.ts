/**
 * `list_skills` / `get_skill` — the tool-shaped fallback for clients that
 * cannot read `skill://` resources.
 *
 * What matters is not that the handlers return something, but that they serve
 * the SAME catalog the extension attached: metadata identical to the resource
 * listing, content identical to the `SKILL.md` on disk, and no path that can
 * reach outside the skill's own directory.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MCPServerContext } from '@server/MCPServer.context';
import {
  loadJshookSkillsWithSource,
  type LoadedJshookSkills,
} from '@server/skills/skills-extension';
import { handleGetSkill, handleListSkills } from '@server/MCPServer.search.handlers.skills';
import { parseJson, getResponseText } from '@tests/test-utils';

const SKILL_MD = `---
name: demo-skill
description: minimal test skill
---

# Demo

Step one.
`;

function makeCtx(source: LoadedJshookSkills | null): MCPServerContext {
  return { skillsSourcePromise: Promise.resolve(source) } as unknown as MCPServerContext;
}

describe('skills as tools', () => {
  let tempRoot = '';

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'jshook-skills-tools-'));
    const skillDir = join(tempRoot, 'demo-skill');
    mkdirSync(join(skillDir, 'references'), { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), SKILL_MD, 'utf8');
    writeFileSync(join(skillDir, 'references', 'api.md'), 'reference body\n', 'utf8');
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('lists names and descriptions without the guide bodies', async () => {
    const ctx = makeCtx(await loadJshookSkillsWithSource([tempRoot]));
    const payload = parseJson<{
      count: number;
      total: number;
      skills: Array<{ name: string; description: string; uri: string; files: number }>;
    }>(getResponseText(await handleListSkills(ctx, {})));

    expect(payload.count).toBe(1);
    expect(payload.skills[0]).toMatchObject({
      name: 'demo-skill',
      description: 'minimal test skill',
      uri: 'skill://jshook/demo-skill/SKILL.md',
    });
    // Two files: SKILL.md + references/api.md. Listing is an index, so the
    // 2-30 KiB bodies must NOT ride along.
    expect(payload.skills[0]!.files).toBe(2);
    expect(JSON.stringify(payload)).not.toContain('Step one.');
  });

  it('filters by name or description', async () => {
    const ctx = makeCtx(await loadJshookSkillsWithSource([tempRoot]));
    const miss = parseJson<{ count: number }>(
      getResponseText(await handleListSkills(ctx, { filter: 'nope' })),
    );
    const hit = parseJson<{ count: number }>(
      getResponseText(await handleListSkills(ctx, { filter: 'MINIMAL' })),
    );
    expect(miss.count).toBe(0);
    expect(hit.count).toBe(1);
  });

  it('returns the guide body for a known skill', async () => {
    const ctx = makeCtx(await loadJshookSkillsWithSource([tempRoot]));
    const payload = parseJson<{ name: string; uri: string; text: string }>(
      getResponseText(await handleGetSkill(ctx, { name: 'demo-skill' })),
    );
    expect(payload.name).toBe('demo-skill');
    expect(payload.uri).toBe('skill://jshook/demo-skill/SKILL.md');
    expect(payload.text).toBe(SKILL_MD);
  });

  it('reads a secondary file by path', async () => {
    const ctx = makeCtx(await loadJshookSkillsWithSource([tempRoot]));
    const payload = parseJson<{ uri: string; text: string }>(
      getResponseText(await handleGetSkill(ctx, { name: 'demo-skill', path: 'references/api.md' })),
    );
    expect(payload.uri).toBe('skill://jshook/demo-skill/references/api.md');
    expect(payload.text).toBe('reference body\n');
  });

  it('refuses a path that is not published by the skill', async () => {
    const ctx = makeCtx(await loadJshookSkillsWithSource([tempRoot]));
    // `..` would otherwise reach a sibling skill directory; membership is
    // checked against the published entry, not the filesystem.
    await expect(
      handleGetSkill(ctx, { name: 'demo-skill', path: '../other/SKILL.md' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('reports an unknown skill name with the available ones', async () => {
    const ctx = makeCtx(await loadJshookSkillsWithSource([tempRoot]));
    await expect(handleGetSkill(ctx, { name: 'missing' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      details: { available: ['demo-skill'] },
    });
  });

  it('requires a name', async () => {
    const ctx = makeCtx(await loadJshookSkillsWithSource([tempRoot]));
    await expect(handleGetSkill(ctx, {})).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('explains why skills are unavailable when the extension is off', async () => {
    const ctx = makeCtx(null);
    await expect(handleListSkills(ctx, {})).rejects.toMatchObject({ code: 'PREREQUISITE' });
    await expect(handleGetSkill(ctx, { name: 'demo-skill' })).rejects.toMatchObject({
      code: 'PREREQUISITE',
    });
  });
});
