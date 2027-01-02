import { beforeAll, describe, expect, it } from 'vitest';
import { ensureAllDomainsLoaded, getAllManifests, initRegistry } from '@server/registry/index';
import { getToolDomain } from '@server/registry/views';
import { detectCrossDomainFromDependencies } from '@server/ToolRouter.intent';
import { getEffectivePrerequisites } from '@server/ToolRouter.prerequisites';
import { collectUnsatisfiedPrerequisites } from '@server/workflows/WorkflowPreflight';

function unmetConditions(toolName: string, hasActivePage: boolean, cdpSessionActive = false) {
  return collectUnsatisfiedPrerequisites(
    { kind: 'tool', id: 'step', toolName },
    { hasActivePage, networkEnabled: false, capturedRequestCount: 0, cdpSessionActive },
  ).map((warning) => warning.condition);
}

describe('ToolRouter manifest dependencies and prerequisites', () => {
  beforeAll(async () => {
    await initRegistry('full');
    await ensureAllDomainsLoaded();
  });

  it.each([
    ['adb_webview_attach', 'adb-bridge', 'browser_attach', 'browser'],
    ['process_find', 'process', 'frida_attach', 'binary-instrument'],
    ['browser_launch', 'browser', 'mojo_monitor', 'mojo-ipc'],
    ['network_get_requests', 'network', 'proto_auto_detect', 'protocol-analysis'],
    ['memory_first_scan', 'memory', 'syscall_start_monitor', 'syscall-hook'],
    ['network_enable', 'network', 'tls_keylog_enable', 'tls-inspector'],
  ])('links %s (%s) to %s (%s)', (from, fromDomain, to, toDomain) => {
    const manifest = getAllManifests().find((entry) =>
      entry.toolDependencies?.some(
        (dependency) => dependency.from === from && dependency.to === to,
      ),
    );
    const dependencies = manifest?.toolDependencies ?? [];
    expect(dependencies).toContainEqual(expect.objectContaining({ from, to, relation: 'uses' }));
    for (const dependency of dependencies) {
      expect(getToolDomain(dependency.from), dependency.from).not.toBeNull();
      expect(getToolDomain(dependency.to), dependency.to).not.toBeNull();
    }

    const results = [from, to].map((name) => ({ name, domain: getToolDomain(name) }));
    const pattern = detectCrossDomainFromDependencies(results, new Set([from, to]));
    expect(pattern?.domains).toEqual([fromDomain, toDomain]);
    expect(pattern?.tools).toEqual(expect.arrayContaining([from, to]));
  });

  it.each(['canvas_engine_fingerprint', 'canvas_scene_dump'])(
    'checks the active page for %s',
    (toolName) => {
      expect(unmetConditions(toolName, false)).toEqual(['Browser must be running']);
      expect(unmetConditions(toolName, true)).toEqual([]);
    },
  );

  it.each(['skia_detect_renderer', 'skia_extract_scene'])(
    'requires an active page and CDP session for %s',
    (toolName) => {
      const condition = 'Browser must be running with CDP attached';
      expect(unmetConditions(toolName, false, false)).toEqual([condition]);
      expect(unmetConditions(toolName, true, false)).toEqual([condition]);
      expect(unmetConditions(toolName, true, true)).toEqual([]);
    },
  );

  it('expands the ADB wildcard as guidance and enforces the explicit app requirement', () => {
    const prerequisites = getEffectivePrerequisites();
    expect(prerequisites['*']).toBeUndefined();
    const guidance = 'ADB server binary must be in PATH';
    const requirement = 'App must have android:debuggable="true"';
    expect(prerequisites.adb_device_list?.map((entry) => entry.condition)).toContain(guidance);
    expect(prerequisites.adb_webview_list?.map((entry) => entry.condition)).toEqual([
      guidance,
      requirement,
    ]);
    expect(unmetConditions('adb_device_list', true)).toEqual([]);
    expect(unmetConditions('adb_webview_list', true)).toEqual([requirement]);
  });
});
