/**
 * Network interception handlers — response interception, rule management.
 *
 * Extracted from AdvancedToolHandlersIntercept (handlers.impl.core.runtime.intercept.ts).
 */

import { ToolError } from '@errors/ToolError';
import {
  FETCH_RESOURCE_TYPES,
  MAX_FETCH_BODY_BYTES,
  type FetchInterceptAction,
  type FetchInterceptRule,
  type FetchResourceType,
} from '@modules/monitor/FetchInterceptor';
import type { ConsoleMonitor } from '@server/domains/shared/modules/collector';
import type { EventBus, ServerEventMap } from '@server/EventBus';
import { handleSafe, R } from '@server/domains/shared/ResponseBuilder';
import { stat } from 'node:fs/promises';
import { emitEvent } from './shared';

interface InterceptRuleInput {
  urlPattern: string;
  urlPatternType?: 'glob' | 'regex';
  stage?: 'Request' | 'Response';
  interceptAction?: FetchInterceptAction;
  responseCode?: number;
  responseHeaders?: Record<string, string>;
  responseBody?: string;
  resourceType?: FetchResourceType;
  bodyPath?: string;
  upstream?: string;
  allowOrigin?: string;
}

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export interface InterceptHandlerDeps {
  consoleMonitor: ConsoleMonitor;
  eventBus?: EventBus<ServerEventMap>;
}

export class InterceptHandlers {
  private deps: InterceptHandlerDeps;
  constructor(deps: InterceptHandlerDeps) {
    this.deps = deps;
  }

  async handleNetworkInterceptResponse(args: Record<string, unknown>) {
    try {
      const rules = await this.parseInterceptRules(args);

      if (rules.length === 0) {
        return R.fail(
          'No valid rules provided. Provide either "urlPattern" (single) or "rules" array (batch).',
        )
          .merge({
            usage: {
              single: {
                urlPattern: '*api/status*',
                responseCode: 200,
                responseBody: '{"status":"active"}',
              },
              batch: {
                rules: [
                  {
                    urlPattern: '*api/status*',
                    resourceType: 'fetch',
                    body: './mocks/status.json',
                  },
                ],
              },
            },
          })
          .json();
      }

      // Snapshot existing rule IDs so replaced (upserted) rules can be reported.
      const existingIds = new Set(
        this.readRuleObjects()
          .map((rule) => rule.id)
          .filter((id): id is string => typeof id === 'string'),
      );

      const createdRules = await this.deps.consoleMonitor.enableFetchIntercept(rules);
      const status = this.deps.consoleMonitor.getFetchInterceptStatus();
      emitEvent(this.deps.eventBus, 'network:intercept_started', {
        interceptType: 'fetch',
        timestamp: new Date().toISOString(),
      });

      const summaries = createdRules.map((rule) => this.toCreatedRuleSummary(rule, existingIds));
      const updatedCount = summaries.filter((summary) => summary.updated === true).length;
      const message =
        updatedCount > 0
          ? `Added or updated ${summaries.length} interception rule(s) ` +
            `(${updatedCount} replaced an existing rule)`
          : `Added ${summaries.length} interception rule(s)`;

      return R.ok()
        .merge({
          message,
          createdRules: summaries,
          totalActiveRules: Array.isArray(status?.rules) ? status.rules.length : summaries.length,
          hint:
            'Use network_intercept(action: "list") to see all rules and hit counts. ' +
            'Use network_intercept(action: "disable") to remove rules.',
        })
        .json();
    } catch (error) {
      const failure = R.fail(error);
      if (error instanceof ToolError && error.code === 'VALIDATION') {
        return failure.json();
      }
      return failure
        .merge({
          hint: 'Ensure browser is launched and a page is active before enabling interception.',
        })
        .json();
    }
  }

  async handleNetworkInterceptList(_args: Record<string, unknown>) {
    const status = this.deps.consoleMonitor.getFetchInterceptStatus();
    const rawRules: unknown[] = Array.isArray(status?.rules) ? status.rules : [];
    const rules = rawRules.map((rule) => (isObjectRecord(rule) ? this.toRuleView(rule) : rule));

    return R.ok()
      .merge({
        enabled: status?.enabled === true,
        rules,
        totalHits: typeof status?.totalHits === 'number' ? status.totalHits : 0,
      })
      .merge({
        hint:
          rules.length > 0
            ? 'Use network_intercept(action: "disable", ruleId) to remove a specific rule, ' +
              'network_intercept(action: "disable", urlPattern/resourceType) to remove matching rules, ' +
              'or network_intercept(action: "disable", all: true) to remove all.'
            : 'No active interception rules. Use network_intercept(action: "add") to add rules.',
      })
      .json();
  }

