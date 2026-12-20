import { describe, expect, it } from 'vitest';
import { InstrumentationSessionManager } from '@server/instrumentation/InstrumentationSession';
import { InstrumentationType } from '@server/instrumentation/types';

describe('InstrumentationSessionManager per-session bounds', () => {
  it('enforces maxOperationsPerSession and evicts settled operations first', () => {
    const manager = new InstrumentationSessionManager({ maxOperationsPerSession: 2 });
    const session = manager.createSession('bounded');

    const op1 = manager.registerOperation(session.id, InstrumentationType.FUNCTION_HOOK, 'fn1', {});
    manager.registerOperation(session.id, InstrumentationType.FUNCTION_HOOK, 'fn2', {});

    expect(() =>
      manager.registerOperation(session.id, InstrumentationType.FUNCTION_HOOK, 'fn3', {}),
    ).toThrow(/operation limit reached/);

    manager.stopOperation(session.id, op1.id);
    const op3 = manager.registerOperation(session.id, InstrumentationType.FUNCTION_HOOK, 'fn3', {});
    expect(op3.target).toBe('fn3');
    expect(manager.getSession(session.id)?.operationCount).toBe(2);
  });

  it('enforces payload size limits and ring-evicts oldest artifacts per session', () => {
    const manager = new InstrumentationSessionManager({
      maxOperationPayloadBytes: 64,
      maxArtifactPayloadBytes: 64,
      maxArtifactsPerSession: 2,
    });
    const session = manager.createSession('caps');

    expect(() =>
      manager.registerOperation(session.id, InstrumentationType.FUNCTION_HOOK, 'big', {
        blob: 'x'.repeat(128),
      }),
    ).toThrow(/exceeds maximum payload size/);

    const op = manager.registerOperation(session.id, InstrumentationType.FUNCTION_HOOK, 'ok', {});
    expect(() => manager.recordArtifact(op.id, { kind: 'capture', blob: 'y'.repeat(128) })).toThrow(
      /exceeds maximum payload size/,
    );

    manager.recordArtifact(op.id, { seq: 1 });
    manager.recordArtifact(op.id, { seq: 2 });
    manager.recordArtifact(op.id, { seq: 3 });

    const retained = manager.getArtifacts(session.id);
    expect(retained).toHaveLength(2);
    expect(retained.map((item) => item.data.seq)).toEqual([2, 3]);
  });
});
