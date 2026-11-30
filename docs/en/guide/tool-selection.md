# Tool Routing & Lifecycle Management

`jshookmcp` implements a declarative, dynamically loaded routing architecture using strict namespace isolation and on-demand activation. Hardcoding tool signatures or assuming payload availability in dispatcher layers is prohibited; all dependencies must be resolved dynamically via the routing bus.

## Core Routing Protocols

### Meta-Tool Surface

Eleven meta-tools are resident in every profile. Domain tools are discovered, activated, and executed only through this layer; the table below answers "which meta-tool do I ask?" and the adjacent sections carry the full protocol.

| Meta-tool          | Question it answers                                     | When to call it                                                                                                 |
| ------------------ | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `search_tools`     | Which tools match these keywords?                       | You do not know the name yet, or want keyword candidates. top_k defaults to 10 (max 30); the returned list is cut at a relative relevance floor and may be shorter than top_k (at least 3 by default). Search is read-only, auto_activate defaults off |
| `route_tool`       | Which tools, in what order, for this task?              | First call for an un-cached task; you want recommendations with example arguments                               |
| `describe_tool`    | What input does this tool expect?                       | You have a tool name and need to check its parameters before calling                                            |
| `activate_tools`   | Will these specific tools fit the current surface?      | You know exact names and need only a few tools                                                                  |
| `activate_domain`  | How much of this domain is actually available?          | You need a whole capability area; a large domain may activate only partially — see below                        |
| `deactivate_tools` | Which tools can be dropped from context?                | Budget is tight, or you are switching tasks and freeing activated tools                                         |
| `call_tool`        | How do I run one tool directly?                         | The tool is not active, the client tool list did not refresh, or one or two calls are not worth activating for   |
| `coverage_report`  | Which tools has this session called, and which remain?  | Audit coverage and find untouched domains. It loads all domains first and returns a catalog digest for drift checks |
| `list_skills`      | Which operational guides does the server ship?          | You are unsure which procedure applies, or the client cannot read MCP resources; optional filter                |
| `get_skill`        | What does one guide say in full?                        | The task matches a guide (tool selection, configuration, telemetry, troubleshooting); path reads a secondary file |
| `plan`             | What are the first three concrete calls?                | The task needs more than one tool and you want steps you can run (see One-Shot Planning)                        |

`coverage_report`, `list_skills`, and `get_skill` do not answer "which domain tool do I call"; they report the server's own state — runtime coverage, the guide index, and the full text of one guide. `list_skills` / `get_skill` stay out of the searchable catalog and serve as bootstrap and self-check entry points.

`search_tools` returns `results[].score` as a **final relevance score in [0,1]**: the blended re-rank score on the full path, and a top-normalised retrieval score on the exact-name quick path. Raw retrieval scores stay internal. Scores are non-increasing within the list (an MMR diversity pick ties its predecessor). `top_k` is only a candidate budget: the returned list is cut at the relevance floor and may be shorter (at least 3 by default).

The full path also detects a score cliff: after the minimum count, it cuts at the first adjacent drop of at least 0.3× the top score when the next hit is already in the weak tail (≤35% of top). Set `SEARCH_RESULT_CLIFF_GAP=0` to disable the dynamic cut.

Out-of-domain requests (for example `book a flight to Tokyo`) return `results: []` instead of the nearest-named RE tools. A match on only a generic task verb (`send`, `create`, `summarize`) or a description-only word does not establish relevance; the query must also identify a tool-name, domain, parameter, or synonym-linked capability. Short queries (fewer than three content words) are exempt, so typo recovery such as `nagivate page` still works.

`route_tool` uses the same [0,1] contract for `recommendations[].score`: search-derived hits keep their blended score, structurally routed tools are pinned at `1`, and the list is clamped non-increasing.

`plan` keeps `candidates[].score` on the same blended [0,1] scale: seeds carry their blended score, closure candidates decay it by hop / transition edge, and legacy raw seed magnitudes (>1) are rescaled by the maximum seed before discounting. `steps[].score` mirrors the matching candidate's score so a caller can render per-step confidence directly.

### Standard Definition Routing

The first-order invocation for all un-cached tasks must be `route_tool`, completely bypassing manual meta-tool chaining.

```yaml
Tool: route_tool
Args: { task: 'Hijack and intercept POST payloads targeting /api/login on the current frame' }
```

> `context.autoActivate` defaults to `false` (a privilege-escalation guard): `route_tool` only returns recommendations and warms nothing; call `activate_tools` yourself. Pass `true` to warm the ranked recommendations **per tool** (at most 12, never a whole domain). Warmed tools dispatch through `call_tool`; whether they also enter `tools/list` still follows `MCP_TOOL_LIST_MUTATION_POLICY`.

