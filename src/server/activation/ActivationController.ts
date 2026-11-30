/**
 * ActivationController — event-driven auto-boost & auto-prune for tool domains.
 *
 * Subscribes to EventBus events and automatically:
 * - Boosts relevant domains when event patterns are detected (e.g., breakpoint → debugger)
 * - Enforces debounced cool-down (default 30s) to prevent feedback loops
 * - Tracks domain activity for auto-pruning (delegated to AutoPruner)
 *
 * Platform filtering is NOT done here: each domain's manifest drops its
 * Win32-only tools at registration time (see `WIN32_ONLY_TOOLS` in the
 * `memory`, `process` and `syscall-hook` manifests), so a platform-ineligible
 * tool never reaches a tool list in the first place.
 *
 * Requirements addressed: BOOST-01, BOOST-02, BOOST-03, BOOST-04
 */
import type { EventBus, ServerEventMap } from '@server/EventBus';
import type { MCPServerContext } from '@server/MCPServer.context';
import { handleActivateDomain } from '@server/MCPServer.search.handlers.domain';
import { deactivateDomainOnExpiry } from '@server/MCPServer.activation.ttl';
import type { ToolResponse } from '@server/types';
import type { ActivationControllerOptions, BoostRule, EventRecord } from './types';
import { CompoundConditionEngine, type ConditionState } from './CompoundConditionEngine';
import { PredictiveBooster } from './PredictiveBooster';
import { AutoPruner } from './AutoPruner';
import { getToolDomain, getProfileDomains } from '@server/ToolCatalog';
import { logger } from '@utils/logger';
import { RingBuffer } from '@utils/RingBuffer';
import {
  ACTIVATION_BOOST_WINDOW_MS,
  ACTIVATION_COMPOUND_EVAL_EVERY,
  ACTIVATION_COOLDOWN_MS,
  ACTIVATION_EVENT_HISTORY_MAX,
  ACTIVATION_TTL_MINUTES,
} from '@src/constants';

/**
 * True only when `handleActivateDomain` actually activated the domain.
 *
 * It reports failure by returning `{ success: false, error }` inside a text
 * content block rather than by throwing, and it does not set `isError` on
 * those paths — so neither "did not throw" nor `isError` is a valid success
 * test. The `success` field in the JSON payload is the only reliable signal.
 * Anything unparseable is treated as failure, so a future response shape
 * cannot silently promote a failed boost to an auto-activation.
 */
function isSuccessfulActivation(response: ToolResponse): boolean {
  const text = response.content?.find((part) => part.type === 'text')?.text;
  if (typeof text !== 'string') {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return (
      parsed !== null &&
      typeof parsed === 'object' &&
      (parsed as { success?: unknown }).success === true
    );
  } catch {
    return false;
  }
}

/**
 * Default boost rules mapping events to domain activations.
 *
 * Each rule fires when its event pattern is detected on the EventBus and the
 * threshold is met within the sliding window.  The handler-level emit sites
 * are listed in the corresponding domain handlers.
 */
