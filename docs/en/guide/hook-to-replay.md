# Hook to Replay: Changing Behaviour Without Editing the App

Hooking exists to answer one question fast: **does this call, with these values, produce the result I expect?** This guide covers the loop — arm a hook on the network layer, change one thing, replay, read the outcome — and the two ways it silently lies to you.

## Preconditions

- An instrumentation session exists (`instrumentation_session` with `action: "create"`) before any preset is injected; presets are session-scoped.
- The page is already at the state you want to test. A hook armed on `about:blank` survives navigation only if it was injected as a persistent script.
- If the server runs the `search` profile, activate `instrumentation`, `network`, and `browser` or start from `route_tool`.

## Choosing the layer

| Layer | Use when | Cost |
| --- | --- | --- |
| Network interception (`network_intercept`) | You want to change the response the app sees, not the code that requests it | Lowest; no JS runs in the page, nothing to tear down |
| In-page JS hook (`ai_hook` with your own code, or `console_inject` with `type: "fetch"`/`"xhr"`) | You need the arguments *before* they are serialised, or a value computed inside the page | Medium; a bad hook breaks the page for every later step |
| Persistent script replacement (`script_replace_persist`) | The same bundle loads on every navigation and you are testing a fixed edit | Highest; it changes the app for the whole session |

Start at the top. Most "I need to hook fetch" instincts are actually response-rewriting problems, and `network_intercept` with an `interceptAction: "fulfill"` rule is a one-line answer that cannot corrupt the page.

## Step 1 — Arm, and prove the hook fired

```text
instrumentation_session     { action: "create" }
hook_preset                 { listPresets: true }
instrumentation_hook_preset { sessionId, preset: "eval" }
```

`preset` takes a built-in hook id (`hook_preset` with `listPresets: true` prints them with descriptions — e.g. `eval`, `settimeout`, `proxy`, `anti-debug-bypass`). There is **no** `fetch` or `xhr` preset: for those calls inject your own code with `ai_hook`, or observe them with `console_inject` (`type: "fetch"` / `"xhr"`). A wrong id is not silent — the call returns `success: false` together with `availablePresets`. `customTemplate` installs your own reusable hook body; it is not a way to discover the list.

`captureStack: true` and `logToConsole: true` exist for exactly the first five minutes of a session: they tell you the hook is live and where it was called from. Turn them off afterwards; stack capture inside a hot fetch path is how you turn a 3-second load into a 30-second one.

**Decision point.** No hit after the action you expected? The app is not using fetch/xhr for that call — it may be a `sendBeacon`, a WebSocket frame, or a service worker. Check `network_get_requests` for the request at all before blaming the hook.

## Step 2 — Change exactly one thing

The hook's job is to mutate arguments; keep the mutation small enough to attribute the result:

- Change one query parameter or one body field per run.
- Keep the original value logged (or capture it first), so the "before" is still recoverable after the "after" surprises you.
- Never mutate inside the hook *and* in a replay later — you will not be able to say which change mattered.

## Step 3 — Replay and read the outcome

Two ways to replay, and they answer different questions:

| Question | Tool | Note |
| --- | --- | --- |
| Would the server accept this request? | `network_replay_request` | Bypasses the page entirely; proves the wire format |
| Does the app behave correctly with this data? | let the page issue the call with the hook armed | Proves the client path; the hook must be active at that moment |

`network_replay_request` takes `bodyPatch` / `headerPatch` / `urlOverride`; run it with `dryRun: true` first. Note that a replay does not run the page's code, so a hook cannot affect it — the two lines above are separate experiments, not a sequence.

## Step 4 — Disarm, or leave a trace

Destroy the session (`instrumentation_session` with `action: "destroy"`) and remove any persistent replacement. A hook left armed is not neutral: the next person debugging that page will distrust every observation they make.

If the hook produced a result worth keeping, export it — `export_hook_script` writes a runnable script, and the evidence graph keeps the link between the script, the endpoint, and the outcome (`evidence_query`, then `evidence_chain`).

## The two ways this loop lies

1. **The hook never ran, and nothing failed.** Presets attached to the wrong session, or a script injected into a page that then navigated away, produce no error and no effect. Always verify the first hit before interpreting any result.
2. **The replay passed but the app still fails.** Replay sends the request without the page's own enrichment (cookies, service-worker rewriting, retry wrappers). A passing replay proves the server accepts the payload; it does not prove the client can produce it.

## What not to do

- Do not hook `fetch` and then also mock the response with `network_intercept`; you will be debugging two layers at once.
- Do not leave `captureStack` on for a benchmark or a long crawl.
- Do not treat a hooked run as evidence of production behaviour — say plainly that the run had a hook armed and which one.
