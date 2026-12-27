import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_URLS, withPath } from '@tests/shared/test-urls';

vi.mock('@src/utils/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { TabRegistry } from '@modules/browser/TabRegistry';
import { ToolCallContextGuard } from '@server/ToolCallContextGuard';
import { META_TOOL_NAMES } from '@server/MCPServer.search';
import { runWithToolRequestContext } from '@server/runtime/ToolRequestContext';

interface TextContent {
  type: 'text';
  text: string;
}

interface McpResponse {
  content: (TextContent | { type: string; [key: string]: unknown })[];
  isError?: boolean;
}

function getText(response: McpResponse, index = 0): string {
  const item = response.content[index];
  if (item && 'text' in item && typeof item.text === 'string') {
    return item.text;
  }
  throw new Error(`Content item at index ${index} is not a text content`);
}

function makeResponse(text: string, isError = false): McpResponse {
  return {
    isError,
    content: [{ type: 'text', text }],
  };
}

describe('ToolCallContextGuard', () => {
  const meta = {
    url: withPath(TEST_URLS.root, 'app'),
    title: 'Example App',
    tabIndex: 2,
    pageId: 'page-2',
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('includes the active registry revision in the enriched response', () => {
    const registry = new TabRegistry<object>();
    const page = {};
    const id = registry.registerPage(page, { index: 0, url: meta.url, title: meta.title });
    registry.setCurrentPageId(id);
    const guard = new ToolCallContextGuard(() => registry);
    const readContext = () =>
      JSON.parse(getText(guard.enrichResponse('page_navigate', makeResponse('{}'))))._tabContext;

    expect(readContext()).toMatchObject({ pageId: id, revision: registry.getRevision() });
    registry.bindAlias('active', id);
    expect(readContext().revision).toBe(registry.getRevision());
  });

  it.each(['{}', '{"ok":true}', '{\n  "ok": true\n}'])(
    'preserves literal dollar sequences in tab metadata for %s',
    (raw) => {
      const context = { ...meta, title: 'Cost $$ and $&', revision: 7 };
      const guard = new ToolCallContextGuard(() => ({ getContextMeta: () => context }));
      const result = guard.enrichResponse('page_navigate', makeResponse(raw));
      expect(JSON.parse(getText(result))).toEqual({ ...JSON.parse(raw), _tabContext: context });
    },
  );

  it('injects tab context into compact JSON responses for context-sensitive tools', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => meta,
    }));
    const response = makeResponse('{"success":true}');

    const enriched = guard.enrichResponse('page_navigate', response);
    const parsed = JSON.parse(getText(enriched));

    expect(parsed).toMatchObject({
      success: true,
      _tabContext: meta,
    });
  });

  it('injects tab context into pretty JSON responses without breaking parsing', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => meta,
    }));
    const response = makeResponse(
      JSON.stringify(
        {
          success: true,
          process: { pid: 1234 },
        },
        null,
        2,
      ),
    );

    const enriched = guard.enrichResponse('network_get_requests', response);
    const parsed = JSON.parse(getText(enriched));

    expect(getText(enriched)).toContain('\n  "_tabContext":');
    expect(parsed._tabContext).toEqual(meta);
    expect(parsed.process.pid).toBe(1234);
  });

  it('skips enrichment for non-context-sensitive tools', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => meta,
    }));
    const response = makeResponse('{"success":true}');

    const enriched = guard.enrichResponse('activate_tools', response);

    expect(getText(enriched)).toBe('{"success":true}');
  });

  it('skips enrichment when the response is an error or there is no active page context', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => ({
        url: null,
        title: null,
        tabIndex: null,
        pageId: null,
      }),
    }));
    const errorResponse = makeResponse('{"success":false}', true);
    const noPageResponse = makeResponse('{"success":true}');

    expect(getText(guard.enrichResponse('page_evaluate', errorResponse))).toBe('{"success":false}');
    expect(getText(guard.enrichResponse('page_evaluate', noPageResponse))).toBe('{"success":true}');
  });

  it('skips enrichment when there is no provider', () => {
    const guard = new ToolCallContextGuard(() => null);
    const response = makeResponse('{"success":true}');

    expect(getText(guard.enrichResponse('page_evaluate', response))).toBe('{"success":true}');
  });

  it('skips enrichment when provider is malformed at runtime', () => {
    const guard = new ToolCallContextGuard(
      () => Promise.resolve({ getContextMeta: () => meta }) as unknown as any,
    );
    const response = makeResponse('{"success":true}');

    expect(getText(guard.enrichResponse('page_evaluate', response))).toBe('{"success":true}');
  });

  it('skips enrichment when content is not a text array entry', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => meta,
    }));
    const nonArray = {
      isError: false,
      content: { type: 'text', text: '{}' },
    } as unknown as McpResponse;
    const nonText = {
      isError: false,
      content: [
        { type: 'image', url: withPath(TEST_URLS.root, 'a.png') },
        { type: 'text', text: 123 },
      ],
    } as unknown as McpResponse;

    expect(guard.enrichResponse('page_evaluate', nonArray).content).toEqual(nonArray.content);
    expect(guard.enrichResponse('page_evaluate', nonText).content).toEqual(nonText.content);
  });

  it('injects tab context into the smallest JSON object payload', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => meta,
    }));
    const response = makeResponse('{}');

    const enriched = guard.enrichResponse('console_execute', response);
    const parsed = JSON.parse(getText(enriched));

    expect(parsed._tabContext).toEqual(meta);
  });

  it('injects tab context into a pretty-printed empty object without a leading comma', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => meta,
    }));
    const response = makeResponse('{\n}');

    const enriched = guard.enrichResponse('console_execute', response);
    const text = getText(enriched);

    expect(() => JSON.parse(text)).not.toThrow();
    expect(JSON.parse(text)._tabContext).toEqual(meta);
    expect(text).not.toContain('{,');
  });

  it('leaves malformed or non-object JSON payloads unchanged', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => meta,
    }));
    const malformed = makeResponse('{not-valid-json}');
    const arrayPayload = makeResponse('[{"success":true}]');
    const plainText = makeResponse('not json at all');
    const stringPayload = makeResponse('"value"');

    expect(getText(guard.enrichResponse('console_execute', malformed))).toBe('{not-valid-json}');
    expect(getText(guard.enrichResponse('console_execute', arrayPayload))).toBe(
      '[{"success":true}]',
    );
    expect(getText(guard.enrichResponse('console_execute', plainText))).toBe('not json at all');
    expect(getText(guard.enrichResponse('console_execute', stringPayload))).toBe('"value"');
  });

  // ── Edge case tests (P2-2) ──

  it('does not double-inject _tabContext if it already exists', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => meta,
    }));
    const alreadyEnriched = makeResponse(
      JSON.stringify({
        success: true,
        _tabContext: {
          url: TEST_URLS.old,
          title: 'Old',
          tabIndex: 0,
          pageId: 'p-0',
        },
      }),
    );

    const result = guard.enrichResponse('page_navigate', alreadyEnriched);
    const parsed = JSON.parse(getText(result));

    // Should preserve the original _tabContext, not inject a new one
    expect(parsed._tabContext.url).toBe(TEST_URLS.old);
    expect(parsed._tabContext.pageId).toBe('p-0');
  });

  it('handles JSON values containing newline-closing-brace patterns in strings', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => meta,
    }));
    // The string value itself contains \n} which could confuse the regex splice
    const tricky = makeResponse(JSON.stringify({ code: 'function() {\n  return 1;\n}', ok: true }));

    const enriched = guard.enrichResponse('page_evaluate', tricky);
    const parsed = JSON.parse(getText(enriched));

    expect(parsed.code).toBe('function() {\n  return 1;\n}');
    expect(parsed.ok).toBe(true);
    expect(parsed._tabContext).toEqual(meta);
  });

  it('handles JSON with leading and trailing whitespace around braces', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => meta,
    }));
    const padded = makeResponse('  { "key": "value" }  ');

    const enriched = guard.enrichResponse('dom_get_structure', padded);
    const parsed = JSON.parse(getText(enriched));

    expect(parsed.key).toBe('value');
    expect(parsed._tabContext).toEqual(meta);
  });

  it('skips enrichment when content array is empty', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => meta,
    }));
    const emptyContent = { isError: false, content: [] as any[] };

    const result = guard.enrichResponse('page_navigate', emptyContent);
    expect(result.content).toEqual([]);
  });

  it('only enriches the first text entry when multiple text items exist', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => meta,
    }));
    const multiText = {
      isError: false,
      content: [
        { type: 'text', text: '{"first":true}' },
        { type: 'text', text: '{"second":true}' },
      ],
    };

    const result = guard.enrichResponse('network_get_requests', multiText);
    const first = JSON.parse(getText(result));
    const second = getText(result, 1);

    expect(first._tabContext).toEqual(meta);
    expect(second).toBe('{"second":true}'); // untouched
  });

  it('handles JSON with Unicode and special characters correctly', () => {
    const guard = new ToolCallContextGuard(() => ({
      getContextMeta: () => meta,
    }));
    const unicode = makeResponse(
      JSON.stringify({ msg: '你好世界 🌍', emoji: '✅', path: 'C:\\Users\\test' }),
    );

    const enriched = guard.enrichResponse('console_execute', unicode);
    const parsed = JSON.parse(getText(enriched));

    expect(parsed.msg).toBe('你好世界 🌍');
    expect(parsed.emoji).toBe('✅');
    expect(parsed.path).toBe('C:\\Users\\test');
    expect(parsed._tabContext).toEqual(meta);
  });

  it('caches isContextSensitive results and returns consistent values', () => {
    const guard = new ToolCallContextGuard(() => null);

    // First call computes, second uses cache
    expect(guard.isContextSensitive('page_navigate')).toBe(true);
    expect(guard.isContextSensitive('page_navigate')).toBe(true);
    expect(guard.isContextSensitive('activate_tools')).toBe(false);
    expect(guard.isContextSensitive('activate_tools')).toBe(false);

    // All domain prefixes
    expect(guard.isContextSensitive('console_execute')).toBe(true);
    expect(guard.isContextSensitive('debugger_lifecycle')).toBe(true);
    expect(guard.isContextSensitive('network_enable')).toBe(true);
    expect(guard.isContextSensitive('dom_get_structure')).toBe(true);
    expect(guard.isContextSensitive('stealth_check')).toBe(true);
    expect(guard.isContextSensitive('framework_detect')).toBe(true);
    expect(guard.isContextSensitive('indexeddb_list')).toBe(true);
    expect(guard.isContextSensitive('js_heap_snapshot')).toBe(true);
    expect(guard.isContextSensitive('script_list')).toBe(true);
    expect(guard.isContextSensitive('captcha_solve')).toBe(true);
    expect(guard.isContextSensitive('canvas_scene_dump')).toBe(true);
    expect(guard.isContextSensitive('webgpu_pipeline_dump')).toBe(true);
    expect(guard.isContextSensitive('v8_heap_snapshot_capture')).toBe(true);
    expect(guard.isContextSensitive('wasm_dump')).toBe(true);
    expect(guard.isContextSensitive('graphql_introspect')).toBe(true);
    expect(guard.isContextSensitive('call_graph_analyze')).toBe(true);
    expect(guard.isContextSensitive('script_replace_persist')).toBe(true);
    expect(guard.isContextSensitive('collect_code')).toBe(true);
    expect(guard.isContextSensitive('breakpoint')).toBe(true);
    expect(guard.isContextSensitive('performance_trace')).toBe(true);
    expect(guard.isContextSensitive('profiler_cpu')).toBe(true);
    expect(guard.isContextSensitive('page_script_run')).toBe(true);
    expect(guard.isContextSensitive('grpc_monitor')).toBe(true);
    expect(guard.isContextSensitive('sourcemap_discover')).toBe(true);
    expect(guard.isContextSensitive('webpack_enumerate')).toBe(true);
    expect(guard.isContextSensitive('save_page_snapshot')).toBe(true);
    expect(guard.isContextSensitive('start_trace_recording')).toBe(true);
    expect(guard.isContextSensitive('crypto_extract_standalone')).toBe(true);

    // Non-matching
    expect(guard.isContextSensitive('search_tools')).toBe(false);
    expect(guard.isContextSensitive('browser_launch')).toBe(false);
  });

  // ── Repeat call guard tests ──

  describe('repeat call guard', () => {
    it('injects repeatWarning after 3 consecutive identical calls', () => {
      const guard = new ToolCallContextGuard(() => ({
        getContextMeta: () => meta,
      }));

      guard.recordCall('stealth_inject');
      guard.recordCall('stealth_inject');
      guard.recordCall('stealth_inject');

      expect(guard.isRepeatLoop()).toBe(true);

      const response = makeResponse('{"success":true}');
      const enriched = guard.enrichResponse('stealth_inject', response);
      const parsed = JSON.parse(getText(enriched));

      expect(parsed.repeatWarning).toBeDefined();
      expect(parsed.repeatWarning.detected).toBe(true);
      expect(parsed.repeatWarning.consecutiveCount).toBe(3);
      expect(parsed.repeatWarning.suggestedTools).toContain('page_navigate');
      expect(parsed.repeatWarning.suggestedTools).not.toContain('stealth_inject');
    });

    it('resets repeat counter when a different tool is called', () => {
      const guard = new ToolCallContextGuard(() => ({
        getContextMeta: () => meta,
      }));

      guard.recordCall('stealth_inject');
      guard.recordCall('stealth_inject');
      guard.recordCall('page_navigate'); // reset
      guard.recordCall('stealth_inject');
      guard.recordCall('stealth_inject');

      expect(guard.isRepeatLoop()).toBe(false);

      const response = makeResponse('{"success":true}');
      const enriched = guard.enrichResponse('stealth_inject', response);
      const parsed = JSON.parse(getText(enriched));

      expect(parsed.repeatWarning).toBeUndefined();
    });

    it('does not warn for meta-tools even after many repeats', () => {
      const guard = new ToolCallContextGuard(() => null);

      for (let i = 0; i < 10; i++) {
        guard.recordCall('search_tools');
      }

      expect(guard.isRepeatLoop()).toBe(false);

      const response = makeResponse('{"results":[]}');
      const enriched = guard.enrichResponse('search_tools', response);
      const parsed = JSON.parse(getText(enriched));

      expect(parsed.repeatWarning).toBeUndefined();
    });

    it('excludes the full shared META_TOOL_NAMES set from repeat detection', () => {
      const guard = new ToolCallContextGuard(() => null);

      // coverage_report was historically missing from the local excludes list.
      // The set grows as meta-tools are added (11 as of plan); the contract is
      // that every member is excluded, not that the set has a fixed size.
      for (const required of ['search_tools', 'describe_tool', 'call_tool', 'coverage_report']) {
        expect(META_TOOL_NAMES.has(required), `${required} is a meta-tool`).toBe(true);
      }
      for (const name of META_TOOL_NAMES) {
        // Excluded tools are not tracked and never accumulate a repeat count.
        expect(guard.recordCall(name)).toBe(0);
      }
      expect(guard.isRepeatLoop()).toBe(false);

      // Non-meta tools are still tracked.
      expect(guard.recordCall('page_navigate')).toBe(1);
    });

    it('does not inject warning for fewer than 3 repeats', () => {
      const guard = new ToolCallContextGuard(() => ({
        getContextMeta: () => meta,
      }));

      guard.recordCall('stealth_inject');
      guard.recordCall('stealth_inject');

      expect(guard.isRepeatLoop()).toBe(false);

      const response = makeResponse('{"success":true}');
      const enriched = guard.enrichResponse('stealth_inject', response);
      const parsed = JSON.parse(getText(enriched));

      expect(parsed.repeatWarning).toBeUndefined();
    });

    it('preserves _tabContext alongside repeatWarning', () => {
      const guard = new ToolCallContextGuard(() => ({
        getContextMeta: () => meta,
      }));

      guard.recordCall('stealth_inject');
      guard.recordCall('stealth_inject');
      guard.recordCall('stealth_inject');

      const response = makeResponse('{"success":true}');
      const enriched = guard.enrichResponse('stealth_inject', response);
      const parsed = JSON.parse(getText(enriched));

      // Both should be present
      expect(parsed.repeatWarning).toBeDefined();
      expect(parsed._tabContext).toEqual(meta);
    });

    it('appends warning as new content item for non-JSON responses', () => {
      const guard = new ToolCallContextGuard(() => null);

      guard.recordCall('browser_launch');
      guard.recordCall('browser_launch');
      guard.recordCall('browser_launch');

      const response = { content: [{ type: 'text', text: 'plain text response' }] };
      const enriched = guard.enrichResponse('browser_launch', response);

      // Non-context-sensitive, so no _tabContext, but repeat warning should be appended
      expect(enriched.content.length).toBe(2);
      const warningItem = JSON.parse(getText(enriched, 1));
      expect(warningItem.repeatWarning.detected).toBe(true);
    });

    it('uses domain-specific alternatives for known prefixes', () => {
      const guard = new ToolCallContextGuard(() => ({
        getContextMeta: () => meta,
      }));

      guard.recordCall('page_navigate');
      guard.recordCall('page_navigate');
      guard.recordCall('page_navigate');

      const response = makeResponse('{"success":true}');
      const enriched = guard.enrichResponse('page_navigate', response);
      const parsed = JSON.parse(getText(enriched));

      expect(parsed.repeatWarning.suggestedTools).toContain('browser_jsdom_parse');
      expect(parsed.repeatWarning.suggestedTools).toContain('js_bundle_search');
      expect(parsed.repeatWarning.suggestedTools).toContain('network_get_requests');
      expect(parsed.repeatWarning.suggestedTools).not.toContain('page_navigate');
    });

    it('special-cases repeated page_evaluate with loop-breaking alternatives', () => {
      const guard = new ToolCallContextGuard(() => ({
        getContextMeta: () => meta,
      }));

      guard.recordCall('page_evaluate');
      guard.recordCall('page_evaluate');
      guard.recordCall('page_evaluate');

      const response = makeResponse('{"success":true}');
      const enriched = guard.enrichResponse('page_evaluate', response);
      const parsed = JSON.parse(getText(enriched));

      expect(parsed.repeatWarning.suggestedTools).toEqual(
        expect.arrayContaining([
          'browser_jsdom_parse',
          'js_bundle_search',
          'network_get_requests',
          'page_screenshot',
        ]),
      );
      expect(parsed.repeatWarning.suggestedTools).not.toContain('page_evaluate');
    });

    it('recordCall returns correct consecutive count', () => {
      const guard = new ToolCallContextGuard(() => null);

      expect(guard.recordCall('stealth_inject')).toBe(1);
      expect(guard.recordCall('stealth_inject')).toBe(2);
      expect(guard.recordCall('stealth_inject')).toBe(3);
      expect(guard.recordCall('page_navigate')).toBe(1);
      expect(guard.recordCall('page_navigate')).toBe(2);
    });

    it('recordCall returns 0 for meta-tools', () => {
      const guard = new ToolCallContextGuard(() => null);

      expect(guard.recordCall('search_tools')).toBe(0);
      expect(guard.recordCall('route_tool')).toBe(0);
      expect(guard.recordCall('call_tool')).toBe(0);
    });

    it('does not combine repeat counts across ten MCP sessions', async () => {
      const guard = new ToolCallContextGuard(() => null);

      await runWithToolRequestContext({ sessionId: 'session-0' }, async () => {
        guard.recordCall('page_navigate');
        guard.recordCall('page_navigate');
        expect(guard.isRepeatLoop()).toBe(false);
      });
      for (let index = 1; index < 10; index++) {
        await runWithToolRequestContext({ sessionId: `session-${index}` }, async () => {
          expect(guard.recordCall('page_navigate')).toBe(1);
          expect(guard.isRepeatLoop()).toBe(false);
        });
      }
      await runWithToolRequestContext({ sessionId: 'session-0' }, async () => {
        expect(guard.recordCall('page_navigate')).toBe(3);
        expect(guard.isRepeatLoop()).toBe(true);
      });
    });

    it('treats exact ai_hook and hook_preset tools as context-sensitive and suggests valid alternatives', () => {
      const guard = new ToolCallContextGuard(() => ({
        getContextMeta: () => meta,
      }));

      expect(guard.isContextSensitive('ai_hook')).toBe(true);
      expect(guard.isContextSensitive('hook_preset')).toBe(true);
      expect(guard.isContextSensitive('ai_hook_nonexistent')).toBe(false);
      expect(guard.isContextSensitive('hook_preset_nonexistent')).toBe(false);

      guard.recordCall('ai_hook');
      guard.recordCall('ai_hook');
      guard.recordCall('ai_hook');
      const aiHookEnriched = guard.enrichResponse('ai_hook', makeResponse('{"success":true}'));
      const aiHookParsed = JSON.parse(getText(aiHookEnriched));

      expect(aiHookParsed._tabContext).toEqual(meta);
      expect(aiHookParsed.repeatWarning.suggestedTools).toEqual([
        'manage_hooks',
        'hook_preset',
        'page_evaluate',
      ]);
      expect(aiHookParsed.repeatWarning.suggestedTools).not.toContain('ai_hook_inject');

      guard.recordCall('hook_preset');
      guard.recordCall('hook_preset');
      guard.recordCall('hook_preset');
      const presetEnriched = guard.enrichResponse('hook_preset', makeResponse('{"success":true}'));
      const presetParsed = JSON.parse(getText(presetEnriched));

      expect(presetParsed._tabContext).toEqual(meta);
      expect(presetParsed.repeatWarning.suggestedTools).toEqual([
        'ai_hook',
        'manage_hooks',
        'page_evaluate',
      ]);
    });
  });
});