const DEFAULT_BOOST_RULES: BoostRule[] = [
  {
    eventPattern: 'debugger:breakpoint_hit',
    targetDomains: ['debugger'],
    threshold: 1,
    windowMs: ACTIVATION_BOOST_WINDOW_MS,
    priority: 10,
  },
  {
    eventPattern: 'browser:navigated',
    targetDomains: ['browser'],
    threshold: 1,
    windowMs: ACTIVATION_BOOST_WINDOW_MS,
    priority: 10,
  },
  {
    eventPattern: 'memory:scan_completed',
    targetDomains: ['memory'],
    threshold: 1,
    windowMs: ACTIVATION_BOOST_WINDOW_MS,
    priority: 10,
  },
  {
    eventPattern: 'network:intercept_started',
    targetDomains: ['network', 'instrumentation'],
    threshold: 1,
    windowMs: ACTIVATION_BOOST_WINDOW_MS,
    priority: 9,
  },
  {
    eventPattern: 'v8:heap_captured',
    targetDomains: ['v8-inspector'],
    threshold: 1,
    windowMs: ACTIVATION_BOOST_WINDOW_MS,
    priority: 10,
  },
  {
    eventPattern: 'tls:keylog_started',
    targetDomains: ['tls-inspector'],
    threshold: 1,
    windowMs: ACTIVATION_BOOST_WINDOW_MS,
    priority: 10,
  },
  {
    eventPattern: 'skia:scene_captured',
    targetDomains: ['canvas'],
    threshold: 1,
    windowMs: ACTIVATION_BOOST_WINDOW_MS,
    priority: 10,
  },
  {
    eventPattern: 'frida:attached',
    targetDomains: ['binary-instrument'],
    threshold: 1,
    windowMs: ACTIVATION_BOOST_WINDOW_MS,
    priority: 10,
  },
  {
    eventPattern: 'adb:device_connected',
    targetDomains: ['adb-bridge'],
    threshold: 1,
    windowMs: ACTIVATION_BOOST_WINDOW_MS,
    priority: 10,
  },
  {
    eventPattern: 'mojo:message_captured',
    targetDomains: ['mojo-ipc'],
    threshold: 1,
    windowMs: ACTIVATION_BOOST_WINDOW_MS,
    priority: 10,
  },
  {
    eventPattern: 'syscall:trace_started',
    targetDomains: ['syscall-hook'],
    threshold: 1,
    windowMs: ACTIVATION_BOOST_WINDOW_MS,
    priority: 10,
  },
  {
    eventPattern: 'protocol:pattern_detected',
    targetDomains: ['protocol-analysis'],
    threshold: 1,
    windowMs: ACTIVATION_BOOST_WINDOW_MS,
    priority: 10,
  },
];

export class ActivationController {
  private readonly eventBus: EventBus<ServerEventMap>;
  private readonly ctx: MCPServerContext;
  private readonly cooldownMs: number;
  private readonly boostRules: BoostRule[];
  private readonly unsubscribers: Array<() => void> = [];

  /** Per-domain last-boost timestamp for debounce. */
  private readonly lastBoostTime = new Map<string, number>();

  /** Per-domain last activity timestamp. */
  private readonly lastActivity = new Map<string, number>();

  /** Sliding window of recent events for pattern matching (bounded O(1) ring buffer). */
  private readonly eventHistory: RingBuffer<EventRecord>;

  /** Max events to keep in sliding window. */
  private readonly maxEventHistory: number;

  /** Tool call counter for periodic compound evaluation. */
  private toolCallCount = 0;

  /** How often (in tool calls) compound conditions are evaluated. */
  private readonly compoundEvalEvery: number;

  /** Wave 2 sub-components. */
  private readonly compoundEngine: CompoundConditionEngine;
  private readonly predictiveBooster: PredictiveBooster;
  private readonly autoPruner: AutoPruner;

  private disposed = false;

  constructor(
    eventBus: EventBus<ServerEventMap>,
    ctx: MCPServerContext,
    options: ActivationControllerOptions = {},
  ) {
    this.eventBus = eventBus;
    this.ctx = ctx;
    this.cooldownMs = options.cooldownMs ?? ACTIVATION_COOLDOWN_MS;
    this.maxEventHistory = ACTIVATION_EVENT_HISTORY_MAX;
    this.eventHistory = new RingBuffer<EventRecord>(this.maxEventHistory);
    this.compoundEvalEvery = Math.max(1, ACTIVATION_COMPOUND_EVAL_EVERY);

    // Merge default + custom boost rules, sort by priority descending
    const customRules = options.boostRules ?? [];
    this.boostRules = [...DEFAULT_BOOST_RULES, ...customRules].toSorted(
      (a, b) => b.priority - a.priority,
    );

    // Initialize Wave 2 sub-components
    this.compoundEngine = new CompoundConditionEngine();
    this.predictiveBooster = new PredictiveBooster();

    const baseDomains = new Set(getProfileDomains(ctx.baseTier));
    // The callback is the whole point of AutoPruner. It used to only log, so
    // the sweep announced a prune (log + `activation:domain_pruned`) while
    // every tool stayed activated and routed — the event asserted a state
    // change that never happened. Delegate to the TTL teardown instead of
    // duplicating it: it is generation-guarded against stale timers and is a
    // safe no-op when the domain has no TTL entry.
    this.autoPruner = new AutoPruner(eventBus, baseDomains, (domain) => {
      logger.info(`[ActivationController] Auto-pruning domain "${domain}"`);
      void deactivateDomainOnExpiry(this.ctx, domain).catch((err) => {
        logger.error(`[ActivationController] Auto-prune of domain "${domain}" failed:`, err);
      });
    });

    this.subscribe();

    logger.info(
      `[ActivationController] Initialized with ${this.boostRules.length} boost rules, ` +
        `cooldown=${this.cooldownMs}ms, platform=${process.platform}, ` +
        `${this.compoundEngine.conditionCount} compound conditions`,
    );
  }