  async handleNetworkInterceptDisable(args: Record<string, unknown>) {
    const ruleId =
      typeof args.ruleId === 'string' && args.ruleId.length > 0 ? args.ruleId : undefined;
    const all = args.all === true;
    const urlPattern =
      typeof args.urlPattern === 'string' && args.urlPattern.length > 0
        ? args.urlPattern
        : undefined;
    const rawResourceType = args.resourceType;
    const hasResourceType =
      rawResourceType !== undefined && rawResourceType !== null && rawResourceType !== '';

    if (!ruleId && !all && !urlPattern && !hasResourceType) {
      return R.fail(
        'Provide either "ruleId" to remove a specific rule, "all": true to disable all, ' +
          'or a filter ("urlPattern" and/or "resourceType").',
      ).json();
    }

    return handleSafe(async () => {
      if (all) {
        const before = this.readRuleObjects();
        const result = await this.deps.consoleMonitor.disableFetchIntercept();
        return {
          message: `Disabled all interception. Removed ${result.removedRules} rule(s).`,
          removedRules: result.removedRules,
          remainingRules: 0,
          removed: before.map((rule) => this.toRemovedRule(rule)),
        };
      }

      if (ruleId) {
        const removed = await this.deps.consoleMonitor.removeFetchInterceptRule(ruleId);
        return {
          success: removed,
          message: removed ? `Rule ${ruleId} removed.` : `Rule ${ruleId} not found.`,
          removedRules: removed ? 1 : 0,
          remainingRules: this.readRuleObjects().length,
          removed: removed ? [{ id: ruleId }] : [],
        };
      }

      const resourceType = this.parseResourceType(rawResourceType, '');
      const matching = this.readRuleObjects().filter(
        (rule) =>
          typeof rule.id === 'string' &&
          (urlPattern === undefined || rule.urlPattern === urlPattern) &&
          (resourceType === undefined || rule.resourceType === resourceType),
      );

      const removed: Array<Record<string, unknown>> = [];
      for (const rule of matching) {
        const removedOk = await this.deps.consoleMonitor.removeFetchInterceptRule(
          rule.id as string,
        );
        if (removedOk) {
          removed.push(this.toRemovedRule(rule));
        }
      }

      return {
        success: removed.length > 0,
        message:
          removed.length > 0
            ? `Removed ${removed.length} interception rule(s) matching the filter.`
            : 'No interception rules matched the filter.',
        removedRules: removed.length,
        remainingRules: this.readRuleObjects().length,
        removed,
      };
    });
  }

  // ── Private Helpers ──

  private async parseInterceptRules(args: Record<string, unknown>): Promise<InterceptRuleInput[]> {
    const rules: InterceptRuleInput[] = [];

    if (Array.isArray(args.rules)) {
      for (let index = 0; index < args.rules.length; index++) {
        const rawRule = args.rules[index];
        if (isObjectRecord(rawRule) && typeof rawRule.urlPattern === 'string') {
          rules.push(await this.toInterceptRule(rawRule, `rules[${index}]: `));
        }
      }
    } else if (typeof args.urlPattern === 'string') {
      rules.push(await this.toInterceptRule(args, ''));
    }

    return rules;
  }

  private async toInterceptRule(
    source: Record<string, unknown>,
    prefix: string,
  ): Promise<InterceptRuleInput> {
    const body = this.optionalString(source, 'body', prefix);
    const upstream = this.optionalString(source, 'upstream', prefix);
    const allowOrigin = this.optionalString(source, 'allowOrigin', prefix);
    const resourceType = this.parseResourceType(source.resourceType, prefix);
    const responseBodyProvided = source.responseBody !== undefined && source.responseBody !== null;

    if (body && upstream) {
      throw new ToolError('VALIDATION', `${prefix}body and upstream are mutually exclusive.`);
    }
    if (body && responseBodyProvided) {
      throw new ToolError(
        'VALIDATION',
        `${prefix}body cannot be combined with responseBody; pick a single mock source.`,
      );
    }
    if (allowOrigin && !body && !upstream && !responseBodyProvided) {
      throw new ToolError(
        'VALIDATION',
        `${prefix}allowOrigin requires body, upstream, or responseBody to be set.`,
      );
    }
    if (body) {
      await this.assertBodyFile(body, prefix);
    }
    if (upstream) {
      this.assertUpstreamUrl(upstream, prefix);
    }

    return {
      urlPattern: source.urlPattern as string,
      urlPatternType: source.urlPatternType === 'regex' ? 'regex' : 'glob',
      stage: source.stage === 'Request' ? 'Request' : 'Response',
      interceptAction: this.toInterceptAction(source.interceptAction),
      responseCode: typeof source.responseCode === 'number' ? source.responseCode : undefined,
      responseHeaders: isObjectRecord(source.responseHeaders)
        ? (source.responseHeaders as Record<string, string>)
        : undefined,
      responseBody:
        typeof source.responseBody === 'string'
          ? source.responseBody
          : source.responseBody !== null && typeof source.responseBody === 'object'
            ? JSON.stringify(source.responseBody)
            : undefined,
      resourceType,
      bodyPath: body,
      upstream,
      allowOrigin,
    };
  }

