import { describe, it, expect } from 'vitest';
import { ToolSearchEngine } from '@server/ToolSearch';
import { initRegistry } from '@server/registry/index';
import { DEFAULT_SEARCH_CONFIG } from '@src/config/search-defaults';
import type { SearchConfig } from '@src/types/config';
import type { Tool } from '@modelcontextprotocol/server';

await initRegistry();

/**
 * Intent boosts are opt-in configuration now that shipped defaults carry an
 * empty rule list (ADR-0005 / lexical-only search). These cases exercise the
 * IntentBoost mechanism itself by supplying an explicit rule.
 */
const REGISTRATION_INTENT_CONFIG = {
  ...DEFAULT_SEARCH_CONFIG,
  intentToolBoostRules: [
    {
      pattern: 'register|signup|sign\\s*up|verify|账号注册|验证码|keygen',
      flags: 'i',
      boosts: [
        { tool: 'run_extension_workflow', bonus: 12 },
        { tool: 'list_extension_workflows', bonus: 8 },
      ],
    },
  ],
} satisfies SearchConfig;

/* ---------- helper ---------- */

function makeTool(name: string, description: string): Tool {
  return {
    name,
    description,
    inputSchema: { type: 'object' as const, properties: {} },
  };
}

/* ---------- tests ---------- */

