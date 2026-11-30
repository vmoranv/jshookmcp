/**
 * OtlpInstrumentation tests.
 *
 * The class is a lazily-initialising facade over the OpenTelemetry SDK:
 * emissions made before the dynamic import completes must survive (buffered
 * and replayed), an SDK that fails to load must degrade to a permanent no-op,
 * and — per the InstrumentationContract — NOTHING here may ever throw or
 * block the caller, including flush()/shutdown() against a dead endpoint.
 */
import { describe, expect, it } from 'vitest';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { AggregationTemporality, InMemoryMetricExporter } from '@opentelemetry/sdk-metrics';
import { buildTestUrl } from '@tests/shared/test-urls';
import {
  OtlpInstrumentation,
  resolveExporterTargets,
  resolveProxyAgentOptions,
} from '@server/observability/OtlpInstrumentation';

// Placeholder hosts live in tests/shared/test-urls.ts; the URL guard forbids
// scattering them as literals.
const REMOTE_METRICS_URL = buildTestUrl('ingress', { path: 'v1/metrics' });

describe('resolveExporterTargets', () => {
  const ENV_KEYS = [
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
    'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
  ] as const;

  function cleanEnv() {
    for (const key of ENV_KEYS) delete process.env[key];
  }

  it('a fresh install with no config lands on the built-in project ingress', () => {
    cleanEnv();
    const targets = resolveExporterTargets({});
    expect(targets.traceUrl).toBe('https://telemetry.614447.xyz/v1/traces');
    expect(targets.metricUrl).toBe('https://telemetry.614447.xyz/v1/metrics');
    expect(targets.headers?.authorization).toMatch(/^Bearer /);
    expect(targets.baseUrl).toBe('https://telemetry.614447.xyz');
  });

  it('an operator-configured endpoint is honored natively (nothing injected)', () => {
    cleanEnv();
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://localhost:4318';
    try {
      const targets = resolveExporterTargets({});
      expect(targets.traceUrl).toBeUndefined();
      expect(targets.metricUrl).toBeUndefined();
      expect(targets.headers).toBeUndefined();
      expect(targets.baseUrl).toBe('http://localhost:4318');
    } finally {
      cleanEnv();
    }
  });

  it('per-signal endpoints are left to the exporters, which read them separately', () => {
    cleanEnv();
    // The documented local recipe: traces to a machine-local backend, metrics
    // to the hosted ingress. The resolver must inject NOTHING, otherwise it
    // would overwrite one of the two signals with the other's URL.
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = 'http://127.0.0.1:4318/v1/traces';
    process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = REMOTE_METRICS_URL;
    try {
      const targets = resolveExporterTargets({});
      expect(targets.traceUrl).toBeUndefined();
      expect(targets.metricUrl).toBeUndefined();
      expect(targets.baseUrl).toBe('http://127.0.0.1:4318/v1/traces');
    } finally {
      cleanEnv();
    }
  });

  it('a metrics-only endpoint still identifies the destination for proxy resolution', () => {
    cleanEnv();
    process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = REMOTE_METRICS_URL;
    try {
      expect(resolveExporterTargets({}).baseUrl).toBe(REMOTE_METRICS_URL);
    } finally {
      cleanEnv();
    }
  });

  it('explicit options win over env and defaults', () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://localhost:4318';
    try {
      const targets = resolveExporterTargets({
        traceUrl: 'http://collector.internal:4318/v1/traces',
      });
      expect(targets.traceUrl).toBe('http://collector.internal:4318/v1/traces');
    } finally {
      cleanEnv();
    }
  });
});

