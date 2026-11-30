import { beforeAll, describe, expect, it } from 'vitest';
import { initRegistry } from '@server/registry/index';
import { loadSearchCatalog } from '@server/registry/SearchCatalog';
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
  { query: '读取局部变量', domains: ['debugger'] },
  { query: '调用堆栈', domains: ['debugger'] },
  { query: '暂停脚本执行', domains: ['debugger'] },
  { query: '内存读取', domains: ['memory'] },
  { query: '修改内存数值', domains: ['memory'] },
  { query: '格式化压缩代码', domains: ['transform'] },
  { query: '抽象语法树', domains: ['transform'] },
  { query: '启动无头浏览器', domains: ['browser'] },
  { query: '填写网页表单', domains: ['browser'] },
  { query: '等待元素出现', domains: ['browser'] },
  { query: '控制台错误', domains: ['network', 'browser'] },
  { query: '反编译 wasm 模块', domains: ['wasm'] },
  { query: 'wasm 内存', domains: ['wasm'] },
  { query: '列出安卓设备', domains: ['adb-bridge'] },
  { query: '手机日志', domains: ['adb-bridge'] },
  { query: '状态码统计', domains: ['network'] },
  { query: '修改响应体', domains: ['network'] },
  { query: '解析 HTTP2 帧', domains: ['network'] },
  { query: 'TLS 指纹', domains: ['network'] },
  { query: '进程列表', domains: ['process'] },
  { query: '枚举进程模块', domains: ['process', 'binary-instrument'] },
  { query: '读取进程内存', domains: ['memory'] },
  { query: '搜索代码', domains: ['core'] },
  { query: '安装扩展', domains: ['maintenance', 'extension-registry'] },
];

const TOP1_CASES: ReadonlyArray<readonly [query: string, tool: string]> = [
  ['统计请求状态码', 'network_get_stats'],
  ['修改响应体', 'network_intercept'],
  ['导出 HAR 文件', 'network_export_har'],
  ['断点调试', 'breakpoint'],
  ['查看函数调用栈', 'get_call_stack'],
  ['修改内存数值', 'memory_write_value'],
  ['启动无头浏览器', 'browser_launch'],
  ['等待元素出现', 'page_wait_for_selector'],
  ['列出安卓设备', 'adb_device_list'],
  ['抓取手机日志', 'adb_logcat_query'],
  ['TLS 指纹', 'network_tls_fingerprint'],
  ['解析 HTTP2 帧', 'http2_frame_parse'],
  ['读取进程内存', 'memory_read'],
  ['搜索代码', 'search_in_scripts'],
];

let engine: ToolSearchEngine;
let domainOf: (name: string) => string | null;

describe('search/CJK query retrieval', () => {
  beforeAll(async () => {
    await initRegistry('full');
    const catalog = await loadSearchCatalog();
    engine = new ToolSearchEngine(
      [...catalog.toolByName.values()],
      catalog.domainByToolName,
      undefined,
      undefined,
      undefined,
      catalog.sceneKeywordsByToolName,
    );
    domainOf = (name: string) => catalog.domainByToolName.get(name) ?? null;
  });

  for (const { query, domains } of CASES) {
    it(`routes "${query}" into ${domains.join('|')}`, async () => {
      const results = await engine.search(query, 3);

      expect(results.length).toBeGreaterThan(0);
      expect(results.some((r) => domains.includes(domainOf(r.name) ?? ''))).toBe(true);
    });
  }

  for (const [query, tool] of TOP1_CASES) {
    it(`ranks "${query}" first as ${tool}`, async () => {
      const results = await engine.search(query, 5);
      expect(results[0]?.name).toBe(tool);
    });
  }

  it('never rejects a CJK query outright when its alias tokens are in vocabulary', async () => {
    // Six CJK characters used to count as six unknown vocabulary items, so the
    // out-of-domain gate (unknown >= 4) returned [] before ranking ran.
    const results = await engine.search('系统调用跟踪与内核态采样', 5);

    expect(results.length).toBeGreaterThan(0);
  });
});
