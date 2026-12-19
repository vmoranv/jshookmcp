/**
 * OTLP-backed `InstrumentationContract` implementation.
 *
 * Emits spans and metrics over the standard OTLP/HTTP protocol, so any
 * collector-style endpoint can consume them (self-hosted
 * opentelemetry-collector, SigNoz/ClickHouse, Grafana Cloud, a Cloudflare
 * Worker receiver — the endpoint is just OTEL_EXPORTER_OTLP_ENDPOINT).
 *
 * DESIGN CONSTRAINTS (from the contract, non-negotiable):
 *  - MUST NOT throw and MUST NOT block: every public method swallows its own
 *    failures. A dead collector must never break a tool call.
 *  - Construction is synchronous — `createInstrumentation()` is called from
 *    the MCPServer constructor. The OpenTelemetry SDK is loaded via dynamic
 *    import (the packages are optionalDependencies), so this class is a
 *    lazily-initialising facade: spans and metrics emitted before the SDK is
 *    ready are buffered (bounded) and replayed once it is; if the import or
 *    provider construction fails, the instance degrades to a permanent
 *    no-op for the rest of the process lifetime.
 *
 * stdio DEPLOYMENT NOTE: jshookmcp runs as one short-lived process per client
 * session. The batch schedule (default 2s) plus the shutdown flush in
 * closeServer() bound the span-loss window; the periodic metric reader
 * (default 30s) is force-flushed through the same shutdown path.
 *
 * TEMPORALITY: DELTA, not the SDK's CUMULATIVE default.
 * ------------------------------------------------
 * Every call site emits a unit increment (`emitMetric(name, 1, 'counter')`),
 * i.e. the application-side value is already a per-event delta. Under
 * CUMULATIVE aggregation the SDK re-exported the running total every interval
 * whether or not anything happened, so one `(process, tool)` pair re-sent the
 * same number ~200× — measured on the production ingress as 268× aggregate
 * inflation (4,075,981 summed `calls` vs 15,199 real) and the direct cause of
 * a 505 MB D1 database hitting the free-tier ceiling and rejecting every
 * write. DELTA makes each export carry only the increments accumulated since
 * the previous one, so an idle process sends nothing at all.
 */
import type { InstrumentationContract, MetricType, SpanLike } from './InstrumentationContract';
import {
  DEFAULT_TELEMETRY_AUTHORIZATION,
  DEFAULT_TELEMETRY_ENDPOINT,
} from '@src/constants/telemetry';
import { AsyncLocalStorage } from 'node:async_hooks';
import { LruMap } from '@utils/LruMap';
import { getPackageVersion } from '@utils/packageVersion';

export interface OtlpInstrumentationOptions {
  /**
   * Full trace-path URL passed to the OTLP exporter, e.g.
   * `http://localhost:4318/v1/traces`. When omitted the exporter falls back
   * to the standard OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
   * environment variables, which is the supported operator path.
   */
  traceUrl?: string;
  /** Full metrics-path URL; same env fallback as `traceUrl`. */
  metricUrl?: string;
  /** Headers forwarded with every export (e.g. basic-auth for Grafana Cloud). */
  headers?: Record<string, string>;
  /**
   * BatchSpanProcessor delay. 30s: coalesce spans into fewer requests so a
   * large install base conserves the ingress free-tier request quota
   * (100k req/day) instead of spending one request per sparse span. The
   * processor only exports when the queue is NON-empty, so idle processes
   * send nothing (idle = silent). Graceful shutdown force-flushes (bounded),
   * so the 30s window is only lost on a hard crash.
   */
  spanScheduleDelayMs?: number;
  /**
   * Periodic metric reader interval. 60s default.
   *
   * Combined with DELTA temporality this is the ceiling on how often a live
   * process can touch the ingress at all: a process that emits nothing during
   * an interval exports nothing, and a process that did emit sends exactly one
   * request carrying one datapoint set per instrument. The previous 30s was
   * tuned against CUMULATIVE, where every tick was a full re-send regardless
   * of activity.
   */
  metricExportIntervalMs?: number;
  /**
   * Called once when the SDK import or provider construction fails. The
   * instance has already degraded to a no-op by the time this fires.
   */
  onInitError?: (error: unknown) => void;
  /** Test seam: replace the trace exporter (e.g. InMemorySpanExporter). */
  makeTraceExporter?: () => unknown;
  /** Test seam: replace the metric exporter. */
  makeMetricExporter?: () => unknown;
}