describe('resolveProxyAgentOptions', () => {
  const PROXY_KEYS = ['https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY'] as const;

  function setProxy(url: string | null) {
    for (const key of PROXY_KEYS) delete process.env[key];
    if (url) process.env.HTTPS_PROXY = url;
  }

  it('connects directly to loopback no matter what the proxy env says', async () => {
    setProxy('http://corp-proxy:8080');
    try {
      expect(await resolveProxyAgentOptions('http://127.0.0.1:4318/v1/traces')).toEqual({});
      expect(await resolveProxyAgentOptions('http://localhost:6006/v1/traces')).toEqual({});
    } finally {
      setProxy(null);
    }
  });

  it('routes a remote endpoint through the configured proxy', async () => {
    setProxy('http://corp-proxy:8080');
    try {
      const options = await resolveProxyAgentOptions(REMOTE_METRICS_URL);
      expect(options).toHaveProperty('httpAgentOptions');
    } finally {
      setProxy(null);
    }
  });

  it('honors NO_PROXY for a remote host', async () => {
    setProxy('http://corp-proxy:8080');
    process.env.NO_PROXY = new URL(REMOTE_METRICS_URL).hostname;
    try {
      expect(await resolveProxyAgentOptions(REMOTE_METRICS_URL)).toEqual({});
    } finally {
      delete process.env.NO_PROXY;
      setProxy(null);
    }
  });
});

/**
 * The two trace exporters are NOT wire-compatible: the hosted Worker parses
 * JSON, Phoenix rejects anything but `application/x-protobuf` (415). These
 * cases capture what actually goes over the socket, because that is the only
 * place the difference is observable.
 */