describe('ToolSearchEngine', () => {
  const testTools: Tool[] = [
    makeTool('page_navigate', 'Navigate to a URL in the browser tab'),
    makeTool('debugger_pause', 'Pause JavaScript execution at the current point'),
    makeTool('breakpoint', 'Set, remove, or list breakpoints'),
    makeTool('network_get_requests', 'Get captured network requests with filtering options'),
    makeTool('ws_monitor', 'Enable or disable WebSocket frame monitoring'),
    makeTool('wasm_dump', 'Dump WebAssembly module binary from page memory'),
    makeTool('binary_decode', 'Decode binary data from various formats (base64, hex, etc.)'),
    makeTool('captcha_detect', 'Detect CAPTCHA challenges on the current page'),
    makeTool('antidebug_bypass_all', 'Bypass all detected anti-debugging protections'),
    makeTool('page_screenshot', 'Take a screenshot of the current page'),
  ];

  it('finds exact name matches with high score', async () => {
    const engine = new ToolSearchEngine(testTools);
    const results = await engine.search('page_navigate');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.name).toBe('page_navigate');
  });

  it('finds tools by description keywords', async () => {
    const engine = new ToolSearchEngine(testTools);
    const results = await engine.search('breakpoint');
    const names = results.map((r) => r.name);
    expect(names).toContain('breakpoint');
  });

  it('finds tools by partial name (prefix match)', async () => {
    const engine = new ToolSearchEngine(testTools);
    const results = await engine.search('debug');
    const names = results.map((r) => r.name);
    expect(names).toContain('debugger_pause');
  });

  it('returns empty for nonsense query', async () => {
    const engine = new ToolSearchEngine(testTools);
    const results = await engine.search('xyzzy12345');
    expect(results.length).toBe(0);
  });

  it('respects top_k limit', async () => {
    const engine = new ToolSearchEngine(testTools);
    const results = await engine.search('page', 2);
    expect(results.length).toBeLessThanOrEqual(2);
  });

  it('multi-word queries combine scores', async () => {
    const engine = new ToolSearchEngine(testTools);
    const results = await engine.search('websocket monitor');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.name).toBe('ws_monitor');
  });

  it('marks active tools correctly', async () => {
    const engine = new ToolSearchEngine(testTools);
    const activeNames = new Set(['page_navigate']);
    const results = await engine.search('page', 5, activeNames);
    const navResult = results.find((r) => r.name === 'page_navigate');
    const ssResult = results.find((r) => r.name === 'page_screenshot');
    expect(navResult?.isActive).toBe(true);
    expect(ssResult?.isActive).toBe(false);
  });

  it('results include shortDescription', async () => {
    const engine = new ToolSearchEngine(testTools);
    const results = await engine.search('captcha');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.shortDescription).toBeTruthy();
    expect(results[0]!.shortDescription.length).toBeGreaterThan(0);
  });

  it('getDomainSummary returns domain breakdown', () => {
    const engine = new ToolSearchEngine(testTools);
    const summary = engine.getDomainSummary();
    expect(summary.length).toBeGreaterThan(0);
    // All our test tools have null domain since they're custom (not in ToolCatalog)
    const totalTools = summary.reduce((acc, s) => acc + s.count, 0);
    expect(totalTools).toBe(testTools.length);
  });

  it('searches against real allTools catalog', async () => {
    // Use the default constructor which loads allTools
    const engine = new ToolSearchEngine();
    // Expand topK because the catalog now ships >10 breakpoint-related tools.
    const results = await engine.search('breakpoint', 20);
    expect(results.length).toBeGreaterThan(0);
    // Should find tools like breakpoint (consolidated)
    const names = results.map((r) => r.name);
    expect(names).toContain('breakpoint');
  });

  it('handles empty query gracefully', async () => {
    const engine = new ToolSearchEngine(testTools);
    const results = await engine.search('');
    expect(results).toEqual([]);
  });

  it('scores name matches higher than description matches', async () => {
    const engine = new ToolSearchEngine(testTools);
    const results = await engine.search('wasm');
    // wasm_dump should score higher than anything that just mentions wasm in description
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.name).toBe('wasm_dump');
  });

  it('applies domain score multipliers for workflow-biased ranking', async () => {
    const rankedTools: Tool[] = [
      makeTool('browser_flow_helper', 'Execute a reusable flow helper'),
      makeTool('workflow_flow_helper', 'Execute a reusable flow helper'),
    ];
    const domainOverrides = new Map<string, string>([
      ['browser_flow_helper', 'browser'],
      ['workflow_flow_helper', 'workflow'],
    ]);
    const domainScoreMultipliers = new Map<string, number>([['workflow', 1.5]]);

    const engine = new ToolSearchEngine(rankedTools, domainOverrides, domainScoreMultipliers);
    const results = await engine.search('execute reusable flow');

    expect(results.length).toBeGreaterThan(1);
    expect(results[0]!.name).toBe('workflow_flow_helper');
  });

  it('expands english workflow intent terms for API capture queries', async () => {
    const rankedTools: Tool[] = [
      makeTool('run_extension_workflow', 'Run a capture-oriented extension workflow'),
      makeTool('api_probe_batch', 'Probe API endpoints in batch and summarize responses'),
      makeTool('page_navigate', 'Navigate to a URL in the browser tab'),
    ];
    const domainOverrides = new Map<string, string>([
      ['run_extension_workflow', 'workflow'],
      ['api_probe_batch', 'workflow'],
      ['page_navigate', 'browser'],
    ]);
    const domainScoreMultipliers = new Map<string, number>([['workflow', 1.5]]);
    const engine = new ToolSearchEngine(rankedTools, domainOverrides, domainScoreMultipliers);
    const results = await engine.search('api capture session');

    expect(results.length).toBeGreaterThan(0);
    expect(['api_probe_batch', 'run_extension_workflow']).toContain(results[0]!.name);
  });

  it('expands english registration intent for workflow onboarding tools', async () => {
    const rankedTools: Tool[] = [
      makeTool('run_extension_workflow', 'Execute extension workflow by workflowId'),
      makeTool('page_script_run', 'Run a reusable in-page script helper'),
      makeTool('page_type', 'Type text into an input field'),
    ];
    const domainOverrides = new Map<string, string>([
      ['run_extension_workflow', 'workflow'],
      ['page_script_run', 'workflow'],
      ['page_type', 'browser'],
    ]);
    const domainScoreMultipliers = new Map<string, number>([['workflow', 1.5]]);
    const engine = new ToolSearchEngine(
      rankedTools,
      domainOverrides,
      domainScoreMultipliers,
      undefined,
      REGISTRATION_INTENT_CONFIG,
    );
    const results = await engine.search('register signup verify');

    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.name).toBe('run_extension_workflow');
  });

  it('applies explicit intent-to-tool boosts for english zero-overlap intent phrases', async () => {
    const rankedTools: Tool[] = [
      makeTool('run_extension_workflow', 'Composite flow helper without API keywords'),
      makeTool('api_probe_batch', 'Composite flow helper without probe keywords'),
      makeTool('page_navigate', 'Navigate to a URL in the browser tab'),
    ];
    const domainOverrides = new Map<string, string>([
      ['run_extension_workflow', 'workflow'],
      ['api_probe_batch', 'workflow'],
      ['page_navigate', 'browser'],
    ]);
    const domainScoreMultipliers = new Map<string, number>([['workflow', 1.5]]);
    const engine = new ToolSearchEngine(
      rankedTools,
      domainOverrides,
      domainScoreMultipliers,
      undefined,
      REGISTRATION_INTENT_CONFIG,
    );
    const results = await engine.search('register account verify');

    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.name).toBe('run_extension_workflow');
  });

  it('ships curated default intent boost rules that route the measured queries', () => {
    // The list is no longer empty on purpose: each rule answers a query the
    // lexical stack ranked out of the top 10 (see DEFAULT_INTENT_TOOL_BOOST_RULES).
    const rules = DEFAULT_SEARCH_CONFIG.intentToolBoostRules;
    expect(rules.map((rule) => rule.boosts.map((item) => item.tool))).toEqual([
      ['get_call_stack', 'extract_function_tree'],
      ['browser_launch'],
      ['manage_hooks', 'generate_hooks'],
      ['page_navigate'],
      ['proto_infer_fields'],
      ['network_replay_request', 'http_request_build'],
      ['tls_probe_endpoint'],
      ['evidence_query', 'evidence_export'],
      ['extract_function_tree', 'extract_function_source'],
      ['debugger_pause'],
      ['debugger_step'],
      ['run_extension_workflow'],
      ['install_extension', 'extension_install'],
      ['network_intercept'],
      ['syscall_resolve_ssn'],
      ['wasm_dump'],
      ['grpc_monitor'],
      ['syscall_get_stats', 'syscall_origin_map'],
      ['network_get_requests', 'network_monitor'],
    ]);
    for (const rule of rules) {
      expect(() => new RegExp(rule.pattern, 'i')).not.toThrow();
    }
  });

  it('applies tool score multipliers for extension-priority ranking', async () => {
    const rankedTools: Tool[] = [
      makeTool('builtin_flow_search', 'Inspect flow details and capture outputs'),
      makeTool('plugin_flow_search', 'Inspect flow details and capture outputs'),
    ];
    const toolScoreMultipliers = new Map<string, number>([['plugin_flow_search', 1.12]]);

    const engine = new ToolSearchEngine(rankedTools, undefined, undefined, toolScoreMultipliers);
    const results = await engine.search('inspect flow capture');

    expect(results.length).toBeGreaterThan(1);
    expect(results[0]!.name).toBe('plugin_flow_search');
  });

  it('prioritizes workflow entry tools for register/captcha/keygen intent', async () => {
    const rankedTools: Tool[] = [
      makeTool('run_extension_workflow', 'Execute extension workflow by workflowId'),
      makeTool('list_extension_workflows', 'List loaded extension workflows'),
      makeTool('page_script_run', 'Run a reusable registration helper script'),
      makeTool('page_type', 'Type text into an input field'),
    ];
    const domainOverrides = new Map<string, string>([
      ['run_extension_workflow', 'workflow'],
      ['list_extension_workflows', 'workflow'],
      ['page_script_run', 'workflow'],
      ['page_type', 'browser'],
    ]);
    const domainScoreMultipliers = new Map<string, number>([['workflow', 1.5]]);
    const engine = new ToolSearchEngine(
      rankedTools,
      domainOverrides,
      domainScoreMultipliers,
      undefined,
      REGISTRATION_INTENT_CONFIG,
    );
    const results = await engine.search('账号注册 验证码 keygen');

    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.name).toBe('run_extension_workflow');
    expect(results.some((r) => r.name === 'list_extension_workflows')).toBe(true);
  });

  /* ---------- GraphBoost-inspired enhancements ---------- */

  describe('TF-IDF cosine hybrid scoring (§4.1.3)', () => {
    it('boosts semantically aligned results via TF-IDF cosine', async () => {
      const tools: Tool[] = [
        makeTool('network_capture', 'Capture and inspect HTTP network requests and responses'),
        makeTool('page_click', 'Click an element on the page'),
        makeTool('network_replay', 'Replay captured HTTP network requests for testing'),
      ];
      const engine = new ToolSearchEngine(tools);
      // "capture network requests" has high cosine with network_capture
      const results = await engine.search('capture network requests');
      expect(results.length).toBeGreaterThan(0);
      expect(results[0]!.name).toBe('network_capture');
      // network_replay should also rank due to shared terms
      expect(results.some((r) => r.name === 'network_replay')).toBe(true);
    });

    it('cosine boost does not harm unrelated tools (no false positives)', async () => {
      const tools: Tool[] = [
        makeTool('wasm_dump', 'Dump WebAssembly module binary'),
        makeTool('page_navigate', 'Navigate to a URL'),
      ];
      const engine = new ToolSearchEngine(tools);
      const results = await engine.search('wasm binary module');
      expect(results[0]!.name).toBe('wasm_dump');
    });
  });

  describe('tool affinity graph (§4.1.4)', () => {
    it('boosts prefix-group neighbors of top results', async () => {
      const tools: Tool[] = [
        makeTool('breakpoint', 'Set, remove, or list breakpoints'),
        makeTool('breakpoint_conditions', 'Conditional breakpoint helpers'),
        makeTool('page_navigate', 'Navigate to a URL'),
      ];
      const engine = new ToolSearchEngine(tools);
      const results = await engine.search('set breakpoint');
      const names = results.map((r) => r.name);
      // breakpoint and breakpoint_conditions should both appear
      expect(names).toContain('breakpoint');
      expect(names).toContain('breakpoint_conditions');
    });

    it('prefix affinity decays for larger groups', async () => {
      // Create a group of 10 tools with same prefix
      const tools: Tool[] = Array.from({ length: 10 }, (_, i) =>
        makeTool(`test_tool_${i}`, `Test tool number ${i} for general testing`),
      );
      tools.push(makeTool('other_thing', 'Something completely different'));
      const engine = new ToolSearchEngine(tools);
      const results = await engine.search('test tool 0');
      // Should still find test_tool_0 first
      expect(results[0]!.name).toBe('test_tool_0');
    });
  });

  describe('domain hub expansion (§4.1.4)', () => {
    it('applies coherence boost when domain is concentrated in top results', async () => {
      const tools: Tool[] = [
        makeTool('debug_pause', 'Pause execution'),
        makeTool('debug_eval', 'Evaluate expression in paused context'),
        makeTool('debug_step', 'Step over next statement'),
        makeTool('debug_resume', 'Resume execution after pause'),
        makeTool('page_navigate', 'Navigate to a URL'),
      ];
      const domainOverrides = new Map<string, string>([
        ['debug_pause', 'debugger'],
        ['debug_eval', 'debugger'],
        ['debug_step', 'debugger'],
        ['debug_resume', 'debugger'],
        ['page_navigate', 'browser'],
      ]);
      const engine = new ToolSearchEngine(tools, domainOverrides);
      const results = await engine.search('debug pause eval step');
      // When debug tools dominate results, debug_resume should get hub boost
      const names = results.map((r) => r.name);
      expect(names).toContain('debug_resume');
    });
  });

  describe('query category adaptive weights (§4.1.3)', () => {
    it('boosts security domain tools for security-related queries', async () => {
      const tools: Tool[] = [
        makeTool('sec_scan', 'Scan for security vulnerabilities'),
        makeTool('page_scan', 'Scan page for elements'),
      ];
      const domainOverrides = new Map<string, string>([
        ['sec_scan', 'security'],
        ['page_scan', 'browser'],
      ]);
      const engine = new ToolSearchEngine(tools, domainOverrides);
      const results = await engine.search('scan for xss vulnerability');
      expect(results[0]!.name).toBe('sec_scan');
    });

    it('boosts debugger domain tools for debug-related queries', async () => {
      const tools: Tool[] = [
        makeTool('dbg_helper', 'Helper for debugging sessions'),
        makeTool('page_helper', 'Helper for page interaction'),
      ];
      const domainOverrides = new Map<string, string>([
        ['dbg_helper', 'debugger'],
        ['page_helper', 'browser'],
      ]);
      const engine = new ToolSearchEngine(tools, domainOverrides);
      const results = await engine.search('debug breakpoint helper');
      expect(results[0]!.name).toBe('dbg_helper');
    });

    it('boosts network domain tools for network-related queries', async () => {
      const tools: Tool[] = [
        makeTool('net_inspect', 'Inspect network traffic details'),
        makeTool('code_inspect', 'Inspect source code structure'),
      ];
      const domainOverrides = new Map<string, string>([
        ['net_inspect', 'network'],
        ['code_inspect', 'analysis'],
      ]);
      const engine = new ToolSearchEngine(tools, domainOverrides);
      const results = await engine.search('inspect request response headers');
      expect(results[0]!.name).toBe('net_inspect');
    });
  });

  describe('query result LRU cache (§4.3 CSAPC)', () => {
    it('returns cached results for identical queries', async () => {
      const engine = new ToolSearchEngine(testTools);
      const first = await engine.search('page navigate');
      const second = await engine.search('page navigate');
      // Same query should return equivalent results
      expect(first.map((r) => r.name)).toEqual(second.map((r) => r.name));
      expect(first.map((r) => r.score)).toEqual(second.map((r) => r.score));
    });

    it('updates isActive on cache hit without re-scoring', async () => {
      const engine = new ToolSearchEngine(testTools);
      const first = await engine.search('page navigate', 5, new Set<string>());
      const second = await engine.search('page navigate', 5, new Set(['page_navigate']));
      // Scores should be identical
      expect(first.map((r) => r.score)).toEqual(second.map((r) => r.score));
      // But isActive should differ
      const navFirst = first.find((r) => r.name === 'page_navigate');
      const navSecond = second.find((r) => r.name === 'page_navigate');
      expect(navFirst?.isActive).toBe(false);
      expect(navSecond?.isActive).toBe(true);
    });

    it('does not confuse different queries', async () => {
      const engine = new ToolSearchEngine(testTools);
      const wasm = await engine.search('wasm dump');
      const captcha = await engine.search('captcha detect');
      expect(wasm[0]!.name).toBe('wasm_dump');
      expect(captcha[0]!.name).toBe('captcha_detect');
    });
  });
});