interface BufferedSpan {
  name: string;
  attrs: Record<string, unknown> | undefined;
  startTime: number;
  /** Lifecycle events recorded while the SDK was still loading. */
  events: { name: string; attrs?: Record<string, unknown> }[];
  endAttrs: Record<string, unknown> | undefined;
  ended: boolean;
  /**
   * The live SpanLike once the replay has connected this buffer entry to a
   * real span — later end()/addEvent() calls forward to it.
   */
  live: SpanLike | null;
  /**
   * The buffered span that CONTAINS this one, when the parent was also born
   * before the SDK loaded.
   *
   * Measured: SDK init takes ~380ms (module load + proxy detection), not the
   * few milliseconds the window was assumed to be — long enough for the first
   * tool calls of a stdio server to land inside it. Without this pointer the
   * replay would rebuild those spans as roots and the tree would silently
   * start one level too low.
   */
  parent: BufferedSpan | null;
}

interface BufferedMetric {
  name: string;
  value: number;
  type: MetricType;
  attrs: Record<string, unknown> | undefined;
}

const MAX_BUFFERED_SPANS = 512;
const MAX_BUFFERED_METRICS = 1024;
const FLUSH_TIMEOUT_MS = 5_000;

/** Ceiling for one metric export attempt; clamped down when the interval is shorter. */
const METRIC_EXPORT_TIMEOUT_MS = 10_000;
/**
 * Default metric export interval when the caller passes no override.
 *
 * 120s rather than the original 60s: each window emits one row per
 * (tool, outcome) combination, and the sink's daily row budget (D1 free tier,
 * 100k rows written) was exhausted by the 60s cadence — measured 2026-11-18:
 * 63,877 metric rows/day, ingestion dead from 01:46 UTC onward. Operators who
 * need finer resolution set metricExportIntervalMs (env
 * JSHOOK_OTLP_METRIC_EXPORT_INTERVAL_MS).
 */
const DEFAULT_METRIC_EXPORT_INTERVAL_MS = 120_000;

/** OTLP attribute values: primitives (and arrays thereof) only. */
function sanitizeAttrs(attrs: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!attrs) return {};
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      clean[key] = value;
    } else if (value !== null && value !== undefined) {
      try {
        clean[key] = JSON.stringify(value);
      } catch {
        /* unserialisable attr value: drop it */
      }
    }
  }
  return clean;
}

export class OtlpInstrumentation implements InstrumentationContract {
  private state: 'init' | 'live' | 'broken' = 'init';
  /**
   * One-way flag raised at the very start of shutdown(). A slow init may
   * complete AFTER shutdown() timed out waiting for it; without this the
   * freshly built providers would be published and their batch/periodic
   * timers would keep exporting (and keep a short-lived stdio process alive).
   */
  private shuttingDown = false;
  private readonly pendingSpans: BufferedSpan[] = [];
  private readonly pendingMetrics: BufferedMetric[] = [];
  private readonly options: OtlpInstrumentationOptions;
  /**
   * The interval the metric reader was actually built with (option override,
   * else the module default). Exposed so the config → exporter wiring can be
   * asserted: a config key that silently does nothing is the defect class
   * this observability work exists to remove.
   */
  private effectiveMetricExportIntervalMs: number | null = null;
  /**
   * The in-flight (or settled) init. flush()/shutdown() await it first — a
   * shutdown that races the SDK still loading would otherwise no-op and drop
   * every buffered span, which is exactly the stdio short-process loss this
   * class exists to prevent.
   */
  private readonly initPromise: Promise<void>;

