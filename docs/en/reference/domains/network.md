# Network

Domain: `network`

Request capture, response extraction, HAR export, safe replay, and performance tracing.

## Profiles

- workflow
- full

## Typical scenarios

- Capture requests
- Extract auth material
- Replay requests safely
- Record performance traces

## Common combinations

- browser + network
- network + workflow

## Full tool list (44)

| Tool | Description |
| --- | --- |
| `network_enable` | Enable network traffic capture on the browser page via the Chrome DevTools Protocol Network domain: records every HTTP request, response, header, timing, and body for later inspection by network_get_requests and network_get_response_body. |
| `network_disable` | Disable network request monitoring |
| `network_get_status` | Get network monitoring status. |
| `network_monitor` | Query and filter captured network traffic: filter HTTP requests by URL pattern, resource type, or status code; paginate through results; and incrementally fetch new requests since the last checkpoint. Requires network_enable first. |
| `network_get_requests` | Get captured network requests. Each request exposes hopCount and redirectChain (previous URLs with their 3xx status and Location headers) when the request followed redirects; pass includePreservedRequests=true to include archived main-frame documents and their redirect chains. |
| `network_get_request` | Get full detail for one captured network request: URL, method, status, mime type, resource type, timing, request/response headers, parsed request cookies (Cookie) and response cookies (Set-Cookie), and optionally the response body. When requestId is omitted, returns the latest captured request (there is no DevTools panel-selection concept). Set requestFilePath/responseFilePath to write the request body and response body to files instead of returning the response body inline. |
| `network_get_response_body` | Get the response body for a captured request. |
| `network_get_stats` | Get network statistics over live and archived main-frame navigation records. Includes method/status/type distributions plus redirects.requestCount, redirects.totalHops, and redirects.maxHops. |
| `performance_get_metrics` | Get page performance metrics. |
| `performance_trace` | Start or stop a Chrome performance trace. |
| `profiler_cpu` | Start or stop CPU profiling. |
| `console_get_exceptions` | Get captured uncaught exceptions from the page |
| `console_inject` | Inject an in-page script, XHR, fetch, or function monitor. |
| `console_inject_fetch_interceptor` | Inject a fetch interceptor. |
| `console_inject_xhr_interceptor` | Inject an XMLHttpRequest interceptor. |
| `console_buffers` | Manage injected interceptor state. |
| `http_request_build` | Build a raw HTTP/1.x request payload. |
| `http_plain_request` | Send a raw HTTP request over plain TCP. |
| `http2_probe` | Probe an HTTP/2 endpoint. |
| `http2_frame_build` | Build a raw HTTP/2 frame. |
| `http2_frame_parse` | Decode a raw HTTP/2 frame (hex string) back into its header fields and type-specific payload (SETTINGS entries, PING opaque data, WINDOW_UPDATE increment, RST_STREAM/GOAWAY error codes, GOAWAY debug data). Inverse of http2_frame_build. Lenient: malformed payloads set decodeError but still return payloadHex. |
| `network_http2_fingerprint` | Compute an Akamai-style HTTP/2 fingerprint from one or more captured HTTP/2 frames (the client connection preface: SETTINGS + stream-0 WINDOW_UPDATE + any PRIORITY frames). Returns the canonical "&lt;settings&gt;\|&lt;window_update&gt;\|&lt;priority&gt;" string, a sha256 hash, and the structured fields (settings entries, window update increment, priorities). Ships NO hardcoded feature library — the structured fields are authoritative; the caller decides what is "bad". Pair with network_tls_fingerprint for full client identity. |
| `grpc_frame_parse` | Split a captured gRPC / gRPC-Web body into its length-prefixed messages. Each message is 1 compressed-flag byte + 4-byte big-endian length + payload. Detects gRPC-Web trailer frames (flag bit 7) and the compression flag (bit 0). Lenient: a truncated trailing message is still emitted with a warning. Each message exposes payloadHex and payloadBase64 — feed payloadBase64 directly to protobuf_decode_raw to complete the gRPC decode chain (capture body -&gt; grpc_frame_parse -&gt; protobuf_decode_raw). |
| `grpc_frame_build` | Encode one or more messages into a gRPC / gRPC-Web length-prefixed body. Inverse of grpc_frame_parse — for constructing test or replay bodies. Each message takes payloadHex plus optional compressed / isTrailer flags. |
| `network_rtt_measure` | Measure round-trip time to a target URL. |
| `network_latency_stats` | Measure repeated latency and compute percentile stats. For probeType=http the probe honors HTTPS_PROXY/HTTP_PROXY/ALL_PROXY plus NO_PROXY, matching curl/browser egress; tcp/tls probes stay direct by design. |
| `network_traceroute` | Run an ICMP traceroute. |
| `network_icmp_probe` | Run an ICMP echo probe. |
| `dns_resolve` | Resolve a hostname to DNS records using the system resolver or an optional DNS server. |
| `dns_reverse` | Reverse DNS lookup — find hostnames for an IP address. |
| `dns_probe` | Run a DNS query and return structured status instead of throwing. |
| `dns_cname_chain` | Trace the full CNAME chain for a hostname. |
| `dns_bulk_resolve` | Resolve many hostnames concurrently with per-host status. |
| `network_extract_auth` | Extract authentication data from captured network requests. |
| `network_export_har` | Export captured network traffic as HAR. |
| `network_replay_request` | Replay a captured network request with optional changes. |
| `network_intercept` | Intercept, block, or mock network requests and responses: add URL-pattern rules (glob or regex) that abort, fulfill with a custom status/body, or continue at the request or response stage. Rules can be scoped to a CDP resourceType; a fulfill body comes from a local file re-read on every hit (body, max 5 MiB), a server-side proxy of an http(s) URL (upstream, status/headers/body copied; page Authorization/Cookie are never forwarded), an inline responseBody, or an explicit responseCode/responseHeaders. A fulfill rule with no body source passes the request through to the network. allowOrigin sets Access-Control-Allow-Origin on fulfilled responses. Adding a rule with the same urlPattern+resourceType+stage updates it in place (same id/hit count). List and disable rules with the same tool; disable accepts ruleId, all:true, or a urlPattern/resourceType filter. |
| `network_tls_fingerprint` | Compute TLS/HTTP fingerprints for bot detection. compute_tls/compute_http build fingerprints from user-supplied lists; parse_client_hello parses a raw ClientHello record (hex) and emits JA3 + JA4 from the real wire bytes; analyze_request links a captured requestId. |
| `network_bot_detect_analyze` | Analyze captured requests for bot-detection signals. Optionally supply a JA3/JA4 TLS fingerprint (from network_tls_fingerprint parse_client_hello) plus user-defined knownBad hash lists; matching hashes raise the bot score. Ships NO hardcoded feature library — the caller decides which hashes are bot-like. |
| `network_get_cookie_decisions` | Inspect per-cookie send/block decisions for captured requests via CDP Network.requestWillBeSentExtraInfo / responseReceivedExtraInfo. This is the only protocol surface that answers "why did/didn't this request carry that cookie": per-request associatedCookies with blockedReasons (SameSite*, ThirdPartyPhaseout, SecureOnly, DomainMismatch, ... 17-value enum), exemptionReason, CHIPS partition keys, and refused Set-Cookie lines with their SetCookieBlockedReason reasons (19-value enum). Pure protocol data — the blocking judgement is Chrome's, this tool only surfaces it. Capture must be active: pass capture=true (or call with requestId after enabling) — the ExtraInfo events ride Network.enable, so cookies sent BEFORE opting in have no decision record. |
| `network_get_raw_headers` | Read wire-level raw request/response headers for a captured request via the CDP Network ExtraInfo events. Unlike network_get_requests (normalized header maps), this returns the headers as the network stack saw them: original capitalization and order preserved, duplicate response headers joined with \\n. Request and response sides are reported separately (requestRawHeaders / responseRawHeaders, plus the raw h1 message heads requestHeadersText / responseHeadersText, which CDP only provides for HTTP/1.x — not HTTP/2 or QUIC), together with the redirect hops (requestHops / responseHops). Also exposes statusCode as seen by the network stack, which is authoritative when CORS failures or cache hits make the regular response status misleading. |
| `network_get_timing_details` | Read the CDP ResourceTiming breakdown (network.requestTime, dnsStart/End, connectStart/End, sslStart/End, sendStart/End, receiveHeadersEnd and friends) for captured responses. Data is already collected by network monitoring — this is the read-only outlet for the response.timing field that network_get_requests does not surface. Useful for phases decomposition: dns vs connect vs tls vs ttfb per request. |
| `network_replay_xhr` | Replay a captured XHR/fetch INSIDE the browser via CDP Network.replayXHR. Unlike network_replay_request (Node-side replay with a fresh context), this replays with the page's own cookies, origin, and cache state — the right primitive when you need "same context, one more shot" (e.g. re-firing a signed API call after a hook changed one value). The replay appears as a new requestId in subsequent network_get_requests output. |
| `network_get_cert_status` | Read TLS security details captured for a response: protocol (TLS 1.2/1.3/QUIC), cipher, keyExchange(+group), subject/SAN list, issuer, validity window, certificate transparency compliance, and the encryptedClientHello (ECH) usage flag. Data comes from CDP responseReceived.securityDetails already collected by network monitoring — read-only, no new connection is made. |