  /** Subscribe to relevant EventBus events. */
  private subscribe(): void {
    // tool:called → track domain activity, update predictive booster, auto-pruner
    this.unsubscribers.push(
      this.eventBus.on('tool:called', (payload) => {
        this.recordEvent('tool:called', payload);
        if (payload.domain) {
          this.lastActivity.set(payload.domain, Date.now());
          this.autoPruner.recordActivity(payload.domain);
        }

        // Predictive boosting
        this.predictiveBooster.recordCall(payload.toolName);
        const predictedDomains = this.predictiveBooster.predictNextDomains(
          payload.toolName,
          (name) => getToolDomain(name) ?? null,
        );
        for (const domain of predictedDomains) {
          void this.attemptBoost(domain, `predictive: ${payload.toolName} → ${domain}`).catch(
            (err) => {
              logger.error(
                `[ActivationController] Predictive boost of domain "${domain}" failed:`,
                err,
              );
            },
          );
        }

        // Evaluate compound conditions every N tool calls (env-tunable)
        this.toolCallCount++;
        if (this.toolCallCount % this.compoundEvalEvery === 0) {
          this.evaluateCompoundConditions();
        }
      }),
    );

    // Boost-rule patterns are prefixes (`debugger:` must react to
    // `debugger:breakpoint_hit`), so subscribe to the wildcard channel and
    // match there. Subscribing each raw pattern with `on()` made every prefix
    // rule inert: it listened for an event name nothing ever emits.
    this.unsubscribers.push(
      this.eventBus.onAny(({ event, payload }) => {
        const matches = this.boostRules.some(
          (rule) => rule.eventPattern.length > 0 && event.startsWith(rule.eventPattern),
        );
        if (!matches) return;
        this.recordEvent(event, payload);
        return this.evaluateBoostRules(event).catch((err) => {
          logger.error(`[ActivationController] Boost evaluation failed for "${event}":`, err);
        });
      }),
    );
  }

  /** Record an event in the bounded sliding window (O(1) ring-buffer push). */
  private recordEvent(event: string, payload: unknown): void {
    // Event-history consumers only read `toolName` back out of the payload
    // (recentToolCalls + the tool_called_recently predicate), so retain a
    // lightweight summary instead of the full payload to keep memory bounded.
    const toolName = (payload as { toolName?: unknown } | null | undefined)?.toolName;
    const summary = typeof toolName === 'string' ? { toolName } : undefined;
    this.eventHistory.push({ event, timestamp: Date.now(), payload: summary });
  }

  /** Evaluate all boost rules for a given event. */
  private async evaluateBoostRules(eventName: string): Promise<void> {
    const now = Date.now();

    for (const rule of this.boostRules) {
      // Check if the event matches the rule's pattern
      if (!eventName.startsWith(rule.eventPattern)) continue;

      // Count matching events within the window
      const windowStart = now - rule.windowMs;
      const matchCount = this.eventHistory
        .toArray()
        .filter((e) => e.event.startsWith(rule.eventPattern) && e.timestamp >= windowStart).length;

      if (matchCount >= rule.threshold) {
        await Promise.all(
          rule.targetDomains.map((domain) =>
            this.attemptBoost(domain, `rule:${rule.eventPattern} (${matchCount} events)`),
          ),
        );
      }
    }
  }