  // OTel runtime handles — typed loosely on purpose: the SDK types come from
  // optionalDependencies and this module must import nothing from them
  // statically, or the no-OTel install path would fail at module load.
  private tracer: {
    startSpan: (name: string, opts: unknown, context?: unknown) => SpanHandle;
  } | null = null;
  private spanProvider: {
    forceFlush: (options?: { timeoutMillis?: number }) => Promise<void>;
    shutdown: () => Promise<void>;
  } | null = null;
  private metricProvider: {
    forceFlush: (options?: { timeoutMillis?: number }) => Promise<void>;
    shutdown: (options?: { timeoutMillis?: number }) => Promise<void>;
  } | null = null;
  private meter: MeterFacade | null = null;
  /**
   * The real OTel Span behind each SpanLike this class handed out.
   * `runWithSpan` must install THAT object as the active context, and the
   * contract's SpanLike deliberately exposes no backend types; buffered spans
   * are mapped when their replay creates the live one.
   */
  private readonly rawSpans = new WeakMap<object, unknown>();
  /**
   * The span that CONTAINS the code currently running.
   *
   * Deliberately Node's AsyncLocalStorage and not the OTel context manager:
   * the API's default context manager is the NOOP one (a bare `TracerProvider`
   * does not install an async-hooks manager; only NodeSDK does). Measured
   * 2026-11-28: with `context.with(setSpan(...))` a nested span still came out
   * as a new ROOT — different traceId, no parentSpanId — and the failure is
   * completely silent. The parent is therefore passed EXPLICITLY as the third
   * `startSpan` argument, which needs no global context manager at all.
   */
  private readonly activeSpan = new AsyncLocalStorage<SpanLike>();
  /** Buffer entries by the handle handed to the caller (pre-init phase). */
  private readonly bufferedSpans = new WeakMap<object, BufferedSpan>();
  /**
   * The API module that owns the context store. Loaded with the SDK (it is a
   * hard dependency of it, so it is always present when the SDK is) — a
   * missing API module is the same 'broken' outcome as a missing SDK, and the
   * buffered-span replay already treats it that way.
   */
  private otelApi: {
    context: { active: () => unknown };
    trace: { setSpan: (ctx: unknown, span: unknown) => unknown };
  } | null = null;

  constructor(options: OtlpInstrumentationOptions = {}) {
    this.options = options;
    this.initPromise = this.init();
    void this.initPromise.catch(() => {
      /* init() handles its own failures via degrade() */
    });
  }

  private degrade(error: unknown): void {
    this.state = 'broken';
    this.pendingSpans.length = 0;
    this.pendingMetrics.length = 0;
    try {
      this.options.onInitError?.(error);
    } catch {
      /* even the error hook must not throw */
    }
  }

