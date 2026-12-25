import type { ConsoleMonitor } from '@server/domains/shared/modules/collector';
import type { DetailedDataManager } from '@utils/DetailedDataManager';
import type { ConsoleMessage } from '@modules/monitor/ConsoleMonitor';
import { PAGE_EVAL_MAX_SIZE_BYTES } from '@src/constants/browser';
import { argString, argNumber, argBool, argStringArray } from '@server/domains/shared/parse-args';
import { handleSafe } from '@server/domains/shared/ResponseBuilder';
import type { ToolResponse } from '@server/domains/shared/ResponseBuilder';
import { applyEvaluationPostFilters } from '@server/domains/browser/handlers/evaluation-utils';
import { ToolError } from '@errors/ToolError';

interface ConsoleHandlersDeps {
  consoleMonitor: ConsoleMonitor;
  detailedDataManager: DetailedDataManager;
}

function stripStackFields(message: ConsoleMessage): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...message };
  delete copy.stackTrace;
  delete copy.stack;
  return copy;
}

function requireIntegerInRange(
  value: number | undefined,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ToolError(
      'VALIDATION',
      `Invalid ${name}: expected an integer in [${min}, ${max}], got ${value}`,
    );
  }
  return value;
}

export class ConsoleHandlers {
  private deps: ConsoleHandlersDeps;
  constructor(deps: ConsoleHandlersDeps) {
    this.deps = deps;
  }

  async handleConsoleMonitor(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleSafe(async () => {
      const action = argString(args, 'action') as 'enable' | 'disable';
      if (action !== 'enable' && action !== 'disable') {
        throw new Error(`Invalid action: "${String(action)}". Expected "enable" or "disable".`);
      }
      if (action === 'enable') {
        await this.deps.consoleMonitor.enable();
        return { message: 'Console monitoring enabled' };
      }
      await this.deps.consoleMonitor.disable();
      return { message: 'Console monitoring disabled' };
    });
  }

  async handleConsoleGetLogs(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleSafe(async () => {
      const type = argString(args, 'type');
      const types = argStringArray(args, 'types');
      const limit = argNumber(args, 'limit');
      const since = argNumber(args, 'since');
      const requestedPageSize = requireIntegerInRange(
        argNumber(args, 'pageSize'),
        'pageSize',
        1,
        1000,
      );
      const requestedPageIdx = requireIntegerInRange(
        argNumber(args, 'pageIdx'),
        'pageIdx',
        0,
        Number.MAX_SAFE_INTEGER,
      );
      const includeStackTraces = argBool(args, 'includeStackTraces', false);
      const includePreservedMessages = argBool(args, 'includePreservedMessages', false);

      // Read the full buffer so filtering and pagination are consistent; the
      // monitor's own limit semantics (tail slice) are applied below.
      // Preserved messages from earlier navigations are only merged in when
      // explicitly requested, keeping the default response identical.
      let matched = includePreservedMessages
        ? this.deps.consoleMonitor.getLogs({ includePreservedMessages: true })
        : this.deps.consoleMonitor.getLogs();

      const typeFilter = new Set<string>();
      if (type) typeFilter.add(type);
      for (const entry of types) typeFilter.add(entry);
      if (typeFilter.size > 0) {
        matched = matched.filter((message) => typeFilter.has(message.type));
      }

      if (since !== undefined) {
        matched = matched.filter((message) => message.timestamp >= since);
      }

      const total = matched.length;
      const hasPagination = requestedPageSize !== undefined || requestedPageIdx !== undefined;
      const pageIdx = requestedPageIdx ?? 0;
      const pageSize = requestedPageSize ?? limit ?? total;

      let pageLogs: ConsoleMessage[];
      if (hasPagination) {
        const offset = pageIdx * pageSize;
        pageLogs = matched.slice(offset, offset + pageSize);
      } else if (limit !== undefined && limit > 0) {
        // Legacy behavior: `limit` returns the most recent N messages.
        pageLogs = matched.slice(-limit);
      } else {
        pageLogs = matched;
      }

      const logs = includeStackTraces
        ? pageLogs
        : pageLogs.map((message) => stripStackFields(message));

      // Threshold follows DETAILED_DATA_SMART_THRESHOLD_BYTES (env-configurable).
      const payload: Record<string, unknown> = {
        count: logs.length,
        total,
        pageIdx,
        pageSize,
        logs,
      };
      if (includePreservedMessages) {
        const navigationInfo = this.deps.consoleMonitor.getPreservedNavigationInfo();
        payload.preservedNavigationCount = navigationInfo.preservedNavigationCount;
        payload.navigationArchived = navigationInfo.navigationArchived;
      }
      const result = await this.deps.detailedDataManager.smartHandle(payload);
      return result as Record<string, unknown>;
    });
  }

  async handleConsoleExecute(args: Record<string, unknown>): Promise<ToolResponse> {
    return handleSafe(async () => {
      const expression = argString(args, 'expression', '');
      const maxSize = argNumber(args, 'maxSize', PAGE_EVAL_MAX_SIZE_BYTES);
      const stripBase64 = argBool(args, 'stripBase64', false);

      if (!expression.trim()) throw new Error('expression is required');

      const raw = await this.deps.consoleMonitor.execute(expression);
      const processed = await applyEvaluationPostFilters(raw, this.deps.detailedDataManager, {
        autoSummarize: true,
        maxSize,
        stripBase64,
      });
      return { result: processed } as Record<string, unknown>;
    });
  }
}