### One-Shot Planning

When the task needs MORE THAN ONE tool, plan it in a single call instead of discovering hop by hop:

```yaml
Tool: plan
Args: { task: 'Capture the login request and find the function that signs it' }
```

`plan` returns the first three steps as `call_tool` invocations, chosen from the top-12 retrieval seeds expanded two hops over the curated transition graph and cut to the activation budget. Nothing is activated — `call_tool` runs a tool without making it visible. When a step fails, call `plan` again with `failure: { tool, error }`: the failed tool is dropped and its alternatives and predecessors are priced into the next plan.

The server abstracts the underlying execution: semantic footprinting → dependency tree resolution → domain sandbox hot-activation (TTL-managed) → payload response delivery injected with immediate best practices.

::: danger Anti-Pattern
Manually scheduling sequence flows like `search_tools` → `describe_tool` → `activate_tools` is severely unoptimized and incurs egregious Round-Trip Time (RTT) penalties and token bleed. Reserve exclusively for raw exploration or fallback state recovery.
:::

### Runtime Baselining (Run Profiles)

The global tool surface is gated by memory-resident strategies dictated by the `MCP_TOOL_PROFILE` environment variable.

| Profile Target       | Resident Domains                                                                           | Behavioral Characteristics                                                                                               | RTT Tax |
| -------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | ------- |
| `search`             | (0 domains; meta-tools only)                                                                                | Stripped variant exposing only meta-tooling. All operational dependencies are lazily loaded via `route_tool`             | Maximum |
| `workflow` (Recommended) | core, browser, canvas, coordination, debugger, encoding, graphql, maintenance, native-emulator, network, session, streaming, tasks, tls-inspector, v8-inspector, webgpu, workflow | Covers 90% of Web/RE workflows. Core suites held memory-resident.                                                        | Low     |
| `full`               | Static Preload (all domains)                                                               | Mounts all tools natively, eliminating JIT loading delay. Designed for heavy static analysis and full-stack audits. | Zero    |

### Partial Domain Activation

`activate_domain` still returns a boolean `success` (false only for `rejected`); the field that says how much of the domain you actually got is `status`:

| `status`   | Meaning                                            | Extra fields                                                             |
| ---------- | -------------------------------------------------- | ------------------------------------------------------------------------ |
| `full`     | Every tool in the domain is available; ratio is 1  | `skipped` is an empty array; `recommendedSubset` and `nextAction` are absent |
| `partial`  | Some tools landed; the rest do not fit the budget  | `skipped`, `recommendedSubset`, and `nextAction` are all present         |
| `rejected` | Nothing could be activated                         | Same fields; `success` is false                                          |

- `success` is still there, but false only for `rejected` — `partial` is also `true`.
- `activationRatio` is covered / total domain tools, rounded to 4 decimals.
- Each `skipped` entry is `{ tool, reason: 'budget' }`: a tool that did not fit, with budget the only reason so far.
- `recommendedSubset` is a catalog-order prefix of tool names that fits the current budget; it can be passed straight to `activate_tools`.
- `nextAction` is one sentence: how many were skipped, why, and the two ways out — run the skipped tools with `call_tool`, or raise the budget (see the configuration page for `MCP_TOOL_ACTIVATION_BUDGET_TOKENS` / `MCP_TOOL_MAX_ACTIVE_TOOLS`).

Measured on the default `search` profile: `activate_domain("browser")` returns `status: partial`, `activationRatio: 0.5882` (50/85 activated), 35 entries in `skipped`, and 50 tool names in `recommendedSubset`.

Do not treat a `partial` domain as fully available: fill the gaps with named `call_tool` calls (it does not need activation), or use `deactivate_tools` to free budget and then activate `recommendedSubset`. To price the attempt without changing state, pass `precheck: true`: it returns `wouldActivate` / `wouldEvict` and the projected budget.

---

## Orchestration & Re-entrancy Invariants

When dispatching multiple tool executions natively, the following consistency boundaries must be strictly observed:

- **Concurrency Permitted (Side-Effect Free)**: State-agnostic read probes (`page_local_storage(action=get)`, `page_cookies(action=get)`, `network_get_requests`, `console_get_logs`) support highly concurrent payload delivery.
- **Mutex Required (Side-Effect Heavy)**: DOM mutations (`page_click`, `page_type`), auth state transitions (CAPTCHA slider solving, generic SSO redirects) introduce strong side-effects. Execution must be synchronously blocked to prevent phantom triggers and race conditions.
- **Persistent Context Serialization**: Prefer `run_extension_workflow` with an available capture-oriented external workflow, or compose `network_export_har` with request-capture tools directly. The goal is to archive HAR plus request context so sessions can be reconstructed later without hardcoding a retired workflow ID into the dispatcher.