  /**
   * Attempt to boost a domain, respecting the debounce cooldown.
   * Only boosts if the domain is not already in the enabled set.
   */
  private async attemptBoost(domain: string, reason: string): Promise<void> {
    if (this.disposed) return;

    const now = Date.now();
    const lastBoost = this.lastBoostTime.get(domain) ?? 0;

    // Debounce check
    if (now - lastBoost < this.cooldownMs) {
      return;
    }

    // Skip if domain is already enabled/active
    if (this.ctx.enabledDomains.has(domain)) {
      return;
    }

    this.lastBoostTime.set(domain, now);

    logger.info(`[ActivationController] Boosting domain "${domain}" — reason: ${reason}`);

    const result = await handleActivateDomain(
      this.ctx,
      { domain, ttlMinutes: ACTIVATION_TTL_MINUTES },
      { cause: 'boost' },
    );

    // This is the only auto-activation path (`attemptBoost` serves predictive
    // boosting, boost rules and compound conditions), so it is where a domain
    // becomes "auto-activated" and earns the shorter inactivity leash. Without
    // this call `autoActivatedDomains` stayed empty for the life of the
    // process and AUTOPRUNE_AUTO_INACTIVITY_MS was unreachable.
    //
    // Gated on the returned `success` flag, NOT on the absence of a throw:
    // handleActivateDomain reports a rejected domain by RETURNING
    // `{ success: false, error }` (unknown domain, or an empty domain name) and
    // never throws, so "did not throw" would mark a domain that was never
    // activated as auto-activated — seeding lastActivity and letting the
    // pruner later emit `activation:domain_pruned` for a domain that never
    // existed in the registry.
    if (!isSuccessfulActivation(result)) {
      logger.warn(
        `[ActivationController] Boost of domain "${domain}" did not succeed; not marking auto-activated`,
      );
      return;
    }
    this.autoPruner.markAutoActivated(domain);

    await this.eventBus.emit('activation:domain_boosted', {
      domain,
      reason,
      timestamp: new Date().toISOString(),
    });
  }

  /** Evaluate compound conditions and boost matching domains. */
  private evaluateCompoundConditions(): void {
    const history = this.eventHistory.toArray();
    const state: ConditionState = {
      platform: process.platform,
      activeDomains: this.ctx.enabledDomains,
      eventHistory: history,
      recentToolCalls: history
        .filter((e) => e.event === 'tool:called')
        .map((e) => (e.payload as { toolName?: string })?.toolName ?? ''),
    };

    const domainsToBoost = this.compoundEngine.evaluate(state);
    for (const domain of domainsToBoost) {
      void this.attemptBoost(domain, `compound condition`).catch((err) => {
        logger.error(
          `[ActivationController] Compound-condition boost of domain "${domain}" failed:`,
          err,
        );
      });
    }
  }

  /** Get the last activity timestamp for a domain. */
  getLastActivity(domain: string): number | undefined {
    return this.lastActivity.get(domain);
  }

  /** Get all event history for testing/debugging. */
  getEventHistory(): readonly EventRecord[] {
    return this.eventHistory.toArray();
  }

  /** Get the last boost time for a domain (for testing). */
  getLastBoostTime(domain: string): number | undefined {
    return this.lastBoostTime.get(domain);
  }

  /** Get the predictive booster (for testing). */
  getPredictiveBooster(): PredictiveBooster {
    return this.predictiveBooster;
  }

  /** Get the auto pruner (for testing). */
  getAutoPruner(): AutoPruner {
    return this.autoPruner;
  }

  /** Clean up all subscriptions and timers. */
  dispose(): void {
    this.disposed = true;
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
    this.lastBoostTime.clear();
    this.lastActivity.clear();
    this.eventHistory.clear();
    this.autoPruner.dispose();
    this.predictiveBooster.reset();
    logger.info('[ActivationController] Disposed');
  }
}

/**
 * Read-only accessor for the default rule table, used by
 * `scripts/audit/event-contracts.mjs`.
 *
 * That audit exists because nothing else can validate these event names. The
 * `[key: string]: unknown` index signature on `ServerEventMap`
 * (`src/server/EventBus.ts`) widens `keyof ServerEventMap` to `string |
 * number`, so typing `eventPattern` as `keyof ServerEventMap` would accept any
 * string at all — the check would read as a guarantee while providing none.
 *
 * A rule naming an event that no code ever emits therefore compiles, loads and
 * subscribes without a single failure. That is exactly how
 * `adb:device_connected` sat inert: the emitter was deleted in b428982b, the
 * tool was restored in e36194d9 without it, and `listenerCount()` stayed 1.
 */
export function getDefaultBoostRules(): readonly BoostRule[] {
  return DEFAULT_BOOST_RULES;
}
