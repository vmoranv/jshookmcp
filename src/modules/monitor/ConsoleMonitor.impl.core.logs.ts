import { logger } from '@utils/logger';
import type {
  ConsoleMessage,
  ExceptionInfo,
} from '@modules/monitor/ConsoleMonitor.impl.core.class';

interface LogsCoreContext {
  contextSwitchPending?: boolean;
  messages: ConsoleMessage[];
  exceptions: ExceptionInfo[];
  preservedNavigations?: ConsoleMessage[][];
}

function asLogsCoreContext(ctx: unknown): LogsCoreContext {
  return ctx as LogsCoreContext;
}

export function getLogsCore(
  ctx: unknown,
  filter?: {
    type?: 'log' | 'warn' | 'error' | 'info' | 'debug';
    limit?: number;
    since?: number;
    includePreservedMessages?: boolean;
  },
): ConsoleMessage[] {
  const coreCtx = asLogsCoreContext(ctx);
  if (coreCtx.contextSwitchPending) {
    return [];
  }
  // Preserved snapshots are stored oldest-first, so flattening them before the
  // live buffer yields a chronological merged list.
  let logs = filter?.includePreservedMessages
    ? (coreCtx.preservedNavigations ?? []).flat().concat(coreCtx.messages)
    : coreCtx.messages;

  if (filter?.type) {
    logs = logs.filter((msg) => msg.type === filter.type);
  }

  const since = filter?.since;
  if (since !== undefined) {
    logs = logs.filter((msg) => msg.timestamp >= since);
  }

  if (filter?.limit) {
    logs = logs.slice(-filter.limit);
  }

  logger.debug(`getLogs: ${logs.length} messages`);
  return logs;
}

export function getPreservedNavigationInfoCore(ctx: unknown): {
  preservedNavigationCount: number;
  navigationArchived: boolean;
} {
  const preservedCount = asLogsCoreContext(ctx).preservedNavigations?.length ?? 0;
  return {
    preservedNavigationCount: preservedCount,
    navigationArchived: preservedCount > 0,
  };
}

export function clearLogsCore(ctx: unknown): void {
  const coreCtx = asLogsCoreContext(ctx);
  coreCtx.messages = [];
  coreCtx.preservedNavigations = [];
  logger.info('Console logs cleared');
}

export function getStatsCore(ctx: unknown): {
  totalMessages: number;
  byType: Record<string, number>;
} {
  const coreCtx = asLogsCoreContext(ctx);
  if (coreCtx.contextSwitchPending) {
    return {
      totalMessages: 0,
      byType: {},
    };
  }
  const byType: Record<string, number> = {};

  for (const msg of coreCtx.messages) {
    byType[msg.type] = (byType[msg.type] || 0) + 1;
  }

  return {
    totalMessages: coreCtx.messages.length,
    byType,
  };
}

export function getExceptionsCore(
  ctx: unknown,
  filter?: { url?: string; limit?: number; since?: number },
): ExceptionInfo[] {
  const coreCtx = asLogsCoreContext(ctx);
  if (coreCtx.contextSwitchPending) {
    return [];
  }
  let exceptions = coreCtx.exceptions;

  if (filter?.url) {
    exceptions = exceptions.filter((ex) => ex.url?.includes(filter.url!));
  }

  const since = filter?.since;
  if (since !== undefined) {
    exceptions = exceptions.filter((ex) => ex.timestamp >= since);
  }

  if (filter?.limit) {
    exceptions = exceptions.slice(-filter.limit);
  }

  return exceptions;
}

export function clearExceptionsCore(ctx: unknown): void {
  const coreCtx = asLogsCoreContext(ctx);
  coreCtx.exceptions = [];
  logger.info('Exceptions cleared');
}
