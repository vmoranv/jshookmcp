# Capture, Then Sign: Rebuilding a Request Signature

Web and app targets rarely fail on the endpoint — they fail on the signature a client sends with it. This guide is the order that works: **capture the traffic, isolate the one request that carries the signature, find the code that builds it, prove the rebuild against the server.**

The endpoint family list is not the point. The decision points are.

## Preconditions

- The target page is reachable from the browser session (`page_navigate`).
- You can replay against the real server, not only a mock — the acceptance test at the end is the server's answer.
- If the server is running the `search` profile, activate the domains you need once (`network`, `browser`, `debugger`, `instrumentation` are the usual set) or start with `route_tool` for the whole task description.

## Step 1 — Capture, but capture the right window

```text
network_enable            → start capture
page_navigate / page_click → drive the interaction that signs something
network_get_requests      → filter by urlRegex + method, then tail the last few
```

Filter before you read. `network_get_requests` with no filter on a real app returns hundreds of rows and the signature request disappears into the noise. Ask the two questions that cut the list fastest:

1. Which request does the SERVER accept but a curl copy of it gets rejected or expires? The one that fails when you remove one field is the one you want.
2. Does a field change on every call while its inputs look identical? That is a nonce or a timestamp — both belong to the signature.

Read the body with `network_get_response_body`; tokens and cookies usually come from a previous response, so `network_extract_auth` is the shortcut for "which header is actually the credential".

**Decision point.** If no captured request carries a suspicious field, the signature is not in the request headers or body — it is in a URL segment, a cookie, or a WebSocket frame. Export the session (`network_export_har`) and diff two recordings of the same action before spending time in the debugger.

## Step 2 — Freeze the code that builds the request

There are two ways in, and choosing the wrong one costs hours:

| Situation | Start with | Why |
| --- | --- | --- |
| You know the URL pattern | `breakpoint` (`type: "xhr"`, `urlPattern`) then `debugger_wait_for_paused` | Pauses exactly at the send, before headers are finalised |
| The URL is computed at runtime | `search_in_scripts` for the endpoint fragment, then `get_script_source` | Locates the call site statically; cheaper than pausing the app |

After the pause, `debugger_capture_hit` captures the call stack (and top-frame scope when asked). Walk up with `debugger_step` (`out`) until you reach a frame whose variables are the request's inputs — that frame's function is the signer or its direct caller.

Then `debugger_evaluate` with `context: "frame"` on the paused frame. This is the highest-value single call in the whole flow: call the candidate function with the paused arguments and compare its output to the value actually sent. Equal output confirms the signer; unequal output means you are looking at a wrapper.

**Decision point.** If the call stack is `(anonymous)` all the way down, the code is bundled or generated (eval, Function constructor, wasm). Stop poking the debugger and switch to [deobfuscate-pipeline](/en/guide/deobfuscate-pipeline).

## Step 3 — Rebuild the signature outside the page

Extract only the function you confirmed, plus the helpers it closes over, and run it somewhere deterministic:

```json
{
  "toolName": "crypto_test_harness",
  "args": {
    "code": "<extracted source, plus a wrapper that parses its input>",
    "functionName": "signJson",
    "testInputs": ["{\"path\":\"/api/order\",\"ts\":1700000000000}"]
  }
}
```

`testInputs` is `array(string)`, and each entry is passed as the function's **single** argument. That is why the wrapper belongs in `code` — `signJson = (raw) => sign(JSON.parse(raw))`. Put an object in the array and the signer receives `"[object Object]"`: the harness still runs and compares garbage.

The harness runs the code in a QuickJS worker with no timers, no network, and no Node APIs. That isolation is the feature: a signer that still works there has no hidden dependency on page state, and the same inputs produce the same output every run — which is what makes the result reportable.

If the signer needs a binary step (protobuf, XOR, zlib, RC4), `transform_workbench` runs the same transforms reproducibly over base64 input instead of you re-implementing them by hand.

**Decision point.** A signer that only works inside the page (needs `window`, a wasm instance, or a native bridge) is not a signature problem — it is an extraction problem. Keep the call path in place and move the acceptance test to the replay step instead.

## Step 4 — Prove it against the server

```text
network_replay_request  → requestId of the captured call
  bodyPatch / headerPatch  → replace the signature with your rebuilt value
```

Replay with `dryRun: true` first to inspect exactly what would be sent. A rebuilt signature is only proven when the server answers as it does for the real client — a 200 with an application-level error payload is a rejection, so read the body, not the status code.

Repeat with two different inputs. One replay can pass by luck (a session token that has not expired); two cannot.

## Failure modes, in the order they actually happen

| Symptom | Cause | Next move |
| --- | --- | --- |
| Replay 401/403 only in your client | Missing header the page adds globally (origin, referer, client hints) | Diff the captured request against the replay payload with `network_get_requests` before changing code |
| Signature matches for one minute, then fails | Timestamp window, clock skew | Replay immediately after capture; check the signer's time source |
| `debugger_evaluate` returns a different value than the wire | Signer reads mutable state (counter, cached key) | Pause twice and compare the closed-over variables |
| Server accepts everything | Signature is not enforced on this route | Do not build a pipeline for a check that does not exist |

## What not to do

- Do not hook the request to "see the parameters" — that is what `network_get_requests` already gives you, with less risk of changing behaviour.
- Do not patch the signer to return a constant unless the goal is a mock; a constant signature teaches you nothing about the real one.
- Do not port by eye. A single character transcription error in a key derivation produces a signature that looks right and is never accepted.