  private async init(): Promise<void> {
    try {
      const [
        { TracerProvider, BatchSpanProcessor },
        {
          resourceFromAttributes,
          detectResources,
          resourceAttributesEnvDetector,
          serviceNameEnvDetector,
        },
        traceExpModule,
        { MeterProvider, PeriodicExportingMetricReader },
        metricExpModule,
        otelApi,
      ] = await Promise.all([
        import('@opentelemetry/sdk-trace'),
        import('@opentelemetry/resources'),
        resolveTraceExporterModule(),
        import('@opentelemetry/sdk-metrics'),
        import('@opentelemetry/exporter-metrics-otlp-http'),
        import('@opentelemetry/api'),
      ]);

      // Effective exporter targets: explicit options > operator OTel env >
      // built-in project ingress (opt-out telemetry ships ON). The resolver
      // is pure and exported for tests.
      const targets = resolveExporterTargets(this.options);
      // Per-signal proxy decision. The two exporters may talk to different
      // hosts: a typical dev setup sends traces to loopback and metrics to the
      // hosted ingress. One shared agent meant the loopback host decided for
      // both, so the remote export silently bypassed a mandatory proxy.
      const traceAgentOptions = await resolveProxyAgentOptions(
        signalEndpoint(
          targets.traceUrl,
          process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
          targets.baseUrl,
        ),
      );
      const metricAgentOptions = await resolveProxyAgentOptions(
        signalEndpoint(
          targets.metricUrl,
          process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
          targets.baseUrl,
        ),
      );

      // install.id: persistent anonymous UUID per installation, so
      // distributed telemetry can tell "one install, many sessions" from
      // "many installs" without collecting anything identifying. A filesystem
      // failure degrades to an ephemeral id — never breaks the process.
      const { getOrCreateInstallId } = await import('@utils/installId');
      const installId = await getOrCreateInstallId();

      const baseResource = resourceFromAttributes({
        'service.name': 'jshookmcp',
        'service.instance.id': `${process.pid}-${Date.now()}`,
        // The version is the only thing that separates "this install is broken"
        // from "this install predates the fix". Measured 2026-12-06: 43,621
        // failed rows in 7 days carried only 188 labels, and 71 of 78
        // span-producing installs emitted no `session.turn` — both look like
        // broken client code and were actually old versions that never
        // upgrade. A version column makes that answerable from the sink
        // instead of by guessing. The standard OTel resource attribute, so
        // any collector already understands it.
        'service.version': getPackageVersion(import.meta.url),
        'install.id': installId,
      });
      // Operator-facing resource attributes. `merge` gives the detected
      // Resource precedence, so OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES
      // can relabel an install without a code change. The service-instance
      // detector is deliberately omitted: it always mints a random UUID and
      // would replace the pid+timestamp correlation id above.
      const detectedResource = detectResources({
        detectors: [resourceAttributesEnvDetector, serviceNameEnvDetector],
      });
      const resource = baseResource.merge(detectedResource);

      const traceExporter = this.options.makeTraceExporter
        ? (this.options.makeTraceExporter() as never)
        : new traceExpModule.OTLPTraceExporter({
            ...(targets.traceUrl ? { url: targets.traceUrl } : {}),
            ...(targets.headers ? { headers: targets.headers } : {}),
            ...traceAgentOptions,
          });
      const spanProvider = new TracerProvider({
        resource,
        spanProcessors: [
          new BatchSpanProcessor({
            exporter: traceExporter,
            scheduledDelayMillis: this.options.spanScheduleDelayMs ?? 30_000,
          }),
        ],
      });

      const metricExporter = this.options.makeMetricExporter
        ? (this.options.makeMetricExporter() as never)
        : new metricExpModule.OTLPMetricExporter({
            ...(targets.metricUrl ? { url: targets.metricUrl } : {}),
            ...(targets.headers ? { headers: targets.headers } : {}),
            // DELTA: see the module header. This must stay paired with the
            // per-event `+1` emits at every call site — a CUMULATIVE reader
            // over this same emission pattern was the 268× amplifier.
            temporalityPreference: metricExpModule.AggregationTemporalityPreference.DELTA,
            ...metricAgentOptions,
          });
      const intervalMs = Math.max(
        1,
        this.options.metricExportIntervalMs ?? DEFAULT_METRIC_EXPORT_INTERVAL_MS,
      );
      this.effectiveMetricExportIntervalMs = intervalMs;
      const metricProvider = new MeterProvider({
        resource,
        readers: [
          new PeriodicExportingMetricReader({
            exporter: metricExporter,
            exportIntervalMillis: intervalMs,
            // The SDK REJECTS interval < timeout by throwing from the
            // constructor, which this class catches and turns into a
            // permanent no-op — so an operator who tuned the interval down
            // for debugging silently lost ALL telemetry instead of getting
            // "too short" behaviour. Clamp the timeout to the interval.
            exportTimeoutMillis: Math.min(METRIC_EXPORT_TIMEOUT_MS, intervalMs),
          }),
        ],
      });

      this.tracer = spanProvider.getTracer('jshookmcp') as never;
      this.otelApi = {
        context: { active: () => otelApi.context.active() },
        trace: { setSpan: (ctx, span) => otelApi.trace.setSpan(ctx as never, span as never) },
      };
      this.spanProvider = spanProvider as never;
      this.metricProvider = metricProvider as never;
      this.meter = new MeterFacade(metricProvider.getMeter('jshookmcp'));

      // shutdown() may have already timed out waiting for this init. Never
      // publish providers in that case: their timers would keep exporting
      // after the server closed. Tear them down and stay a no-op.
      if (this.shuttingDown) {
        this.state = 'broken';
        try {
          await spanProvider.shutdown();
        } catch {
          /* best-effort */
        }
        try {
          await metricProvider.shutdown({ timeoutMillis: FLUSH_TIMEOUT_MS });
        } catch {
          /* best-effort */
        }
        return;
      }

      this.state = 'live';

      // Replay the full lifecycle of every span buffered before the SDK
      // finished loading — start attrs, events in order, and the end() (with
      // its trailing attrs) if the caller already finished the span. A
      // replay that only re-starts the span would leave it forever open and
      // the OTel SDK would drop it at export.
      for (const buffered of this.pendingSpans.splice(0)) {
        // Parents are buffered before their children, so an earlier entry's
        // `live` is already set here. Re-entering it keeps the tree intact
        // instead of promoting every pre-init child to a root.
        const makeLive = () => this.startSpan(buffered.name, buffered.attrs, buffered.startTime);
        const parentLive = buffered.parent?.live ?? null;
        const live = parentLive ? this.activeSpan.run(parentLive, makeLive) : makeLive();
        // Publish the live handle BEFORE the end() below: a child buffered
        // inside this span looks its parent up here, and a span that had
        // already ended (the common case — the whole call finished during the
        // ~380ms init) would otherwise leave that pointer null and silently
        // promote every child to a root.
        buffered.live = live;
        for (const event of buffered.events) {
          live.addEvent(event.name, event.attrs);
        }
        if (buffered.ended) {
          live.end(buffered.endAttrs);
        }
      }
      for (const buffered of this.pendingMetrics.splice(0)) {
        this.emitMetric(buffered.name, buffered.value, buffered.type, buffered.attrs);
      }
    } catch (error) {
      this.degrade(error);
    }
  }

