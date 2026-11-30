# DevTools

Domain: `devtools`

Chrome DevTools semantic layer: accessibility tree and uid addressing, the Emulation matrix, CSS inspection, screencast recording, extensions/PWA/WebMCP/WebAuthn, performance insights, Lighthouse, and a generic CDP gateway.

## Profiles

- workflow
- full

## Typical scenarios

- Locate and act on elements through the accessibility tree
- Emulation, CSS inspection, and screencast debugging
- Extension/PWA management and performance audits

## Common combinations

- browser + devtools
- debugger + devtools
- network + devtools

## Full tool list (35)

| Tool | Description |
| --- | --- |
| `devtools_cdp_send` | Send a raw Chrome DevTools Protocol command to the active page and return the result. This is the escape hatch for CDP domains the dedicated tools do not wrap yet (Accessibility, CSS, DOMSnapshot, Storage, IndexedDB, LayerTree, Overlay, Media, WebAudio, SystemInfo, ...). Commands are allowlisted: read-only methods work by default; state-changing methods require allowDestructive=true. Prefer the dedicated devtools_*/page_*/network_* tools when one exists — they validate arguments and shape the response. |
| `devtools_snapshot` | Capture an accessibility-tree snapshot and assign every node a uid that the click/fill/hover/drag tools accept. Requires an open page and replaces the uid map from previous snapshots. |
| `devtools_click` | Click an element addressed by an accessibility uid, or by viewport coordinates. When both are supplied the uid wins. Dispatches CDP mouse pressed/released events. |
| `devtools_fill` | Set the value of an input, textarea, or select (option matched by value or text) or replace contenteditable text, addressed by uid. Dispatches input and change events; unsupported elements return ok=false instead of failing. |
| `devtools_fill_form` | Fill several elements in one call, each addressed by an accessibility uid. Returns per-element results; a failing field does not abort the remaining fields. |
| `devtools_type_text` | Insert text into the currently focused element via CDP Input.insertText, so input events fire and framework state updates. Optionally press Enter, Tab, or Escape afterwards. Fails with PREREQUISITE when nothing editable is focused. |
| `devtools_upload_files` | Attach browser-local file paths to a file input addressed by an accessibility uid, via CDP DOM.setFileInputFiles. Paths are resolved by the browser, not the server; non-file-input nodes return a soft failure. |
| `devtools_hover` | Move the mouse pointer to the center of an element addressed by uid, which can reveal hover-only UI. Requires a uid from the latest snapshot. |
| `devtools_drag` | Drag from one element to another, interpolating mouse moves between their centers while holding the left button. Both elements must come from the same snapshot. |
| `devtools_wait_for` | Poll the page until one of the given texts matches an element accessible name exactly or appears in the body text. Set visible to also require layout; the call fails with TIMEOUT when the deadline passes. |
| `devtools_close_page` | Close the active page, or one page target by its 0-based index in Target.getTargets order. Closing the active page ends the current tab and invalidates its snapshot uids. |
| `devtools_emulate` | Replace the active page emulation overrides: color scheme, forced colors, CPU throttling, geolocation, extra HTTP headers, timezone, locale, vision deficiency, touch and script execution. Every call resets all unspecified settings to browser defaults, so one call fully defines the emulated environment. Requires an active page. |
| `devtools_get_css_styles` | Inspect the matched rules, inline styles, computed style and platform fonts of a DOM node. Address the node either by an accessibility uid already seen in this session or by a CSS selector. The rich "styles" view lists paginated cascade entries (inline, matched and inherited rules) with wrappers, source locations, declaration status and resolved custom properties. The computed style is truncated to 200 entries unless computedProperties filters it; display, width and height are always kept when present. |
| `devtools_screencast_start` | Start a screencast over a persistent CDP session. With captureFormat "frames" (default) page frames are buffered in memory and persisted as a JSON artifact by devtools_screencast_stop; frames mode stops automatically after maxFrames or durationMs. With captureFormat "mp4" Chrome records a video (Chrome 137+) and stop writes the MP4 to filePath, defaulting to artifacts/videos/screencast-&lt;recordingId&gt;.mp4. Requires an active page. |
| `devtools_screencast_stop` | Stop one or all active screencasts and persist their output. Frame recordings are written as JSON under artifacts/captures; MP4 recordings are written to their destination and report filePath, sizeBytes, durationMs and mimeType. Without recordingId every active recording is stopped. Unknown recording ids are rejected. |
| `devtools_set_logpoints` | Install non-pausing console logpoints on the active page. Each logpoint logs an expression at a script location via a Debugger breakpoint condition that always resumes execution. The call replaces every logpoint previously installed by this tool on the page; pass an empty array to remove them without installing new ones. Individual entries that fail are reported without discarding the ones that applied. |
| `devtools_screenshot` | Capture the active page as a PNG or JPEG image artifact. Target an accessibility node by uid, the full scrollable page, or the current viewport (default). Returns the artifact path plus the captured pixel dimensions. Requires an active page. |
| `devtools_extensions_list` | List unpacked extensions loaded in the browser with id, name, version, path and enabled state. Uses the experimental Extensions CDP domain; extensions installed from the Web Store are not included. |
| `devtools_extensions_install` | Install an unpacked Chrome extension from an absolute local directory and return its id. The extension stays loaded until it is uninstalled or the browser closes. |
| `devtools_extensions_uninstall` | Uninstall a loaded unpacked extension by id. Unloading changes browser state; the extension's files on disk are left untouched. |
| `devtools_extensions_reload` | Reload an unpacked extension by id: look up its load path, uninstall it, then install it again. Fails with NOT_FOUND when the id is not currently loaded. |
| `devtools_extensions_trigger_action` | Trigger the default toolbar action of an extension by id, as if the user clicked its action button. |
| `devtools_pwa_install` | Install a Progressive Web App by manifest id through the experimental PWA CDP domain, without an install prompt. An optional display mode is applied after install; CDP installs otherwise default to browser mode. |
| `devtools_pwa_launch` | Launch an installed PWA by manifest id using its saved display mode and return the created target id. Optionally opens a specific URL inside the app. |
| `devtools_pwa_uninstall` | Uninstall a PWA by manifest id and close any open app windows. Fails when the app is not installed. |
| `devtools_pwa_os_app_state` | Read the OS integration state of an installed PWA: badge count and registered file handlers, identified by manifest id. |
| `devtools_webmcp_list_tools` | List the WebMCP tools the page currently exposes with id, name, description and input schema. Enables the experimental WebMCP domain for about 500ms and caches the result for devtools_webmcp_execute_tool. |
| `devtools_webmcp_execute_tool` | Invoke a WebMCP tool by name and wait for its completion, returning status, output and error. Call devtools_webmcp_list_tools first so the cached tool id is used; invocations time out after 30 seconds. |
| `devtools_webauthn_configure` | Enable or disable virtual WebAuthn authenticators for the page. Enabling installs one authenticator with automatic presence simulation; disabling removes all authenticators. The experimental WebAuthn CDP domain is required. |
| `devtools_list_3p_tools` | List third-party developer tools registered on the page through the 'devtoolstooldiscovery' DOM event. Runs an in-page script and returns tool groups with JSON input schemas (functions stripped). |
| `devtools_execute_3p_tool` | Execute a third-party developer tool discovered through 'devtoolstooldiscovery' and return its serialized result. Non-serializable results fall back to a string representation. Fails with NOT_FOUND when the page does not expose the tool. |
| `devtools_get_console_message` | Fetch one captured console message by id. Ids come from console_get_logs and are assigned when a message is captured; console monitoring must have been enabled with console_monitor first. |
| `devtools_performance_insight` | Summarize a saved Chrome trace into deterministic insights: long tasks, layout shifts, render-blocking and third-party resources, cache hit ratio, LCP phases, and DOM size. Pass traceEvents inline, or tracePath for a JSON trace under the project root or system temp directory; tracePath takes precedence when both are present. |
| `devtools_lighthouse_audit` | Run a Lighthouse audit and save the JSON report under artifacts/reports. Navigation mode (default) audits an http(s) URL in a separate headless Chrome instance and requires url. Snapshot mode audits the active page in its current state, connecting Lighthouse to the running browser via port or the page browser ws endpoint; url defaults to the current page URL. Requires the optional lighthouse package (navigation also needs chrome-launcher). |
| `devtools_evaluate_script` | Evaluate JavaScript in the active page. Provide exactly one source: the inline "function" body or "sourcePath" (a local file, max 2 MiB). With format "function" (default) the source is called as a function and "args" may pass accessible element uids as arguments; with format "script" the source is evaluated as a classic script and "args" is rejected. The returned value must be JSON-serializable; it is returned inline unless "filePath" is given, in which case the JSON result is written there. Dialogs opened by the page are handled according to "dialogAction" ("accept", "dismiss", or the text to type into window.prompt). After the action the tool waits for DOM mutations to settle when "waitForStableDom" is true. |
