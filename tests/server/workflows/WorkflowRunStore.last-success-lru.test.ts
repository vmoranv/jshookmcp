import { describe, expect, it } from 'vitest';
import { WorkflowRunStore } from '@server/workflows/WorkflowRunStore';
import type { ExecuteWorkflowResult } from '@server/workflows/WorkflowEngine.types';

function makeSuccess(workflowId: string, runId: string): ExecuteWorkflowResult {
  return {
    workflowId,
    displayName: workflowId,
    runId,
    profile: 'workflow',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    durationMs: 10,
    result: { ok: true },
    stepResults: { s1: { ok: true } },
    metrics: [],
    spans: [],
  };
}

describe('WorkflowRunStore lastSuccess LRU capacity bound', () => {
  it('bounds distinct workflowIds in lastSuccess and refreshes recency on getLastSuccess', () => {
    const store = new WorkflowRunStore(10, 2);
    store.recordSuccess(makeSuccess('wf-a', 'run-a'));
    store.recordSuccess(makeSuccess('wf-b', 'run-b'));

    // Refresh wf-a so wf-b becomes the least-recently-used workflow
    expect(store.getLastSuccess('wf-a')?.runId).toBe('run-a');

    store.recordSuccess(makeSuccess('wf-c', 'run-c'));
    expect(store.getLastSuccess('wf-b')).toBeUndefined();
    expect(store.getLastSuccess('wf-a')?.runId).toBe('run-a');
    expect(store.getLastSuccess('wf-c')?.runId).toBe('run-c');
  });
});
