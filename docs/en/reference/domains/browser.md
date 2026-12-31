# Browser

Domain: `browser`

Primary browser control and DOM interaction domain; the usual entry point for most workflows.

## Profiles

- workflow
- full

## Typical scenarios

- Navigate pages
- Interact with the DOM and capture screenshots
- Work with tabs and storage

## Common combinations

- browser + network
- browser + instrumentation
- browser + workflow

## Full tool list (90)

| Tool | Description |
| --- | --- |
| `get_detailed_data` | Retrieve large data by detailId. Supports slicing to prevent context window explosion. |
| `get_offloaded_data` | Retrieve the original bytes of a field that was offloaded to disk (see the `_offload.path` in a placeholder). Returns base64 by default for binary blobs (e.g. decoded data: URIs); use encoding="utf8" for text. |
| `browser_attach` | Attach to an already-running browser over the Chrome DevTools Protocol (CDP) — via remote debugging URL, WebSocket endpoint, or auto-detected local Chrome debug port. Use instead of browser_launch when the target browser was started outside this server (e.g. a user profile with logged-in sessions or an anti-fingerprint build). |
| `browser_list_tabs` | List open browser tabs with URLs and titles. |
| `browser_list_cdp_targets` | List CDP targets with optional type/URL/title filters. |
| `browser_select_tab` | Switch active tab by index, URL pattern, or title pattern — pick one of the open browser tabs, and switch between tabs as you orchestrate a flow across multiple tabs. |
| `browser_attach_cdp_target` | Attach to a CDP target by targetId (a page, an out-of-process iframe, or a worker) to drive that target's context — e.g. attach to the target of a specific iframe on the page before running expressions inside the frame context. |
| `browser_detach_cdp_target` | Detach the current CDP target session. |
| `browser_evaluate_cdp_target` | Evaluate JS in the attached CDP target. |
| `browser_list_workers` | Enumerate Service Worker / Shared Worker / dedicated Web Worker targets via Target.getTargets. Use browser_worker_scripts(targetId=...) afterwards to dump a worker's loaded scripts — essential for inspecting PWA / SW-backed auth code. |
| `browser_worker_scripts` | Attach a CDP session to a worker target and dump its parsed scripts (equivalent to get_all_scripts, but scoped to a worker). Debugger.scriptParsed is replayed on Debugger.enable, so already-loaded worker scripts are returned. |
| `browser_font_fingerprint` | Enumerate locally-installed fonts for fingerprint analysis. Primary path is the Local Font Access API (queryLocalFonts, Chromium 103+); when unavailable or denied, falls back to a small document.fonts.check probe set. Returns the detected font set, a stable hash for comparison, and optionally spoofs the font fingerprint. |
| `browser_launch` | Launch Chromium/Camoufox for browser automation, or connect to a running browser. |
| `browser_close` | Close the browser and release all resources. |
| `browser_status` | Report browser status: running, tab count, version. |
| `page_navigate` | Navigate the page: type="url" (default) loads url, while type="back"\|"forward"\|"reload" move through history or reload and do not need url. ignoreCache bypasses the HTTP cache for url/reload navigations, initScript runs once on the new document and is removed afterwards, and handleBeforeUnload answers beforeunload dialogs (accept = leave the page). |
| `page_reload` | Reload the current page. |
| `page_back` | Navigate back in browser history. |
| `page_forward` | Navigate forward in browser history. |
| `page_list_frames` | List page frames with their URL, name, parent and cross-origin flag. frameId is an opaque identifier for display only — no tool accepts it. To target a frame, pass frameUrl (URL substring) or frameSelector (iframe CSS selector) to the page_* interaction tools instead. |
| `page_click` | Click a page element by CSS selector. |
| `page_type` | Type text into an element. |
| `page_upload_files` | Upload one or more local files into an &lt;input type="file"&gt; element. |
| `page_select` | Select option(s) in a &lt;select&gt; element. |
| `page_hover` | Hover over an element by CSS selector. |
| `page_scroll` | Scroll to absolute or relative coordinates. |
| `page_wait_for_selector` | Wait for an element to appear. |
| `page_evaluate` | Execute JavaScript in page context. |
| `page_screenshot` | Capture a page or element screenshot. |
| `get_all_scripts` | List all scripts loaded by the page with optional source. |
| `get_script_source` | Retrieve source code of a script by ID or URL pattern — works for any script loaded on the page; the original source text is returned even when the script was executed from cached V8 bytecode (use v8_bytecode_decompile to decompile bytecode when no source exists). |
| `console_monitor` | Toggle console log capture (log, warn, error, info, debug). |
| `console_get_logs` | Retrieve captured console logs with type, time, and pagination filters. Optionally include logs preserved across the last 3 main-frame navigations. |
| `console_execute` | Evaluate a JS expression in the browser console context. |
| `page_inject_script` | Inject JavaScript to run on every page load. |
| `page_coverage_start` | Start JS+CSS code coverage collection on the active page. Coverage tracks which bytes of each loaded script/stylesheet are actually executed. Use page_coverage_stop to stop collection and retrieve results. |
| `page_coverage_stop` | Stop coverage collection and return per-script JS+CSS coverage results. Includes total bytes, used bytes, and coverage percentage per URL. |
| `page_block_script` | Manage script blocking rules by URL pattern. Blocked scripts are prevented from loading/executing. Actions: add/block (add a rule), remove/unblock (remove a rule), list (show all rules), clear (remove all). |
| `page_cookies` | Manage page cookies; clear requires matching expectedCount. |
| `page_set_viewport` | Set the browser viewport dimensions — the visible page area that screenshots capture. Also part of mobile emulation: set a phone-sized viewport to make the browser behave like a phone screen. |
| `page_emulate_device` | Emulate a mobile device profile. |
| `page_local_storage` | Read, write, delete, or clear localStorage entries for the current origin. |
| `page_session_storage` | Read, write, delete, or clear sessionStorage entries for the current origin. |
| `page_storage_info` | Query navigator.storage.estimate() for {usage, quota} and navigator.storage.persisted() to inspect the origin storage budget and persistence status (offline/PWA reverse engineering). The usage figure covers the site data stored for the origin (IndexedDB, Caches, web storage), so it also answers how much storage this origin is using. |
| `browser_passkey_seed` | Seed a WebAuthn/Passkey credential into the browser for test automation. |
| `page_press_key` | Simulate a key press by name. |
| `page_handle_dialog` | Control how JavaScript dialogs (alert/confirm/prompt/beforeunload) are answered. By default handles the next dialog once and then removes the handler. Set dismissAll=true to install a persistent handler that auto-dismisses future dialogs. |
| `service_worker_deliver_push` | Deliver a synthetic push message to a service worker via CDP ServiceWorker.deliverPushMessage. Requires an attached CDP session on a SW target. |
| `service_worker_dispatch_sync` | Dispatch a Background Sync event to a service worker via CDP ServiceWorker.dispatchSyncEvent. Requires an attached CDP session on a SW target. |
| `captcha_detect` | Detect CAPTCHAs on the current page. |
| `captcha_wait` | Block until the user manually solves the CAPTCHA. |
| `captcha_config` | Configure CAPTCHA detection sensitivity and solver backend. |
| `stealth_inject` | Inject anti-detection scripts to reduce bot fingerprint exposure: patches navigator.webdriver, plugins, canvas/WebGL, battery, media devices and timing, and applies the active fingerprint profile (user agent included) when one exists — making the automation harder to detect. Afterwards check with stealth_verify whether the automation is still detectable. |
| `stealth_set_user_agent` | Set User-Agent and fingerprint. |
| `stealth_configure_jitter` | Configure CDP timing jitter. |
| `stealth_generate_fingerprint` | Generate a browser fingerprint. |
| `stealth_verify` | Run anti-detection checks. |
| `camoufox_geolocation` | Get geolocation for a locale. |
| `camoufox_server` | Start, close, or check status of a Camoufox anti-detect server. |
| `framework_state_extract` | Extract React/Vue/Svelte/Solid component state and meta-framework info. |
| `indexeddb_dump` | Export IndexedDB databases and records. Supports keyRange queries (IDBKeyRange.bound/lower/upper), indexName (query a specific index), count (count-only mode), and cursor pagination (stream large stores in batches). |
| `js_heap_search` | Search JS heap for strings matching a pattern. |
| `tab_workflow` | Cross-tab coordination: bind/open/navigate/wait/transfer across tabs, or action="open" to create a fresh tab without an alias (background=true leaves it unfocused, isolatedContext=true opens it in a separate browser context; pass a name to share that context between tabs). |
| `browser_codegen_start` | Start recording browser actions as replayable steps. |
| `browser_codegen_stop` | Stop recording browser actions and return cleaned replay steps. |
| `browser_performance_observer` | Atomic primitive: subscribe to PerformanceObserver entry types in the active page and return both buffered and live entries observed during a collection window. Entry types are passed through to PerformanceObserver.observe({ type }) verbatim (e.g. largest-contentful-paint, layout-shift, longtask, event, long-animation-frame); unsupported entry types are skipped silently. One observer per type — the API does not accept multiple types in a single observe() call. |
| `browser_resource_timing` | Atomic primitive: read Resource Timing API entries for the active page and decompose each resource into dns / connect / tls / ttfb / download phases plus transfer and body sizes. Optionally include Server-Timing headers and filter by URL substring. A read-only snapshot — no observers or listeners are installed. |
| `browser_cdp_performance_metrics` | Atomic primitive: fetch browser runtime metrics via CDP Performance.getMetrics() on the active page. Returns raw CDP-level counters (LayoutCount, RecalcStyleCount, ScriptDuration, TaskDuration, JSHeapUsedSize, Nodes, Documents, Frames, ...) — not Web Vitals (use browser_get_metrics for those). |
| `v8_type_profile` | Atomic primitive: start or stop V8 type profiling via CDP Profiler.startTypeProfile() / takeTypeProfile() / stopTypeProfile(). Type profiles record the runtime types flowing through each function entry (type:Array, type:Object, type:number, ...) — the raw material for deobfuscating VM dispatchers or polymorphic call sites. action="stop" returns per-script entries and optionally persists the raw profile to a JSON artifact (artifacts/profiles/). |
| `browser_get_metrics` | Atomic primitive: collect page performance metrics via PerformanceMonitor — Web Vitals (FCP, LCP, CLS, TTFB), DOM timing (domContentLoaded, loadComplete), engine-level counters (scriptDuration, layoutDuration, recalcStyleDuration) and JS heap sizes (usedJSHeapSize / totalJSHeapSize / jsHeapSizeLimit). Optionally include the raw performance timeline entries. Replaces the legacy network-domain performance_get_metrics (still working as a backward-compat alias). |
| `browser_trace_start` | Atomic primitive: begin a Chrome performance trace on the active page via page.tracing.start(). Pair with browser_trace_stop to save the trace to disk. Use a sensible categories list when you have a specific hypothesis (e.g. ["devtools.timeline","v8.execute","blink.user_timing"]); the default set covers most profiling needs. reload=true reloads the page after tracing starts (so the trace covers the full document lifecycle); ignoreCache bypasses the HTTP cache for that reload; autoStop=true stops and saves the trace immediately to filePath. |
| `browser_trace_stop` | Atomic primitive: stop the Chrome performance trace started by browser_trace_start and persist it to artifacts/traces/ (or to a custom path). Pass filePath as an alias for artifactPath; a path ending in .gz gzip-compresses the trace. Returns event count, file size, and a Chrome DevTools hint. Fails clearly if tracing was never started or has already been stopped. |
| `browser_profiler_status` | Report whether CDP CPU profiling is running, when it started, elapsed time, and the sampling interval requested at start. Read-only; does not touch the profile. |
| `browser_cpu_profile_start` | Atomic primitive: begin CDP CPU profiling on the active page (Profiler.start). Pair with browser_cpu_profile_stop to save the .cpuprofile. Set samplingInterval to 30-100 µs for high-resolution profiles (default 1000 µs / 1 ms). |
| `browser_cpu_profile_stop` | Atomic primitive: stop CDP CPU profiling, rank hot functions by sample count, and persist the raw profile to artifacts/profiles/ (or a custom path). The hot function list is derived from the samples array — modern Chrome profiles do not populate hitCount. Fails clearly if profiling was never started. |
| `browser_profiler_coverage` | Atomic primitive: collect JavaScript coverage through CDP Profiler precise coverage. action="start" enables call-count and block-level collection; "take" returns coverage without stopping; "stop" takes the final snapshot and releases the persistent session; "best_effort" reads coverage accumulated before collection started (no start required). Summaries report per-script and per-function used/total bytes plus call counts; includeFunctions adds the per-function breakdown and artifactPath persists the raw CDP payload. |
| `browser_trace_categories` | Atomic primitive: list the Chrome trace categories available through CDP Tracing.getCategories, optionally filtered by a case-insensitive substring. Chrome reports categories only while a trace is active, so call this after browser_trace_start (or while another trace is running). |
| `browser_trace_marker` | Atomic primitive: insert a named clock-sync marker into the active trace via CDP Tracing.recordClockSyncMarker. Use the same syncId when recording an external clock so both timelines can be aligned. Requires browser_trace_start to be running. |
| `browser_trace_status` | Report whether a performance trace is running, when it started, elapsed time, and the categories requested at start. Read-only; does not touch the trace. |
| `human_mouse` | Move mouse along a Bezier curve with jitter. |
| `human_scroll` | Scroll with randomized speed and pauses to mimic human behavior. |
| `human_typing` | Type text with human-like speed and occasional typos. |
| `captcha_solver_capabilities` | Report CAPTCHA solving mode availability. |
| `captcha_vision_solve` | Solve a CAPTCHA with manual flow or a configured external service. |
| `widget_challenge_solve` | Solve a widget challenge with hook, manual, or configured external service. |
| `browser_jsdom_parse` | Parse HTML into an in-memory JSDOM session. No browser needed. |
| `browser_jsdom_query` | Query a JSDOM session with a CSS selector. |
| `browser_jsdom_execute` | Evaluate JS inside a JSDOM session. Requires explicit authorization — arbitrary code execution. |
| `browser_jsdom_serialize` | Serialize a JSDOM session to HTML. |
| `browser_jsdom_cookies` | Manage cookies on a JSDOM session. Isolated from the attached browser. |
