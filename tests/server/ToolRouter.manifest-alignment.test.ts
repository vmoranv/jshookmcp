import { describe, expect, it, beforeAll } from 'vitest';
import { ensureAllDomainsLoaded, getAllManifests, initRegistry } from '@server/registry/index';
import { getToolDomain } from '@server/registry/views';
import { detectCrossDomainFromDependencies } from '@server/ToolRouter.intent';
import { getEffectivePrerequisites } from '@server/ToolRouter.prerequisites';

describe('PR-12: manifest toolDependencies and prerequisite alignment', () => {
  beforeAll(async () => {
    await initRegistry('full');
    await ensureAllDomainsLoaded();
  });

  it('resolves every toolDependencies endpoint across the 6 updated manifests to real registered tool domains', () => {
    const targetDomains = new Set([
      'adb-bridge',
      'binary-instrument',
      'mojo-ipc',
      'protocol-analysis',
      'syscall-hook',
      'tls-inspector',
    ]);
    const manifests = getAllManifests().filter((m) => targetDomains.has(m.domain));
    expect(manifests).toHaveLength(targetDomains.size);

    for (const m of manifests) {
      expect(m.toolDependencies && m.toolDependencies.length > 0).toBe(true);
      for (const dep of m.toolDependencies ?? []) {
        const fromDomain = getToolDomain(dep.from);
        const toDomain = getToolDomain(dep.to);
        expect(fromDomain, `${m.domain}: from=${dep.from} must be a real tool`).not.toBeNull();
        expect(toDomain, `${m.domain}: to=${dep.to} must be a real tool`).not.toBeNull();
      }
    }
  });

  it('dynamically detects cross-domain links from concrete toolDependencies', () => {
    const pairs: Array<[{ name: string; domain: string }, { name: string; domain: string }]> = [
      [
        { name: 'browser_attach', domain: 'browser' },
        { name: 'adb_webview_attach', domain: 'adb-bridge' },
      ],
      [
        { name: 'process_find', domain: 'process' },
        { name: 'frida_attach', domain: 'binary-instrument' },
      ],
      [
        { name: 'browser_launch', domain: 'browser' },
        { name: 'mojo_monitor', domain: 'mojo-ipc' },
      ],
      [
        { name: 'network_get_requests', domain: 'network' },
        { name: 'proto_auto_detect', domain: 'protocol-analysis' },
      ],
      [
        { name: 'memory_first_scan', domain: 'memory' },
        { name: 'syscall_start_monitor', domain: 'syscall-hook' },
      ],
      [
        { name: 'network_enable', domain: 'network' },
        { name: 'tls_keylog_enable', domain: 'tls-inspector' },
      ],
    ];

    for (const [first, second] of pairs) {
      const available = new Set([first.name, second.name]);
      const pattern = detectCrossDomainFromDependencies([first, second], available);
      expect(pattern, `expected link between ${first.domain} and ${second.domain}`).not.toBeNull();
      expect(pattern?.tools).toContain(first.name);
      expect(pattern?.tools).toContain(second.name);
    }
  });

  it('evaluates canvas browser prerequisites against hasActivePage and expands adb-bridge wildcard prerequisites', () => {
    const prereqs = getEffectivePrerequisites();

    expect(prereqs['*']).toBeUndefined();

    for (const toolName of [
      'canvas_engine_fingerprint',
      'canvas_scene_dump',
      'skia_detect_renderer',
      'skia_extract_scene',
    ]) {
      const entries = prereqs[toolName];
      expect(entries, `${toolName} prerequisites`).toBeDefined();
      expect(
        entries![0]!.check({
          hasActivePage: true,
          networkEnabled: false,
          capturedRequestCount: 0,
        }),
      ).toBe(true);
      expect(
        entries![0]!.check({
          hasActivePage: false,
          networkEnabled: false,
          capturedRequestCount: 0,
        }),
      ).toBe(false);
    }

    expect(prereqs.adb_device_list?.map((p) => p.condition)).toContain(
      'ADB server binary must be in PATH',
    );
    expect(prereqs.adb_webview_list?.map((p) => p.condition)).toEqual([
      'ADB server binary must be in PATH',
      'App must have android:debuggable="true"',
    ]);
  });
});
