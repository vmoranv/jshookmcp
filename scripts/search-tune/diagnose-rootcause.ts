/**
 * P1 根因诊断: 对每个 hard case 输出 top-5 的完整打分分解，
 * 确认 ranking 失误的真正原因（affinity 误加权 vs exact-match 弱 vs 无 bias）。
 * 单进程直接 import，env 用 SEARCH_* 前缀直接读 constants 默认值。
 */
import { initRegistry, getAllManifests } from '../../src/server/registry/index';
import { ToolSearchEngine } from '../../src/server/search/ToolSearchEngineImpl';

interface Case {
  id: string;
  query: string;
  wantTop: string;
  acceptTop: string[]; // 可接受的 top-1 候选
}

const CASES: Case[] = [
  {
    id: 'sniff-traffic',
    query: 'sniff HTTP traffic',
    wantTop: 'network_enable',
    acceptTop: ['network_enable', 'network_monitor', 'network_get_requests'],
  },
  {
    id: 'nagivate-fuzzy',
    query: 'nagivate page',
    wantTop: 'page_navigate',
    acceptTop: ['page_navigate'],
  },
  {
    id: 'capture-cross',
    query: 'capture',
    wantTop: 'network_enable',
    acceptTop: ['network_enable', 'network_monitor'],
  },
  {
    id: 'tls-key',
    query: 'tls key',
    wantTop: 'tls_keylog_enable',
    acceptTop: ['tls_keylog_enable'],
  },
  {
    id: 'monitor-vague',
    query: 'monitor',
    wantTop: 'network_monitor',
    acceptTop: ['network_monitor'],
  },
];

async function main() {
  await initRegistry();
  const allTools: any[] = [];
  const domainMap = new Map<string, string>();
  for (const m of getAllManifests()) {
    for (const r of m.registrations) {
      allTools.push(r.tool);
      domainMap.set(r.tool.name, m.domain);
    }
  }
  const engine = new ToolSearchEngine(allTools, domainMap, undefined, undefined, undefined);
  // 等向量预热完成，避免 self-RAG quick path 之外的信号未就绪

  for (const c of CASES) {
    const results = await engine.search(c.query, 8);
    const acceptHit = results.findIndex((r) => c.acceptTop.includes(r.name));
    const status =
      acceptHit === 0 ? 'OK(top1)' : acceptHit > 0 ? `weak(rank${acceptHit + 1})` : 'MISS';
    console.log(`\n[${c.id}] "${c.query}" want=${c.wantTop} → ${status}`);
    console.log(
      results
        .slice(0, 5)
        .map(
          (r, i) => `  ${i + 1}. ${r.name.padEnd(34)} score=${r.score.toFixed(3)} dom=${r.domain}`,
        )
        .join('\n'),
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
