import { beforeAll, describe, expect, it } from 'vitest';
import { initRegistry } from '@server/registry/index';
import { ToolSearchEngine } from '@server/search/ToolSearchEngineImpl';

/**
 * Chinese queries are the primary input language of this project's users, and
 * every tool name/description is English — the only bridge is the CJK alias
 * table in `src/config/search-defaults.ts`. These cases pin that bridge against
 * the real catalog: if an alias group loses a term, or the out-of-domain gate
 * starts counting CJK characters as unknown vocabulary again (which rejected
 * every 4+ character Chinese query), the query matches nothing and this fails.
 *
 * The expectations are domains, not tool names, so adding tools inside a domain
 * does not invalidate them.
 */
const CASES: ReadonlyArray<{ query: string; domains: readonly string[] }> = [
  { query: '抓包', domains: ['network'] },
  { query: '断点调试', domains: ['debugger'] },
  { query: '单步执行', domains: ['debugger'] },
  { query: '脱壳反混淆', domains: ['core', 'transform'] },
  { query: '内存扫描', domains: ['memory'] },
  { query: '指针链', domains: ['memory'] },
  { query: '截图', domains: ['browser', 'adb-bridge'] },
  { query: '安装安卓应用', domains: ['adb-bridge'] },
  { query: '拦截修改响应体', domains: ['network'] },
  { query: '时间旅行调试', domains: ['trace'] },
  { query: '系统调用跟踪', domains: ['syscall-hook'] },
  { query: 'wasm 反编译', domains: ['wasm'] },
  { query: '堆快照分析', domains: ['v8-inspector'] },
  { query: '点击元素', domains: ['browser'] },
];

let engine: ToolSearchEngine;
let domainOf: (name: string) => string | null;

describe('search/CJK query retrieval', () => {
  beforeAll(async () => {
    await initRegistry('full');
    const catalog = await import('@server/ToolCatalog');
    engine = new ToolSearchEngine(catalog.allTools);
    domainOf = (name: string) => catalog.getToolDomain(name) ?? null;
  });

  for (const { query, domains } of CASES) {
    it(`routes "${query}" into ${domains.join('|')}`, async () => {
      const results = await engine.search(query, 3);

      expect(results.length).toBeGreaterThan(0);
      expect(results.some((r) => domains.includes(domainOf(r.name) ?? ''))).toBe(true);
    });
  }

  it('never rejects a CJK query outright when its alias tokens are in vocabulary', async () => {
    // Six CJK characters used to count as six unknown vocabulary items, so the
    // out-of-domain gate (unknown >= 4) returned [] before ranking ran.
    const results = await engine.search('系统调用跟踪与内核态采样', 5);

    expect(results.length).toBeGreaterThan(0);
  });
});