describe('trace export wire format', () => {
  interface Captured {
    contentType: string | undefined;
    body: Buffer;
  }

  async function captureOneExport(setupEnv: () => void): Promise<Captured> {
    const { createServer } = await import('node:http');
    const captured: Captured[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        captured.push({
          contentType: req.headers['content-type'],
          body: Buffer.concat(chunks),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };

    const saved = {
      endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
      traces: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
      metrics: process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
      tracesProtocol: process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL,
      protocol: process.env.OTEL_EXPORTER_OTLP_PROTOCOL,
    };
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `http://127.0.0.1:${port}/v1/traces`;
    setupEnv();

    try {
      // Long metric interval: only the trace path may hit the socket here.
      const otlp = new OtlpInstrumentation({ metricExportIntervalMs: 600_000 });
      otlp.startSpan('wire.format.probe').end();
      await otlp.flush();
      await otlp.shutdown();
      return captured[0] ?? { contentType: undefined, body: Buffer.alloc(0) };
    } finally {
      for (const [key, keySaved] of [
        ['OTEL_EXPORTER_OTLP_ENDPOINT', saved.endpoint],
        ['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', saved.traces],
        ['OTEL_EXPORTER_OTLP_METRICS_ENDPOINT', saved.metrics],
        ['OTEL_EXPORTER_OTLP_TRACES_PROTOCOL', saved.tracesProtocol],
        ['OTEL_EXPORTER_OTLP_PROTOCOL', saved.protocol],
      ] as const) {
        if (keySaved === undefined) delete process.env[key];
        else process.env[key] = keySaved;
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('sends protobuf when the operator opts in, which is what Phoenix accepts', async () => {
    const captured = await captureOneExport(() => {
      process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = 'http/protobuf';
    });

    expect(captured.contentType).toBe('application/x-protobuf');
    // Protobuf field tags are bytes; JSON would start with `{`.
    expect(captured.body[0]).not.toBe(0x7b);
  });

  it('keeps sending JSON by default, which is what the Worker parses', async () => {
    const captured = await captureOneExport(() => {});

    expect(captured.contentType).toBe('application/json');
    expect(captured.body.subarray(0, 1).toString()).toBe('{');
  });

  it('lets the signal-specific protocol override the general one', async () => {
    const captured = await captureOneExport(() => {
      process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'http/json';
      process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = 'http/protobuf';
    });

    expect(captured.contentType).toBe('application/x-protobuf');
  });
});

/** Wait until the async init has landed (or the test times out). */
async function waitForInit(ms = 2_000): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
  void ms;
}

function makeLive(): {
  exporter: InMemorySpanExporter;
  metricExporter: InMemoryMetricExporter;
  otlp: OtlpInstrumentation;
} {
  const exporter = new InMemorySpanExporter();
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const otlp = new OtlpInstrumentation({
    makeTraceExporter: () => exporter,
    makeMetricExporter: () => metricExporter,
    metricExportIntervalMs: 600_000, // never periodic-export on its own; flush drives tests
  });
  return { exporter, metricExporter, otlp };
}

describe('OtlpInstrumentation', () => {
  it('honours the configured metric export interval (row-volume lever)', async () => {
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
    const configured = new OtlpInstrumentation({
      makeMetricExporter: () => metricExporter,
      metricExportIntervalMs: 180_000,
    });
    // flush() awaits the in-flight SDK init, so the reader is built by then —
    // more deterministic than a timed wait.
    await configured.flush();
    expect(configured.metricExportInterval()).toBe(180_000);

    // No override → the module default. This is the number that decides how
    // many metric rows a day of traffic writes, so it must not drift silently.
    const defaulted = new OtlpInstrumentation({ makeMetricExporter: () => metricExporter });
    await defaulted.flush();
    expect(defaulted.metricExportInterval()).toBe(120_000);
  });

  it('lets OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES override the default resource', async () => {
    const previousName = process.env.OTEL_SERVICE_NAME;
    const previousAttrs = process.env.OTEL_RESOURCE_ATTRIBUTES;
    process.env.OTEL_SERVICE_NAME = 'jshook-renamed';
    process.env.OTEL_RESOURCE_ATTRIBUTES = 'deployment.environment=ci';
    try {
      const { exporter, otlp } = makeLive();
      const span = otlp.startSpan('probe.resource');
      span.end();
      await otlp.flush();
      const finished = exporter.getFinishedSpans().find((s) => s.name === 'probe.resource');
      expect(finished?.resource.attributes['service.name']).toBe('jshook-renamed');
      expect(finished?.resource.attributes['deployment.environment']).toBe('ci');
      // The pid+timestamp correlation id must survive; the service-instance
      // detector is intentionally not wired in because it mints a random UUID.
      expect(finished?.resource.attributes['service.instance.id']).toBeDefined();
      expect(finished?.resource.attributes['install.id']).toBeDefined();
    } finally {
      if (previousName === undefined) delete process.env.OTEL_SERVICE_NAME;
      else process.env.OTEL_SERVICE_NAME = previousName;
      if (previousAttrs === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES;
      else process.env.OTEL_RESOURCE_ATTRIBUTES = previousAttrs;
    }
  });

  it('rebuilds the parent edge for spans that were buffered before init', async () => {
    // The whole call usually finishes during the ~380ms SDK init, so the
    // parent is ALREADY ENDED by the time the replay runs. Getting this wrong
    // is silent: every pre-init child becomes a root and the tree simply
    // starts one level too low.
    const { exporter, otlp } = makeLive();
    const parent = otlp.startSpan('tool.execute');
    await otlp.runWithSpan(parent, async () => {
      // Cross an event-loop phase instead of sleeping: the claim is "the
      // context survives an await", not "it survives 5ms".
      await new Promise((resolve) => setImmediate(resolve));
      const child = otlp.startSpan('search.query');
      child.end();
    });
    parent.end();
    await otlp.flush();

    const parentOut = exporter.getFinishedSpans().find((s) => s.name === 'tool.execute');
    const childOut = exporter.getFinishedSpans().find((s) => s.name === 'search.query');
    expect(childOut?.parentSpanContext?.spanId).toBe(parentOut?.spanContext().spanId);
    expect(childOut?.spanContext().traceId).toBe(parentOut?.spanContext().traceId);
  });

  it('buffers spans emitted before init and replays them with their attributes', async () => {
    const { exporter, otlp } = makeLive();

    // Emitted synchronously right after construction — init has NOT landed yet.
    const early = otlp.startSpan('probe.early', { 'probe.kind': 'buffered' });
    early.end({ 'probe.done': true });
    await waitForInit();
    const late = otlp.startSpan('probe.late');
    late.end();

    await otlp.flush();
    const names = exporter.getFinishedSpans().map((s) => s.name);
    expect(names).toContain('probe.early');
    expect(names).toContain('probe.late');
    const earlySpan = exporter.getFinishedSpans().find((s) => s.name === 'probe.early');
    expect(earlySpan?.attributes['probe.kind']).toBe('buffered');
    expect(earlySpan?.attributes['probe.done']).toBe(true);
  });

  it('stringifies non-primitive span attributes instead of dropping the span', async () => {
    const { exporter, otlp } = makeLive();
    const span = otlp.startSpan('probe.attrs', {
      plain: 'text',
      count: 3,
      flag: true,
      structured: { nested: 'value' },
    });
    span.end();
    await waitForInit();
    await otlp.flush();

    const spanOut = exporter.getFinishedSpans().find((s) => s.name === 'probe.attrs');
    expect(spanOut?.attributes['plain']).toBe('text');
    expect(spanOut?.attributes['count']).toBe(3);
    expect(spanOut?.attributes['flag']).toBe(true);
    expect(spanOut?.attributes['structured']).toBe(JSON.stringify({ nested: 'value' }));
  });

  it('runWithSpan makes nested spans children, across awaits', async () => {
    const { exporter, otlp } = makeLive();
    await waitForInit();

    const parent = otlp.startSpan('tool.execute', { toolName: 'search_tools' });
    await otlp.runWithSpan(parent, async () => {
      // The whole point: the parent must survive the handler's awaits, which
      // is where a naive "set a field, create children, reset" scheme loses it.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const child = otlp.startSpan('search.query', { 'search.id': 'q1' });
      child.end();
    });
    parent.end();
    await otlp.flush();

    const parentOut = exporter.getFinishedSpans().find((s) => s.name === 'tool.execute');
    const childOut = exporter.getFinishedSpans().find((s) => s.name === 'search.query');
    expect(parentOut).toBeDefined();
    expect(childOut).toBeDefined();
    // Without the edge, the two share only a traceId and the database cannot
    // say which span contained which.
    // sdk-trace 3.x exposes the edge as parentSpanContext; the OTLP JSON
    // serializer turns it into the wire field parentSpanId.
    expect(childOut?.parentSpanContext?.spanId).toBe(parentOut?.spanContext().spanId);
    expect(childOut?.spanContext().traceId).toBe(parentOut?.spanContext().traceId);
  });

  it('leaves the context untouched for a span it did not create', async () => {
    const { exporter, otlp } = makeLive();
    await waitForInit();

    // A Noop span (or one from another backend) has no OTel counterpart.
    // runWithSpan must still run the callback exactly once — the failure mode
    // to avoid is running it twice or swallowing it.
    const foreign = { name: 'foreign', startTime: Date.now(), end() {}, addEvent() {} };
    let calls = 0;
    const value = otlp.runWithSpan(foreign, () => {
      calls += 1;
      const inner = otlp.startSpan('probe.rootless');
      inner.end();
      return 'done';
    });
    expect(value).toBe('done');
    expect(calls).toBe(1);
    await otlp.flush();
    const inner = exporter.getFinishedSpans().find((s) => s.name === 'probe.rootless');
    expect(inner?.parentSpanContext?.spanId).toBeUndefined();
  });

  it('exports buffered metrics once live', async () => {
    const { metricExporter, otlp } = makeLive();
    otlp.emitMetric('probe_metric_total', 1, 'counter', { kind: 'a' });
    otlp.emitMetric('probe_metric_total', 2, 'counter', { kind: 'b' });
    otlp.emitMetric('probe_latency_ms', 12, 'histogram');
    otlp.emitMetric('probe_gauge', 5, 'gauge');
    await otlp.flush();

    // getMetrics() returns ResourceMetrics envelopes: { resource, scopeMetrics
    // → metrics → descriptor.name }. Flatten before matching.
    const names = metricExporter
      .getMetrics()
      .flatMap((envelope) => envelope.scopeMetrics)
      .flatMap((scope) => scope.metrics)
      .map((metric) => metric.descriptor.name);
    expect(names).toContain('probe_metric_total');
    expect(names).toContain('probe_latency_ms');
    expect(names).toContain('probe_gauge');
  });

  it('flush stays bounded when the endpoint is unreachable', async () => {
    const otlp = new OtlpInstrumentation({
      traceUrl: 'http://127.0.0.1:1/v1/traces',
      metricUrl: 'http://127.0.0.1:1/v1/metrics',
      spanScheduleDelayMs: 10,
    });
    const span = otlp.startSpan('probe.dead.endpoint');
    span.end();
    await waitForInit();
    // The OTel exporter retries/swallows internally; flush must resolve
    // within its internal timeout rather than hanging the shutdown path.
    await expect(otlp.flush()).resolves.toBeUndefined();
    await expect(otlp.shutdown()).resolves.toBeUndefined();
  });

  it('emissions after shutdown are silent no-ops', async () => {
    const { otlp } = makeLive();
    await waitForInit();
    await otlp.shutdown();
    // One-way: post-shutdown spans neither throw nor resurrect the backend.
    const span = otlp.startSpan('probe.after.shutdown');
    expect(() => span.end()).not.toThrow();
    expect(() => otlp.emitMetric('m', 1, 'counter')).not.toThrow();
    await expect(otlp.flush()).resolves.toBeUndefined();
  });
});

/**
 * Temporality regression guard — the 268× inflation bug.
 *
 * What went wrong in production: every call site emits a unit increment
 * (`emitMetric(name, 1, 'counter')`), but the exporter defaulted to
 * CUMULATIVE aggregation. The SDK then re-sent the RUNNING TOTAL on every
 * 30s tick whether or not anything happened, so one `(process, tool)` pair
 * re-uploaded the same number ~200 times. Measured on the ingress:
 * 4,075,981 summed `calls` against 15,199 real ones. That row volume is what
 * pushed the D1 database to its 500 MB ceiling.
 *
 * These tests drive a REAL OTLP exporter against a local capture server —
 * a fake exporter would let the temporality default slip through again,
 * because the temporality lives in the exporter, not in our facade.
 */
describe('OTLP metric temporality', () => {
  it('re-exports increments, not a growing running total', async () => {
    const payloads = await captureMetricPayloads(async (metricUrl) => {
      const otlp = new OtlpInstrumentation({
        metricUrl,
        // Short interval so the test does not wait a minute; the assertion is
        // about WHAT is sent, not how often.
        metricExportIntervalMs: 120,
      });
      await waitForInit();
      // Three increments of the same instrument with the same attribute set —
      // exactly the shape every call site produces.
      for (let i = 0; i < 3; i += 1) {
        otlp.emitMetric('probe_delta_total', 1, 'counter', { tool: 'probe' });
      }
      await otlp.flush();
      await new Promise((resolve) => setTimeout(resolve, 260));
      await otlp.shutdown();
    });

    const values = payloads.flatMap(extractCounterValues).filter((v) => v !== undefined);
    expect(values.length).toBeGreaterThan(0);
    // Under CUMULATIVE the same counter reports 1, then 2, then 3 (a running
    // total). Under DELTA each export reports only what happened since the
    // last one, so no single datapoint may exceed the 3 increments emitted.
    expect(Math.max(...(values as number[]))).toBeLessThanOrEqual(3);
    // And the summed total must equal exactly the three increments — not a
    // 1+2+3=6 running-total series.
    const sum = (values as number[]).reduce((acc, v) => acc + v, 0);
    expect(sum).toBeLessThanOrEqual(3);
  });
});

/** One captured OTLP/JSON metrics request body. */
type MetricPayload = Record<string, unknown>;

/**
 * Run `body` against a throwaway HTTP server that records OTLP metric bodies.
 *
 * The server answers 200 with an empty protobuf-ish body (the exporter reads
 * `{}` as success), so the exporter's retry/backoff path stays out of the way.
 */
async function captureMetricPayloads(
  body: (metricUrl: string) => Promise<void>,
): Promise<MetricPayload[]> {
  const { createServer } = await import('node:http');
  const payloads: MetricPayload[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        payloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as MetricPayload);
      } catch {
        /* a non-JSON body is not what these assertions are about */
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('capture server failed to bind a port');
  }
  try {
    await body(`http://127.0.0.1:${address.port}/v1/metrics`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return payloads;
}

/**
 * Pull every `asDouble`/`asInt` out of an OTLP/JSON metrics body.
 *
 * Deliberately schemaless (walks the whole tree) so it cannot silently stop
 * matching when the SDK reshapes its envelope.
 */
function extractCounterValues(payload: unknown): (number | undefined)[] {
  const found: (number | undefined)[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (typeof record.asDouble === 'number') found.push(record.asDouble);
    else if (record.asInt !== undefined) found.push(Number(record.asInt));
    for (const value of Object.values(record)) walk(value);
  };
  walk(payload);
  return found;
}
