# Evidence Chain: From Finding to Reproducible Report

A reverse-engineering result is only worth what the next person can re-run. This guide is the closing loop: **collect the artefacts, link them into a chain, export a report whose every claim maps to a command that still works.**

It is deliberately last in the workflow set — an evidence chain built during exploration turns into a diary of dead ends.

## Preconditions

- The finding is settled: you know which request, which function, which script, and what proves it.
- You have not restarted the session since the observation. The evidence graph links nodes by live identifiers (script ID, request ID, node ID); a restart invalidates them.

## Step 1 — Anchor the finding in the graph

```text
evidence_query { by: "url" | "function" | "script", value: "..." }
```

Query by each dimension you already know. The result is a node ID set; a finding supported by only one dimension is a finding you have not cross-checked yet. If `by: "url"` returns nothing for a request you captured, the capture never made it into the graph — re-run the capture step rather than writing the report from memory.

For cross-domain findings (a native address and a JS call site, or a heap node and a network endpoint), use `cross_domain_evidence_query` with the matching `queryType` (`network_url`, `heap_address`, `function`, `script_id`, `node_id`, `node_type`, `metadata`). `cross_domain_evidence_stats` tells you whether the graph is populated at all before you chase an empty result.

## Step 2 — Walk the chain, do not just list it

```text
evidence_chain { nodeId: "<from step 1>", direction: "forward" | "backward" }
```

`backward` answers "what produced this?" (which script, which request, which hook), `forward` answers "what did this lead to?". Both directions on the same node is the cheap way to spot a claim you cannot support: a node with nothing behind it is an observation, not a result.

The chain is what makes a report verifiable. Write the report from the chain, not from your notes: every hop in the chain is a step someone else can repeat, and any hop you cannot name is a gap you should state as a gap.

## Step 3 — Export the artefacts the chain references

One export per layer you actually used:

| Layer | Export | Note |
| --- | --- | --- |
| Network | `network_export_har` | Keeps the request/response pair the finding is about |
| Debugger | `debugger_session` (`action: "save"` or `"export"`) | Breakpoints + pause state, so the pause can be reproduced |
| Instrumentation | `instrumentation_session_export` | The hook session, including which presets were armed |
| Syscalls / native | `syscall_trace_export` | NDJSON, filterable by time window |
| Evidence graph | `evidence_export` | `format: "json"` for tooling, `"markdown"` for the report body |

Export before you clean up. A destroyed instrumentation session archives read-only and can still be exported, but a closed browser session cannot — the HAR is gone.

**Decision point.** If an artefact is large (a HAR of a long crawl, a full syscall trace), filter it to the window the finding lives in. A report attached to a 200 MB HAR is not reproducible in practice.

## Step 4 — Write the report so it can be re-run

Three parts, in this order:

1. **Claim.** One sentence: what was established. Not the process.
2. **Chain.** The node chain with the tool call that produced each hop.
3. **Reproduction.** The commands, in order, with the parameters that matter. Include the environment facts that change results (profile, whether a hook was armed, app version, device).

`evidence_export` with `format: "markdown"` produces the skeleton. Edit it: the generator can list nodes, but it cannot say which node is the point.

Reproducibility check before you call it done: take the exported command list and ask whether a fresh session could run it top to bottom. If step 3 assumes a breakpoint set in step 1, say so — that dependency is exactly what people omit.

## Failure modes

| Symptom | Cause | Move |
| --- | --- | --- |
| Chain has one hop and stops | The graph was never populated for that layer | Re-run the capture with the evidence-recording path active |
| Node IDs do not resolve in a later session | Session-scoped identifiers | Export in the same session; store the export, not the IDs |
| Markdown export is a node dump | Expected — the generator lists | Write the claim and reproduction sections by hand |
| Replay in the report fails | The report captured a hooked run without saying so | State the hook, and give the command without it too |

## What not to do

- Do not export "everything" as evidence. An unscoped dump shifts the work to the reader and hides the finding.
- Do not cite a tool call you did not run in that session, even if you ran it yesterday — sessions differ, and the report claims this one.
- Do not present a hooked or replayed run as production behaviour. Say which layer was altered, in the claim section, not in a footnote.
