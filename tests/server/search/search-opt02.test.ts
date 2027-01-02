import { describe, expect, it, vi } from 'vitest';
import type { Tool } from '@modelcontextprotocol/server';
import { DEFAULT_SEARCH_CONFIG } from '@src/config/search-defaults';
import { ToolSearchEngine } from '@server/search/ToolSearchEngineImpl';
import { ToolMerkleTree, hashToolLeaf } from '@server/search/ToolMerkleWitness';
import { ReRanker } from '@server/search/ReRanker';
import { buildSearchSignature } from '@server/MCPServer.search.helpers';

function makeTools(): Tool[] {
  return [
    {
      name: 'network_get_requests',
      description: 'Inspect captured HTTP network requests and response headers.',
      inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
    },
    {
      name: 'debugger_set_breakpoint',
      description: 'Set a JavaScript breakpoint at a script URL and line number.',
      inputSchema: { type: 'object', properties: { line: { type: 'number' } } },
    },
    {
      name: 'page_navigate',
      description: 'Navigate the current browser page to a target URL.',
      inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
    },
  ];
}

function makeEngine() {
  const domainOverrides = new Map<string, string>([
    ['network_get_requests', 'network'],
    ['debugger_set_breakpoint', 'debugger'],
    ['page_navigate', 'browser'],
  ]);
  return new ToolSearchEngine(
    makeTools(),
    domainOverrides,
    undefined,
    undefined,
    DEFAULT_SEARCH_CONFIG,
  );
}

describe('OPT-02 search cold-start and LRU cache optimizations', () => {
  it('defers ToolMerkleTree construction until getStateRoot() or getToolWitness() is called', async () => {
    const engine = makeEngine();
    expect(Reflect.get(engine, 'merkleTree')).toBeNull();

    // Regular search must not force Merkle tree construction.
    const results = await engine.search('inspect http network requests');
    expect(results.length).toBeGreaterThan(0);
    expect(Reflect.get(engine, 'merkleTree')).toBeNull();

    // First witness / root access builds the tree lazily and verifies cleanly.
    const root = engine.getStateRoot();
    expect(Reflect.get(engine, 'merkleTree')).toBeInstanceOf(ToolMerkleTree);
    const witness = engine.getToolWitness('network_get_requests');
    expect(witness).not.toBeNull();
    expect(ToolMerkleTree.verifyWitness(witness!, root)).toBe(true);
    expect(witness!.leafHash).toBe(
      hashToolLeaf({
        name: 'network_get_requests',
        domain: 'network',
        description: 'Inspect captured HTTP network requests and response headers.',
        inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
      }),
    );
  });

  it('skips ReRanker and query re-tokenization on warm queryCache hits while keeping isActive fresh', async () => {
    const engine = makeEngine();
    const reRanker = Reflect.get(engine, 'reRanker') as ReRanker;
    const bm25Scorer = Reflect.get(engine, 'bm25Scorer') as { tokenise: (q: string) => string[] };

    const first = await engine.search('inspect http network requests', 3);
    expect(first.length).toBeGreaterThan(0);
    expect(first[0]!.isActive).toBe(false);

    const reRankSpy = vi.spyOn(reRanker, 'reRank');
    const tokeniseSpy = vi.spyOn(bm25Scorer, 'tokenise');

    // Warm LRU hit with identical projection args bypasses both reRank and tokenise.
    const second = await engine.search('inspect http network requests', 3);
    expect(second).toEqual(first);
    expect(reRankSpy).not.toHaveBeenCalled();
    expect(tokeniseSpy).not.toHaveBeenCalled();

    // Mutating returned object does not corrupt the cache.
    second[0]!.score = 999;
    const third = await engine.search('inspect http network requests', 3);
    expect(third[0]!.score).toBe(first[0]!.score);
    expect(reRankSpy).not.toHaveBeenCalled();

    // Changing topK replays from preAdjust without re-tokenizing the query.
    const smaller = await engine.search('inspect http network requests', 1);
    expect(smaller.length).toBeLessThanOrEqual(1);
    expect(tokeniseSpy).not.toHaveBeenCalled();
  });

  it('lazily caches ReRanker candidate tokens per tool with zero constructor bloat and identical scores', () => {
    const cachedRanker = new ReRanker();
    cachedRanker.buildFromTools([
      {
        name: 'network_get_requests',
        domain: 'network',
        description: 'Inspect captured HTTP network requests.',
      },
      {
        name: 'page_navigate',
        domain: 'browser',
        description: 'Navigate browser page.',
      },
    ]);
    // Constructor / buildFromTools must NOT eagerly allocate candidate token sets.
    expect((Reflect.get(cachedRanker, 'cachedCandidates') as Map<string, unknown>).size).toBe(0);

    const inputs = [
      {
        toolName: 'network_get_requests',
        score: 4.2,
        domain: 'network',
        description: 'Inspect captured HTTP network requests. watch traffic live',
      },
      {
        toolName: 'page_navigate',
        score: 1.5,
        domain: 'browser',
        description: 'Navigate browser page.',
      },
    ];

    const first = cachedRanker.reRank('watch traffic live', inputs, 2);
    expect((Reflect.get(cachedRanker, 'cachedCandidates') as Map<string, unknown>).size).toBe(2);
    // Second call reuses the lazily cached candidate token sets with identical scores.
    const second = cachedRanker.reRank('watch traffic live', inputs, 2);
    expect(second).toEqual(first);
  });

  it('caches buildSearchSignature when extensions are unchanged and invalidates on updates', () => {
    const extTool = {
      name: 'ext_probe',
      description: 'Original description',
      inputSchema: { type: 'object', properties: { a: { type: 'string' } } },
    };
    const extRecord = { name: 'ext_probe', domain: 'custom', tool: extTool };
    const ctx = {
      extensionToolsByName: new Map([['ext_probe', extRecord]]),
      extensionWorkflowRuntimeById: new Map(),
    } as any;

    const sig1 = buildSearchSignature(ctx);
    const sig2 = buildSearchSignature(ctx);
    expect(sig1).toBe(sig2);

    // Description edit invalidates cached signature.
    extTool.description = 'Updated description';
    const sig3 = buildSearchSignature(ctx);
    expect(sig3).not.toBe(sig1);

    // Workflow count change invalidates cached signature.
    ctx.extensionWorkflowRuntimeById.set('wf-1', {});
    const sig4 = buildSearchSignature(ctx);
    expect(sig4).not.toBe(sig3);
  });
});
