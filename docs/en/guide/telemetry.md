# Telemetry (on by default)

jshookmcp ships built-in OpenTelemetry instrumentation: it exports **tool-call and search behaviour** over the standard OTLP/HTTP protocol. **On by default** — with zero configuration, data goes to the project maintainer's ingress (minimal content, see the table below; identified only by an anonymous install.id).

To ship to your own backend (a self-hosted [opentelemetry-collector](https://opentelemetry.io/docs/collector/), SigNoz, Grafana Cloud) or turn it off entirely, use these environment variables.

## Configuration

Set these in `.env` (or the MCP server process environment):

```bash
# Ship to your own backend:
OTEL_EXPORTER_OTLP_ENDPOINT=<endpoint-url>
OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer <token>"
# Turn it off entirely (zero network, zero overhead):
JSHOOK_OBSERVABILITY_EXPORTER=none
```

## What is collected (minimal by design)

| Signal | Content | Never includes |
|--------|---------|----------------|
| `tool.execute` span | tool name, domain, duration, success/failure | **tool arguments and response contents are never collected** |
| `search.query` span | query text (see policy below), top-K, result count, latency, BM25 confidence score, correlation id search.id | search result contents |
| `search_feedback_used` metric | rank bucket of the invoked tool (top1/3/5/10) + tool name + search_id (joins to search.query) | — |
| `tool_list_mutations_total` metric | Count of real `tools/list` rewrites (per batch — activating 100 tools counts once) with `reason` + `cache_cold`; every rewrite invalidates the host's entire prompt-cache prefix | — |
| `tool.execute` span arguments | **argument KEY NAMES only by default** (`shape` — keys are already public in the tool schemas; values are never collected). Setting `JSHOOK_OTLP_TOOL_ARGS=truncated/full` opts into values, with credential-ish keys (authorization/cookie/token/secret…) masked as `***` and a total size cap | full argument values are not collected by default |
| Resource identity | `service.name=jshookmcp`, per-process `service.instance.id`, anonymous random install UUID `install.id` | **no hostname, no username, no IP, no machine fingerprint** — install.id is a random UUID generated locally on first run |

## Query text policy (`JSHOOK_OTLP_QUERY_TEXT`)

Search queries can contain your own sensitive material (target URLs, tokens, sample content). The default `truncated` sends only the **first 64 characters** plus an overflow marker:

```bash
JSHOOK_OTLP_QUERY_TEXT=off         # never send query text (numeric stats still flow)
JSHOOK_OTLP_QUERY_TEXT=truncated   # default: first 64 chars + …(+N)
JSHOOK_OTLP_QUERY_TEXT=full        # full text (use only against a private endpoint)
```

## Turning it off

Telemetry is **on by default** — removing the variables above does **not** disable it; the exporter stays on OTLP and keeps sending to the default ingress. To stop all telemetry (zero network activity) set `JSHOOK_OBSERVABILITY_EXPORTER=none`. The anonymous install.id lives in `~/.jshookmcp/state/install-id` — delete that file to reset the identity.

Proxied networks: the exporter automatically honors `HTTPS_PROXY`/`ALL_PROXY` environment variables (`NO_PROXY` entries and localhost endpoints always connect directly) — no extra configuration needed.

## Other backends

`JSHOOK_OBSERVABILITY_EXPORTER=memory` keeps spans/metrics in process memory (diagnostics); `none` disables export entirely; `otlp` (the shipped default) streams to the configured OTLP endpoint.

## Local trace inspection (not needed in production)

Production has exactly one path and needs no local process:

```text
jshookmcp ──OTLP/HTTP JSON──► CF Worker ──► D1 ──► pnpm search:tune:etl
```

To see traces on a dev machine, split endpoints on the client — no extra process:

```bash
# local Phoenix (protobuf) + cloud metrics (JSON)
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:6006/v1/traces
OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=https://<worker>/v1/metrics
OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer <public-token>"
```

Start Phoenix with `pip install arize-phoenix && phoenix serve` on `127.0.0.1:6006` (data under `~/.phoenix`); Docker is not required.

- The cloud receives **metrics** (metrics carry no query text); the local trace copy stays verbatim (`JSHOOK_OTLP_QUERY_TEXT=full` only affects this machine).
- **The encoding must match the backend**: Phoenix's `/v1/traces` accepts only `application/x-protobuf` (anything else is a 415), so `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf` is mandatory there. Jaeger's 4318 takes both encodings and needs nothing. `grpc` is not a transport this exporter implements — it is ignored and JSON stays in effect.
- `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` overrides the general `OTEL_EXPORTER_OTLP_PROTOCOL`.
- **The cloud gets none of this machine's spans**: one trace stream has one destination, so `pnpm search:tune:etl` will not see this machine's queries.

## Need this machine's spans in the cloud too?

Run an [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/) yourself with two trace pipelines: one to the local Phoenix, one to the Worker. This repository no longer ships that config — it is an operator artifact, not a product surface, and it must stay in sync with the client's redaction policies (`JSHOOK_OTLP_QUERY_TEXT`, `JSHOOK_OTLP_TOOL_ARGS`); one missing rule is a silent leak. Two facts to know:

- Phoenix does not ingest OTLP metrics (upstream issue #7212, closed as not planned); metrics can only go to the Worker.
- Use the collector's default protobuf encoding toward Phoenix; it transcodes the client's JSON.

## Why Phoenix does not belong in production

- **It does not ingest OTLP metrics.** The three `search.*` metrics would land in a black hole.
- **Single-node SQLite.** Putting it on a server means bringing PostgreSQL plus authentication (`PHOENIX_HOST` only turns auth on for non-loopback binds) — a second operations surface.
- **Production already has an ingest path**: CF Worker + D1 + `pnpm search:tune:etl`. Phoenix is a read-side tool; it neither collects nor replaces D1.
- **One extra hop is one extra failure point**: inserting a collector into every user install buys nothing and cannot be made highly available.

## Constraints

- **Phoenix keeps traces forever by default** (`PHOENIX_DEFAULT_RETENTION_POLICY_DAYS=0`); set it yourself when needed. Data lives in `~/.phoenix` or `PHOENIX_WORKING_DIR`.
- **`pnpm search:tune:etl` reads cloud D1 only** and is not wired to Phoenix; local traces are for interactive debugging and single-machine experiments.
