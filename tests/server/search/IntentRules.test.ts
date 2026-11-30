/**
 * Curated intent rules ship enabled, so they re-rank every query that matches
 * them. Each rule exists because a measured query ranked the right answer out
 * of the top 10; these assertions pin both halves — the routed query lands on
 * the routed tool, and the neighbouring query that only *looks* similar is left
 * alone.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_SEARCH_CONFIG } from '@src/config/search-defaults';
import type { Tool } from '@modelcontextprotocol/server';
import { getAllManifests, initRegistry } from '@server/registry';
import { IntentBoostImpl } from '@server/search/IntentBoost';
import { ToolSearchEngine } from '@server/search/ToolSearchEngineImpl';

/**
 * Third element is the form a rule is written against; it differs from the
 * query only where the query is deliberately misspelled, because intent
 * matching sees both the typed and the corrected text.
 */
const routed = (query: string, expectedTop1: string, ruleForm = query) =>
  [query, expectedTop1, ruleForm] as const;

// Mirrors the syscall-hook manifest gate: the direct-NT tools are registered
// only when the effective registry platform is win32. Linux CI cannot route to
// a tool that is not in the catalog.
const configuredRegistryPlatform = process.env['JSHOOK_REGISTRY_PLATFORM'];
const EFFECTIVE_REGISTRY_PLATFORM =
  configuredRegistryPlatform === 'win32' ||
  configuredRegistryPlatform === 'linux' ||
  configuredRegistryPlatform === 'darwin'
    ? configuredRegistryPlatform
    : process.platform;
const HAS_WIN32_SYSCALL_TOOLS = EFFECTIVE_REGISTRY_PLATFORM === 'win32';

const ROUTED = [
  routed('show me who called this function', 'get_call_stack'),
  routed('open browser for automation', 'browser_launch'),
  routed('hook every call to this function', 'manage_hooks'),
  routed('navigate to the login page', 'page_navigate'),
  // Typo form: intent matching runs on the corrected text too.
  routed('nagivate page', 'page_navigate', 'navigate page'),
  routed('decode fields from binary packet', 'proto_infer_fields'),
  routed('send the same API request again', 'network_replay_request'),
  routed('check which TLS versions the server accepts', 'tls_probe_endpoint'),
  routed('what evidence has been collected for this URL', 'evidence_query'),
  routed('extract a single function body from the bundle', 'extract_function_tree'),
  // Sibling-precision rules: the family was right, the specific tool was not.
  routed('pause JavaScript execution', 'debugger_pause'),
  routed('step over the current line of code', 'debugger_step'),
  routed('execute an extension workflow', 'run_extension_workflow'),
  routed('install a plugin from the registry', 'install_extension'),
  routed('modify a request before it is sent', 'network_intercept'),
  ...(HAS_WIN32_SYSCALL_TOOLS
    ? [routed('resolve the syscall number for a Windows native API', 'syscall_resolve_ssn')]
    : []),
  routed('summarize how many syscalls each thread made', 'syscall_get_stats'),
  routed('extract the wasm module the page loaded', 'wasm_dump'),
  routed('capture the gRPC calls the app makes', 'grpc_monitor'),
  // Chinese listing task: the CJK alias table expands 捕获 to capture/collect,
  // which otherwise routes to the interception tools instead of the reader.
  routed(
    '获取当前页面 network 面板捕获的所有网络请求列表（URL、状态码、响应体）',
    'network_get_requests',
  ),
];

// Same verbs and nouns, different task: the rules must not claim these.
const DECOYS = [
  'open a file from disk',
  'list hooks installed in the target process',
  'show the call graph of the bundle',
  'instrument the network layer',
  'navigate the AST',
  'decode a base64 string',
  'send a GET request without retrying',
  'check the TLS certificate chain',
  'export the evidence graph as markdown',
  // Same domain, no matching verb — the sibling rules must stay quiet.
  'resume execution after the breakpoint',
  'list extension workflows',
  'turn this wasm module back into readable code',
  'read the syscall event log',
  'list installed plugins',
  'capture the network requests',
  'inspect the gRPC message schema',
  // Chinese but a different task: replaying one request is not listing them.
  '重放刚才的请求',
];

describe('default intent boost rules', () => {
  let engine: ToolSearchEngine;
  let boost: IntentBoostImpl;
  let tools: Tool[];
  let domains: Map<string, string>;

  beforeAll(async () => {
    await initRegistry();
    // Registry corpus, not the fixture: the rules ship against the 743 real
    // tools, and two of them (protocol field inference, evidence graph) only
    // make sense where the competing tools exist.
    tools = [];
    domains = new Map<string, string>();
    for (const manifest of getAllManifests()) {
      for (const registration of manifest.registrations) {
        tools.push(registration.tool);
        domains.set(registration.tool.name, manifest.domain);
      }
    }
    engine = new ToolSearchEngine(tools, domains, undefined, undefined, {
      ...DEFAULT_SEARCH_CONFIG,
    });
    boost = new IntentBoostImpl();
  });

  it('compiles every shipped rule', () => {
    // A rejected pattern compiles to nothing and the rule silently disappears;
    // compileSafeRegex refuses quantified groups whose text ends in a quantifier.
    expect(DEFAULT_SEARCH_CONFIG.intentToolBoostRules).toHaveLength(19);
    const compiled = IntentBoostImpl.compileIntentToolBoostRules([
      ...DEFAULT_SEARCH_CONFIG.intentToolBoostRules,
    ]);
    expect(compiled).toHaveLength(DEFAULT_SEARCH_CONFIG.intentToolBoostRules.length);
  });

  it.each(ROUTED)('ranks %s first with %s', async (query, expected, ruleForm) => {
    const bonuses = boost.resolveIntentToolBonuses(ruleForm);
    expect(bonuses.has(expected)).toBe(true);
    const results = await engine.search(query, 5);
    expect(results[0]!.name).toBe(expected);
  });

  it.each(DECOYS)('leaves %s unrouted', (query) => {
    expect(boost.resolveIntentToolBonuses(query).size).toBe(0);
  });

  it('replays the intent pin identically on a cache hit', async () => {
    // Fresh engine so the first call is a real miss; the second is served from
    // the query cache, whose entry must carry the resolved bonuses — the pin
    // runs after re-ranking, so recomputing nothing would drop it.
    const fresh = new ToolSearchEngine([...tools], new Map(domains), undefined, undefined, {
      ...DEFAULT_SEARCH_CONFIG,
    });
    const query = 'hook every call to this function';
    const first = (await fresh.search(query, 10)).map((result) => result.name);
    const second = (await fresh.search(query, 10)).map((result) => result.name);

    expect(second).toEqual(first);
  });
});