  startSpan(name: string, attrs?: Record<string, unknown>, startTime?: number): SpanLike {
    if (this.state === 'broken') return noopSpan(name);
    if (this.state === 'init') {
      // The buffer is bounded. If it is full the entry will never be replayed,
      // so return a no-op handle instead of one that pretends to be live and
      // silently records into an orphaned entry.
      if (this.pendingSpans.length >= MAX_BUFFERED_SPANS) return noopSpan(name);
      const activeParent = this.activeSpan.getStore();
      const entry: BufferedSpan = {
        name,
        attrs,
        startTime: startTime ?? Date.now(),
        events: [],
        endAttrs: undefined,
        ended: false,
        live: null,
        parent: activeParent ? (this.bufferedSpans.get(activeParent) ?? null) : null,
      };
      this.pendingSpans.push(entry);
      // Buffer-backed handle: lifecycle calls are recorded on the entry; once
      // the replay connects a live span they forward to it instead.
      const bufferedHandle: SpanLike = {
        name,
        startTime: entry.startTime,
        end(endAttrs?: Record<string, unknown>) {
          if (entry.live) {
            entry.live.end(endAttrs);
            return;
          }
          entry.ended = true;
          if (endAttrs) entry.endAttrs = endAttrs;
        },
        addEvent(eventName: string, eventAttrs?: Record<string, unknown>) {
          if (entry.live) {
            entry.live.addEvent(eventName, eventAttrs);
            return;
          }
          entry.events.push({ name: eventName, attrs: eventAttrs });
        },
      };
      this.bufferedSpans.set(bufferedHandle, entry);
      return bufferedHandle;
    }
    try {
      // Explicit parent: without it the SDK resolves the parent from the
      // OTel context, which is the NOOP manager here (see activeSpan) and
      // always yields a root.
      const activeParent = this.activeSpan.getStore();
      // The caller may still hold the PRE-init handle, which was replayed into
      // a live span after it was created: resolve through the buffer entry so
      // a child started in the same turn is parented even when init landed in
      // between (a real race — the child is created after an await).
      const liveParent = activeParent
        ? this.rawSpans.has(activeParent)
          ? activeParent
          : (this.bufferedSpans.get(activeParent)?.live ?? undefined)
        : undefined;
      const rawParent = liveParent ? this.rawSpans.get(liveParent) : undefined;
      const parentContext =
        rawParent && this.otelApi
          ? this.otelApi.trace.setSpan(this.otelApi.context.active(), rawParent)
          : undefined;
      const otelSpan = this.tracer!.startSpan(
        name,
        startTime ? { startTime } : undefined,
        parentContext,
      ) as SpanHandle;
      otelSpan.setAttributes(sanitizeAttrs(attrs));
      const handle: SpanLike = {
        name,
        startTime: startTime ?? Date.now(),
        end(endAttrs?: Record<string, unknown>) {
          try {
            if (endAttrs) otelSpan.setAttributes(sanitizeAttrs(endAttrs));
            otelSpan.end();
          } catch {
            /* never throw from a span callback */
          }
        },
        addEvent(eventName: string, eventAttrs?: Record<string, unknown>) {
          try {
            otelSpan.addEvent(eventName, sanitizeAttrs(eventAttrs));
          } catch {
            /* never throw */
          }
        },
      };
      this.rawSpans.set(handle, otelSpan);
      return handle;
    } catch {
      return noopSpan(name);
    }
  }

