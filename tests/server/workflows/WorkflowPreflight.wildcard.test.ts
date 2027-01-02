import { it, expect, vi } from 'vitest';
import { defineWorkflow, toolStep } from '@server/workflows/WorkflowContract';
const state = vi.hoisted(() => ({
  hasActivePage: true,
  networkEnabled: false,
  capturedRequestCount: 0,
}));
vi.mock('@server/MCPServer.context', () => ({ getTypedDomain: vi.fn() }));
vi.mock('@server/activation/ensureToolDispatchable', () => ({ ensureToolDispatchable: vi.fn() }));
vi.mock('@server/ToolRouter.probe', () => ({ getRoutingState: async () => state }));
vi.mock('@server/registry/state', () => ({
  onRegistryInvalidate: vi.fn(),
  getLoadedManifests: () => [
    {
      domain: 'mock',
      registrations: [{ tool: { name: 'mock_first' } }],
      prerequisites: {
        '*': [
          { condition: 'Sample program must be installed', fix: 'See docs' },
          { condition: 'Browser must be running', fix: 'Check page' },
        ],
      },
    },
  ],
}));
import { executeExtensionWorkflow } from '@server/workflows/WorkflowEngine';
it('strict mode ignores only unverifiable guidance, warn mode records failures', async () => {
  const ctx = {
    baseTier: 'workflow',
    config: {},
    executeToolWithTracking: vi.fn(async () => ({
      content: [{ type: 'text', text: '{"success":true}' }],
    })),
  };
  const workflow = defineWorkflow('wf-demo', 'Demo', (w) =>
    w.buildGraph(() => toolStep('demo', 'mock_first')),
  );
  const run = (preflightMode: 'warn' | 'strict') =>
    executeExtensionWorkflow(ctx as never, workflow, { preflightMode });
  await run('strict');
  expect(ctx.executeToolWithTracking).toHaveBeenCalledTimes(1);
  state.hasActivePage = false;
  await expect(run('strict')).rejects.toThrow(/1 unsatisfied prerequisite/);
  expect(ctx.executeToolWithTracking).toHaveBeenCalledTimes(1);
  const out = await run('warn');
  expect(ctx.executeToolWithTracking).toHaveBeenCalledTimes(2);
  expect(out.spans?.some((s) => s.attrs?.warningCount === 1)).toBe(true);
});
