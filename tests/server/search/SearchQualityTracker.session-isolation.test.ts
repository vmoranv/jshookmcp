import { describe, expect, it } from 'vitest';
import { SearchQualityTracker } from '@server/search/SearchQualityTracker';

describe('SearchQualityTracker per-session isolation', () => {
  it('keeps anonymous feedback separate from a named session after restore', () => {
    const tracker = new SearchQualityTracker();
    tracker.recordSearch('anonymous', ['a'], [1], 1);
    tracker.recordSearch('named', ['b'], [1], 1, { sessionId: 'default-session' });
    expect(tracker.associateLastSearch('a')).toBe(0);
    const restored = new SearchQualityTracker();
    restored.restoreSnapshot(tracker.exportSnapshot());
    expect(restored.associateLastSearch('b')).toBeUndefined();
    expect(restored.associateLastSearch('a')).toBe(0);
  });

  it('isolates last-search association across concurrent sessions', () => {
    const tracker = new SearchQualityTracker();
    tracker.recordSearch('debug', ['debugger_pause', 'debugger_resume'], [0.9, 0.7], 5, {
      sessionId: 'session-a',
    });
    tracker.recordSearch('net', ['network_get_requests'], [0.95], 4, {
      sessionId: 'session-b',
    });

    expect(tracker.associateLastSearch('debugger_resume', true, 'session-a')).toBe(1);
    expect(tracker.associateLastSearch('network_get_requests', true, 'session-b')).toBe(0);
    expect(tracker.associateLastSearch('debugger_pause', true, 'session-b')).toBeUndefined();
  });

  it('evicts the least-recently-used session key beyond maxTrackedSessions', () => {
    const tracker = new SearchQualityTracker({ maxTrackedSessions: 2 });
    tracker.recordSearch('q1', ['tool_1'], [1], 1, { sessionId: 's1' });
    tracker.recordSearch('q2', ['tool_2'], [1], 1, { sessionId: 's2' });
    tracker.recordSearch('q3', ['tool_3'], [1], 1, { sessionId: 's3' });

    expect(tracker.associateLastSearch('tool_1', true, 's1')).toBeUndefined();
    expect(tracker.associateLastSearch('tool_2', true, 's2')).toBe(0);
    expect(tracker.associateLastSearch('tool_3', true, 's3')).toBe(0);
  });
});