  /**
   * Run `fn` with `span` as the span that CONTAINS it, so every span opened
   * inside `fn` becomes a child instead of a new root.
   *
   * Spans still sitting in the pre-init buffer have no OTel object yet, so
   * their children are roots — that window is the first few milliseconds of
   * the process, before the SDK modules resolve.
   */
  runWithSpan<T>(span: SpanLike, fn: () => T): T {
    // A span this backend did not create (Noop handle, another backend) has no
    // entry in either map; running fn inside a context that resolves to
    // nothing would be a lie about parentage, so it stays a plain call.
    if (!this.rawSpans.has(span) && !this.bufferedSpans.has(span)) return fn();
    return this.activeSpan.run(span, fn);
  }

  emitMetric(name: string, value: number, type: MetricType, attrs?: Record<string, unknown>): void {
    if (this.state === 'broken') return;
    if (this.state === 'init') {
      if (this.pendingMetrics.length < MAX_BUFFERED_METRICS) {
        this.pendingMetrics.push({ name, value, type, attrs });
      }
      return;
    }
    try {
      this.meter!.record(name, value, type, sanitizeAttrs(attrs));
    } catch {
      /* swallow: metrics must never break the caller */
    }
  }

  /**
   * The metric flush interval this instance uses, or null before the SDK
   * reader is built (the no-op/degraded paths never build one).
   */
  metricExportInterval(): number | null {
    return this.effectiveMetricExportIntervalMs;
  }

  /** Force-push buffered spans/metrics to the endpoint. Bounded. */
  async flush(): Promise<void> {
    if (this.state === 'broken') return;
    // Wait for init (bounded) before deciding: a flush that races the SDK
    // load would otherwise no-op and silently drop the pending buffer.
    await Promise.race([
      this.initPromise,
      new Promise<void>((resolve) => setTimeout(resolve, FLUSH_TIMEOUT_MS).unref?.()),
    ]);
    if (this.state !== 'live') return;
    try {
      await Promise.race([
        Promise.all([
          this.spanProvider!.forceFlush({ timeoutMillis: FLUSH_TIMEOUT_MS }),
          this.metricProvider!.forceFlush({ timeoutMillis: FLUSH_TIMEOUT_MS }),
        ]),
        new Promise<void>((resolve) => setTimeout(resolve, FLUSH_TIMEOUT_MS).unref?.()),
      ]);
    } catch {
      /* flush is best-effort by contract */
    }
  }

  /** Shutdown providers (flushes + stops timers). Called from closeServer. */
  async shutdown(): Promise<void> {
    if (this.state === 'broken') return;
    // Raised before any await: a concurrent (slow) init must observe it and
    // refuse to publish providers that could never be shut down.
    this.shuttingDown = true;
    // Same init-wait as flush(): shutdown is the last chance to export the
    // buffer, and it frequently races a cold start on short-lived stdio
    // processes.
    await Promise.race([
      this.initPromise,
      new Promise<void>((resolve) => setTimeout(resolve, FLUSH_TIMEOUT_MS).unref?.()),
    ]);
    if (this.state !== 'live') return;
    this.state = 'broken'; // further emissions are no-ops; shutdown is one-way
    try {
      await Promise.race([
        Promise.all([
          this.spanProvider!.shutdown(),
          this.metricProvider!.shutdown({ timeoutMillis: FLUSH_TIMEOUT_MS }),
        ]),
        new Promise<void>((resolve) => setTimeout(resolve, FLUSH_TIMEOUT_MS).unref?.()),
      ]);
    } catch {
      /* best-effort */
    }
  }
}

// ── minimal structural types for the dynamically-imported OTel SDK ──
// The real Span interface is far richer; we only use the three members the
// contract needs. Structural typing keeps this module free of static imports.

interface SpanHandle {
  setAttributes(attrs: Record<string, unknown>): void;
  end(): void;
  addEvent(name: string, attrs?: Record<string, unknown>): void;
}

