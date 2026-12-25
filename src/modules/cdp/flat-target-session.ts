import { logger } from '@utils/logger';
import type { CDPSessionLike } from './CDPSessionLike';

interface TargetAttachResponse {
  sessionId?: unknown;
}

interface FlatSessionConnectionLike {
  session(sessionId: string): CDPSessionLike | null;
}

export interface FlatSessionParentLike extends CDPSessionLike {
  connection?(): FlatSessionConnectionLike | undefined;
}

function readSessionId(response: unknown): string | null {
  if (typeof response !== 'object' || response === null) {
    return null;
  }
  const sessionId = (response as TargetAttachResponse).sessionId;
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
}

function readAttachedSessionId(session: CDPSessionLike): string | null {
  const sessionId = session.id?.();
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
}

async function rollbackAttachment(
  parentSession: FlatSessionParentLike,
  targetId: string,
  sessionId: string,
): Promise<void> {
  await parentSession.send('Target.detachFromTarget', { sessionId }).catch((error) => {
    logger.warn(
      `Failed to roll back CDP attachment for ${targetId} (session ${sessionId}): ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  });
}

/**
 * Attach to a CDP target using flat session multiplexing and resolve its child
 * session handle from the parent connection, rolling back on lookup failure.
 *
 * @param parentSession Parent CDP session supporting `Target.attachToTarget`.
 * @param targetId Target identifier to attach.
 * @returns Attached flat child CDP session.
 */
export async function attachToFlatTarget(
  parentSession: FlatSessionParentLike,
  targetId: string,
): Promise<CDPSessionLike> {
  const response = await parentSession.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  const sessionId = readSessionId(response);

  if (!sessionId) {
    throw new Error(`Target.attachToTarget did not return sessionId for ${targetId}`);
  }

  const connection = parentSession.connection?.();
  if (!connection || typeof connection.session !== 'function') {
    // The attach already succeeded server-side; roll it back so the target is
    // not left in a half-attached (orphaned) state.
    await rollbackAttachment(parentSession, targetId, sessionId);
    throw new Error(`CDP connection lookup unavailable for attached target ${targetId}`);
  }

  const attachedSession = connection.session(sessionId);
  if (!attachedSession) {
    await rollbackAttachment(parentSession, targetId, sessionId);
    throw new Error(`CDP attached target session ${sessionId} was not registered for ${targetId}`);
  }

  return attachedSession;
}

/**
 * Detach an attached flat CDP target session via its parent session.
 *
 * @param parentSession Parent CDP session supporting `Target.detachFromTarget`.
 * @param attachedSession Attached child session exposing its session id.
 */
export async function detachFromFlatTarget(
  parentSession: CDPSessionLike,
  attachedSession: CDPSessionLike,
): Promise<void> {
  const sessionId = readAttachedSessionId(attachedSession);
  if (!sessionId) {
    throw new Error('CDP attached target session id unavailable for detach');
  }

  await parentSession.send('Target.detachFromTarget', {
    sessionId,
  });
}
