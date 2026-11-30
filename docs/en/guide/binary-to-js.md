# Binary to JS: Finding the JavaScript Entry Behind an App

A shipped app is usually a native shell around a web view, or a native app that loads scripts at runtime. The JS is where the protocol, the signing, and the business logic live — but nothing in the JS tells you which native path loaded it. This guide is how to walk from the binary down to the JS entry point, in the order that produces a working session rather than a pile of decompiled files.

## Pick the right entrance

| What you have | First move | Why |
| --- | --- | --- |
| An APK | `apk_static_triage`, then `jadx_decompile` on the package that owns the WebView | Static first: assets and config often name the URL directly |
| A running app | `adb_webview_list` → `adb_webview_attach` → `browser_attach` | Fastest route to actual JS; skips decompilation entirely |
| A native-only app that computes signatures | `frida_attach`, then symbol work | There is no JS; see the native branch below |
| A protocol you cannot reproduce | `frida_stalker_trace` on the send call | Records the real call sequence |

The most common mistake is starting with decompilation because it feels like progress. If the app is running and debuggable, `adb_webview_list` answers in one call what jadx needs an hour for.

## Branch A — a WebView you can attach to

```text
adb_device_list            → serial
adb_webview_list           → targetId for the debuggable WebView
adb_webview_attach         → WebSocket debugger URL (forwarded to a local port)
browser_attach             → attach to that endpoint
```

From here the target behaves like a normal browser session: `get_all_scripts`, `search_in_scripts`, `breakpoint`, `network_get_requests` all work, and the follow-up guides apply unchanged ([capture-then-sign](/en/guide/capture-then-sign), [hook-to-replay](/en/guide/hook-to-replay)).

**Decision point.** `adb_webview_list` returns nothing for a release build — WebView debugging is off unless the app enabled it or the device is rooted with the flag flipped. Do not spend time on ADB flags; go to Branch B.

## Branch B — from the APK to the loader

```text
apk_static_triage   → package, native libs, assets, signing scheme
apk_manifest_dump   → activities/services, and the WebView owner
jadx_decompile      → the class that creates or loads the WebView
jadx_search_code    → query: "loadUrl", "evaluateJavascript", "addJavascriptInterface", "shouldInterceptRequest"
```

Those four queries cover almost every bridge shape:

| Hit | Meaning | Next |
| --- | --- | --- |
| `loadUrl("https://…")` / `file:///android_asset/…` | The JS entry is a remote page or a bundled asset | Pull the asset with `adb_file_pull` or fetch the URL |
| `evaluateJavascript(...)` | Native injects JS at runtime | Decompile that class fully; the injected string may be built dynamically |
| `addJavascriptInterface(obj, "name")` | A native bridge object is exposed to JS | Grep the JS for `name.` — every bridge call site is a native boundary worth checking |
| `shouldInterceptRequest` | Native serves script bytes itself (packed or encrypted) | Hook it with `frida_attach_interceptor` to capture the real bytes |

`jadx_search_code` with `literal: true` and `contextLines` set gives you the surrounding code without a full decompile of every class — use it to *choose* the file, then `jadx_decompile` that one class.

## Branch C — the logic is native, the UI is JS

When the JS only renders and the signature comes from a native library:

```text
frida_attach              → by pid (avoids App Label mismatches on Android)
frida_enumerate_modules   → find the app's own .so (isSystem=false)
frida_find_symbols        → pattern: sign|jni|encrypt|crypto
frida_breakpoint_address  → module + offset, with keepAliveMs
frida_backtrace           → the Java/JNI frame that called into the library
```

A native signature call is almost always reached through JNI. `frida_backtrace` gives you the calling Java method; from there `jadx_search_code` on that method name shows which JS-exposed bridge method it serves, and the loop closes.

For deeper work, `ghidra_analyze` → `ghidra_decompile` on the library. `binary_find_xrefs` answers the narrow question "who references this string/table" without a full analysis session.

## Join the two sides

The evidence graph exists for this boundary: `cross_domain_evidence_query` links a heap address, function, or script to the other domain's node. When you have a native address from `frida_breakpoint_address` and a JS call site from `search_in_scripts`, record both and query the chain — otherwise the two halves of the investigation end up in separate notes that never reconcile.

## Failure modes

| Symptom | Cause | Move |
| --- | --- | --- |
| `frida_attach` fails on the process name | Android reports the App Label, not the package name | `frida_list_processes`, attach by `pid` |
| Hooks produce nothing | Frida CLI exits right after load | Pass `keepAliveMs`, or `async: true` + `keepAlive: true` |
| WebView attach succeeds but scripts are empty | Scripts load lazily on navigation | Navigate in the attached session, then `get_all_scripts` |
| jadx output has no WebView class | WebView is created by a framework or a dynamic feature module | Search for `WebViewFactory`, or dump loaded classes at runtime with Frida |

## What not to do

- Do not decompile the whole APK before you know which package owns the WebView.
- Do not treat a native signature as unreachable JS-side: something calls it, and the backtrace names the caller.
- Do not mix native and JS evidence without linking it in the graph — two half-chains that never meet are the usual output of this workflow done informally.