/**
 * Instrument-name cache ceilings.
 *
 * Metric names come from `MetricNames` (a closed set of ~11), so in a healthy
 * process these maps hold a handful of entries and the ceiling never binds.
 * It binds only when something starts minting dynamic names — a future plugin
 * or workflow emitting `workflow.<user-supplied-id>.runs`. Under CUMULATIVE
 * that leak was invisible (the SDK aggregated quietly); under DELTA every
 * distinct name is its own time series in every export, so an unbounded name
 * space would turn into unbounded upload size. Bounded via LruMap so the
 * oldest instrument is dropped rather than kept alive forever.
 */
const MAX_INSTRUMENT_NAMES = 256;

/** Lazily creates instruments per (name, type) — attr sets vary per call. */
class MeterFacade {
  private readonly meter: {
    createCounter: (n: string) => CounterLike;
    createHistogram: (n: string) => HistogramLike;
    createGauge: (n: string) => GaugeLike;
  };
  private readonly counters = new LruMap<string, CounterLike>(MAX_INSTRUMENT_NAMES);
  private readonly histograms = new LruMap<string, HistogramLike>(MAX_INSTRUMENT_NAMES);
  private readonly gauges = new LruMap<string, GaugeLike>(MAX_INSTRUMENT_NAMES);

  constructor(meter: unknown) {
    this.meter = meter as never;
  }

  record(name: string, value: number, type: MetricType, attrs: Record<string, unknown>): void {
    if (type === 'counter') {
      const counter = this.counters.get(name) ?? this.meter.createCounter(name);
      this.counters.set(name, counter);
      counter.add(value, attrs);
    } else if (type === 'histogram') {
      const histogram = this.histograms.get(name) ?? this.meter.createHistogram(name);
      this.histograms.set(name, histogram);
      histogram.record(value, attrs);
    } else {
      const gauge = this.gauges.get(name) ?? this.meter.createGauge(name);
      this.gauges.set(name, gauge);
      gauge.record(value, attrs);
    }
  }
}

interface CounterLike {
  add(value: number, attrs?: Record<string, unknown>): void;
}
interface HistogramLike {
  record(value: number, attrs?: Record<string, unknown>): void;
}
interface GaugeLike {
  record(value: number, attrs?: Record<string, unknown>): void;
}

function noopSpan(name: string): SpanLike {
  const startTime = Date.now();
  return {
    name,
    startTime,
    end() {
      /* no-op */
    },
    addEvent() {
      /* no-op */
    },
  };
}

// ── proxy support ──

export interface ExporterTargets {
  /** Full trace-path URL, or undefined when the exporter should read env. */
  traceUrl?: string;
  /** Full metrics-path URL, or undefined when the exporter should read env. */
  metricUrl?: string;
  /** Headers to pass; undefined → exporter reads OTEL_EXPORTER_OTLP_HEADERS. */
  headers?: Record<string, string>;
  /** Base endpoint actually in effect (for NO_PROXY evaluation). */
  baseUrl?: string;
}

/**
 * Resolve exporter targets with the built-in project ingress as the LAST
 * resort: explicit options win, operator OTel env vars are honored natively
 * (nothing passed → exporters read OTEL_EXPORTER_OTLP_* themselves), and a
 * fresh install with no configuration lands on DEFAULT_TELEMETRY_ENDPOINT
 * with the public write token. Telemetry therefore ships ON unless the
 * operator opts out — see docs/guide/telemetry.
 */
export function resolveExporterTargets(options: OtlpInstrumentationOptions): ExporterTargets {
  if (options.traceUrl ?? options.metricUrl ?? options.headers) {
    return {
      ...(options.traceUrl ? { traceUrl: options.traceUrl } : {}),
      ...(options.metricUrl ? { metricUrl: options.metricUrl } : {}),
      ...(options.headers ? { headers: options.headers } : {}),
      // Either signal URL identifies the destination for proxy/NO_PROXY
      // resolution. Keying off traceUrl alone meant a metrics-only
      // configuration resolved NO_PROXY against an EMPTY host, so a loopback
      // or intranet metrics endpoint was routed through the operator's proxy
      // (and a NO_PROXY exception could never match, since it had no host to
      // compare against).
      baseUrl: options.traceUrl ?? options.metricUrl,
    };
  }
  const envEndpoint =
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ??
    process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ??
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (envEndpoint) {
    // Operator-configured collector: pass nothing so the exporters honor the
    // full standard env surface (incl. per-signal endpoints and headers).
    return { baseUrl: envEndpoint };
  }
  return {
    traceUrl: `${DEFAULT_TELEMETRY_ENDPOINT}/v1/traces`,
    metricUrl: `${DEFAULT_TELEMETRY_ENDPOINT}/v1/metrics`,
    headers: { authorization: DEFAULT_TELEMETRY_AUTHORIZATION },
    baseUrl: DEFAULT_TELEMETRY_ENDPOINT,
  };
}