  private optionalString(
    source: Record<string, unknown>,
    key: string,
    prefix: string,
  ): string | undefined {
    const value = source[key];
    if (value === undefined || value === null || value === '') {
      return undefined;
    }
    if (typeof value !== 'string') {
      throw new ToolError('VALIDATION', `${prefix}${key} must be a string.`);
    }
    return value;
  }

  private parseResourceType(value: unknown, prefix: string): FetchResourceType | undefined {
    if (value === undefined || value === null || value === '') {
      return undefined;
    }
    if (typeof value !== 'string') {
      throw new ToolError('VALIDATION', `${prefix}resourceType must be a string.`);
    }
    const normalized = value.trim().toLowerCase();
    if (!(FETCH_RESOURCE_TYPES as readonly string[]).includes(normalized)) {
      throw new ToolError(
        'VALIDATION',
        `${prefix}Invalid resourceType "${value}". Expected one of: ${FETCH_RESOURCE_TYPES.join(', ')}.`,
      );
    }
    return normalized as FetchResourceType;
  }

  private async assertBodyFile(bodyPath: string, prefix: string): Promise<void> {
    let stats;
    try {
      stats = await stat(bodyPath);
    } catch (error) {
      throw new ToolError('VALIDATION', `${prefix}body file not found: ${bodyPath}`, {
        cause: error instanceof Error ? error : undefined,
      });
    }
    if (!stats.isFile()) {
      throw new ToolError('VALIDATION', `${prefix}body must point to a regular file: ${bodyPath}`);
    }
    if (stats.size > MAX_FETCH_BODY_BYTES) {
      throw new ToolError(
        'VALIDATION',
        `${prefix}body file is ${stats.size} bytes; the maximum is ${MAX_FETCH_BODY_BYTES} bytes (5 MiB).`,
      );
    }
  }

  private assertUpstreamUrl(upstream: string, prefix: string): void {
    let parsed: URL;
    try {
      parsed = new URL(upstream);
    } catch {
      throw new ToolError(
        'VALIDATION',
        `${prefix}upstream must be an absolute http(s) URL: ${upstream}`,
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ToolError('VALIDATION', `${prefix}upstream must use http or https: ${upstream}`);
    }
  }

  private toCreatedRuleSummary(
    rule: FetchInterceptRule,
    existingIds: ReadonlySet<string>,
  ): Record<string, unknown> {
    const summary: Record<string, unknown> = {
      id: rule.id,
      urlPattern: rule.urlPattern,
      interceptAction: rule.interceptAction,
      stage: rule.stage,
      responseCode: rule.responseCode,
    };
    if (rule.resourceType) {
      summary.resourceType = rule.resourceType;
    }
    if (rule.bodyPath) {
      summary.hasBody = true;
    }
    if (rule.upstream) {
      summary.upstream = rule.upstream;
    }
    if (rule.allowOrigin) {
      summary.allowOrigin = rule.allowOrigin;
    }
    if (existingIds.has(rule.id)) {
      summary.updated = true;
      summary.replacedRuleId = rule.id;
    }
    return summary;
  }

  /** Public rule view — never exposes the local body file path. */
  private toRuleView(rule: Record<string, unknown>): Record<string, unknown> {
    return {
      id: rule.id,
      urlPattern: rule.urlPattern,
      urlPatternType: rule.urlPatternType,
      stage: rule.stage,
      interceptAction: rule.interceptAction,
      responseCode: rule.responseCode,
      responseHeaders: rule.responseHeaders,
      responseBody: rule.responseBody,
      resourceType: rule.resourceType,
      hasBody: typeof rule.bodyPath === 'string',
      upstream: rule.upstream,
      allowOrigin: rule.allowOrigin,
      hitCount: rule.hitCount,
      createdAt: rule.createdAt,
    };
  }

  private toRemovedRule(rule: Record<string, unknown>): Record<string, unknown> {
    const removed: Record<string, unknown> = {
      id: rule.id,
      urlPattern: rule.urlPattern,
    };
    if (typeof rule.resourceType === 'string') {
      removed.resourceType = rule.resourceType;
    }
    return removed;
  }

  private readRuleObjects(): Array<Record<string, unknown>> {
    const status = this.deps.consoleMonitor.getFetchInterceptStatus();
    const rules: unknown = status?.rules;
    return Array.isArray(rules) ? rules.filter(isObjectRecord) : [];
  }

  private toInterceptAction(value: unknown): FetchInterceptAction {
    if (value === 'continue' || value === 'abort') {
      return value;
    }
    return 'fulfill';
  }
}
