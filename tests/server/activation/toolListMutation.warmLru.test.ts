import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MCPServerContext } from '@server/MCPServer.context';

vi.mock('@src/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@src/constants')>()),
  SEARCH_WARM_SET_CAPACITY: 3,
}));

import { isWarmedTool, noteWarmedTool, touchWarmedTool } from '@server/activation/toolListMutation';

interface WarmTestContext {
  warmedToolNames: Set<string>;
  activatedToolNames: Set<string>;
  router: { removeHandler: (name: string) => void };
}

type WarmCtx = WarmTestContext & MCPServerContext;

function createCtx(): WarmCtx {
  const ctx: WarmTestContext = {
    warmedToolNames: new Set<string>(),
    activatedToolNames: new Set<string>(),
    router: { removeHandler: vi.fn() },
  };
  // The module only reads these three fields; the cast keeps the partial
  // fixture out of the full context shape.
  return ctx as unknown as WarmCtx;
}

describe('activation/toolListMutation warm LRU', () => {
  let ctx: WarmCtx;

  beforeEach(() => {
    ctx = createCtx();
  });

  it('caps the warm set and removes the evicted handler', () => {
    for (const name of ['a', 'b', 'c', 'd']) noteWarmedTool(ctx, name);

    expect([...ctx.warmedToolNames]).toEqual(['b', 'c', 'd']);
    expect(ctx.router.removeHandler).toHaveBeenCalledTimes(1);
    expect(ctx.router.removeHandler).toHaveBeenCalledWith('a');
    expect(isWarmedTool(ctx, 'a')).toBe(false);
    expect(isWarmedTool(ctx, 'd')).toBe(true);
  });

  it('promotes a touched entry so it outlives the next insertion', () => {
    for (const name of ['a', 'b', 'c']) noteWarmedTool(ctx, name);
    touchWarmedTool(ctx, 'a');
    noteWarmedTool(ctx, 'd');

    expect([...ctx.warmedToolNames]).toEqual(['a', 'c', 'd']);
    expect(ctx.router.removeHandler).toHaveBeenCalledWith('b');
  });

  it('re-noting a warm tool promotes it instead of duplicating it', () => {
    for (const name of ['a', 'b', 'c']) noteWarmedTool(ctx, name);
    noteWarmedTool(ctx, 'a');
    noteWarmedTool(ctx, 'd');

    expect([...ctx.warmedToolNames]).toEqual(['a', 'c', 'd']);
    expect(ctx.router.removeHandler).toHaveBeenCalledWith('b');
  });

  it('drops a registered tool from the warm set without touching its handler', () => {
    ctx.activatedToolNames.add('a');
    for (const name of ['a', 'b', 'c', 'd']) noteWarmedTool(ctx, name);

    expect(ctx.warmedToolNames.has('a')).toBe(false);
    expect(ctx.router.removeHandler).not.toHaveBeenCalledWith('a');
    expect([...ctx.warmedToolNames]).toEqual(['b', 'c', 'd']);
  });

  it('shares one recency list per warm set across request-scoped facades', () => {
    const set = new Set<string>();
    const makeFacade = () =>
      ({
        warmedToolNames: set,
        activatedToolNames: new Set<string>(),
        router: { removeHandler: vi.fn() },
      }) as unknown as WarmCtx;
    const first = makeFacade();
    const second = makeFacade();

    noteWarmedTool(first, 'a');
    noteWarmedTool(second, 'b');
    noteWarmedTool(first, 'c');
    noteWarmedTool(second, 'd');

    expect([...set]).toEqual(['b', 'c', 'd']);
    // The facade that inserted the overflowing entry reclaims the oldest one.
    expect(second.router.removeHandler).toHaveBeenCalledWith('a');
  });

  it('ignores touches for names that are not warm', () => {
    noteWarmedTool(ctx, 'a');
    touchWarmedTool(ctx, 'missing');

    expect([...ctx.warmedToolNames]).toEqual(['a']);
    expect(ctx.router.removeHandler).not.toHaveBeenCalled();
  });
});