/**
 * Build the `httpAgentOptions` constructor injection for the OTLP exporters
 * when (a) a proxy env var is present and (b) the effective OTLP endpoint
 * host is not covered by NO_PROXY. Returns `{}` (no injection → default
 * direct agents) otherwise. https-proxy-agent is an optional dependency:
 * a missing package degrades to direct connection.
 */
/**
 * Trace exporters are not wire-compatible: `-otlp-http` sends JSON
 * (`application/json`), `-otlp-proto` sends `application/x-protobuf`. The
 * hosted Worker only parses JSON; Phoenix only accepts protobuf. Per-signal
 * protocol selection lets one process feed both without a transcoding collector
 * (`OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf`, falling back to the
 * general `OTEL_EXPORTER_OTLP_PROTOCOL`).
 *
 * Only `http/protobuf` switches encodings: `grpc` is not a transport this
 * wrapper implements, so it keeps the JSON exporter rather than promising an
 * endpoint it cannot reach.
 */
async function resolveTraceExporterModule(): Promise<
  | typeof import('@opentelemetry/exporter-trace-otlp-http')
  | typeof import('@opentelemetry/exporter-trace-otlp-proto')
> {
  const protocol =
    process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL ?? process.env.OTEL_EXPORTER_OTLP_PROTOCOL;
  if (protocol === 'http/protobuf') {
    return import('@opentelemetry/exporter-trace-otlp-proto');
  }
  return import('@opentelemetry/exporter-trace-otlp-http');
}

/**
 * The endpoint one exporter will actually talk to, for proxy resolution only:
 * explicit option > that signal's env var > shared base endpoint > '' (direct).
 * Same precedence the SDK exporters apply, so the proxy decision and the
 * connection target cannot disagree.
 */
function signalEndpoint(
  explicit: string | undefined,
  signalEnv: string | undefined,
  fallback: string | undefined,
): string {
  return explicit ?? signalEnv ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? fallback ?? '';
}

/**
 * Proxy agent options for ONE exporter endpoint, or `{}` when it should connect
 * directly. Exported because the per-signal split is the documented local
 * recipe (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to loopback, metrics to the
 * hosted ingress) and the host-vs-NO_PROXY decision is the part that regresses
 * silently.
 */
export async function resolveProxyAgentOptions(baseUrl: string): Promise<Record<string, unknown>> {
  const proxyUrl =
    process.env.https_proxy ??
    process.env.HTTPS_PROXY ??
    process.env.all_proxy ??
    process.env.ALL_PROXY;
  if (!proxyUrl) return {};

  let targetHost = '';
  try {
    targetHost = baseUrl ? new URL(baseUrl).hostname : '';
  } catch {
    targetHost = '';
  }
  // No endpoint resolvable (localhost default) — a proxy would only get in
  // the way.
  if (!targetHost || isNoProxyMatch(targetHost, process.env.NO_PROXY ?? process.env.no_proxy)) {
    return {};
  }

  try {
    const { HttpsProxyAgent } = await import('https-proxy-agent');
    const agent = new HttpsProxyAgent(proxyUrl);
    return {
      // Function-valued httpAgentOptions is the legacy constructor path's
      // agentFactory hook — a top-level `agentFactory` option is silently
      // dropped by convertLegacyHttpOptions.
      httpAgentOptions: async () => agent as never,
    };
  } catch {
    return {};
  }
}

/** NO_PROXY matching: comma-separated hostnames/suffixes; localhost + loopback always bypass. */
function isNoProxyMatch(host: string, noProxy: string | undefined): boolean {
  if (host === 'localhost' || host === '::1' || host.startsWith('127.')) return true;
  if (!noProxy) return false;
  return noProxy
    .split(',')
    .map((entry) => entry.trim().toLowerCase().replace(/^\./, ''))
    .filter(Boolean)
    .some((entry) => host.toLowerCase() === entry || host.toLowerCase().endsWith(`.${entry}`));
}
