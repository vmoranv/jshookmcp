# Deobfuscation Pipeline: From Minified to Readable, Safely

Deobfuscation is not one step. It is a sequence where **each stage must be verified before the next one is trusted**, because every stage that "improves" code can also quietly change it. This guide is the order, the check between stages, and when to stop.

## Preconditions

- You have the source, not a screenshot of it: `get_script_source` by scriptId or URL pattern. For a script that was executed from cached bytecode, the original text may not exist — then the input is bytecode, and this pipeline does not apply.
- The code is obfuscated *JavaScript*. A packed binary blob wrapped in JS is a different job: run `transform_workbench` first to see whether it is base64/zlib/XOR before treating it as code.

## Stage 0 — Classify before transforming

Ask what kind of protection this is; the answer decides which stage matters:

| Signal | Protection | Entry point |
| --- | --- | --- |
| One file, thousands of short modules | Bundler (webpack/Vite/esbuild/Rollup) | `deobfuscate` with `unpack` |
| `_0x1a2b` identifiers, string array at the top | String-array obfuscation | `deobfuscate` |
| `while(true){switch(...)}` | Control-flow flattening | `deobfuscate` (its job, not yours) |
| A big `switch` interpreting a byte array | JSVMP | `js_analyze_vm`, then `js_deobfuscate_jsvmp` |
| Self-defending checks that re-obfuscate on tamper | Self-defending | Stop and isolate first — see below |

`deobfuscate` with `detectOnly: true` reports what it recognises without rewriting anything. Run that first; it costs one call and prevents choosing the wrong stage.

## Stage 1 — Format without changing semantics

`ast_transform_beautify` is formatting only: same AST, different whitespace. It is the safe baseline — if a later stage breaks something, you can still diff against a prettified, semantically identical version.

Do not skip this to save a call. Reviewing a 40 KB minified file for structure is slower than one beautify round trip.

## Stage 2 — Structural recovery

```text
deobfuscate { code, engine: "auto", unpack: true, unminify: true }
```

`engine: "auto"` picks between the general path and the specialised ones (`webcrack`, `jscrambler`, `packer`, `vm`). Pin the engine when you already know the protection — auto-detection on a partially-transformed file guesses badly.

For VM-protected code the order is reversed: analyse first (`js_analyze_vm` reports dispatch type, handler table, opcode map), and only then extract (`js_deobfuscate_jsvmp`). A VM without a recovered opcode map is a blob; recovering bytecode without knowing the handlers produces garbage that looks structured.

`js_deobfuscate_pipeline` is the three-stage convenience wrapper (preprocess → deobfuscate → humanize) with `returnStageDetails: true` — use it when you want the per-stage deltas, not when you want to control the stages.

## Stage 3 — Verify the output still does what the original did

This is the stage people skip, and it is the only one that makes the result usable:

1. Take a function whose input and output you observed on the live page (see [capture-then-sign](/en/guide/capture-then-sign) for how to get a confirmed pair).
2. Run the transformed function with the same input in `crypto_test_harness`.
3. Compare outputs byte for byte.

If the harness cannot run the transformed code (missing helper, different module system), that is a finding, not an inconvenience: the transform dropped a dependency, and everything you conclude from the file after that point is suspect.

`ast_transform_preview` gives a before/after diff for the lightweight string/regex transforms; `ast_transform_apply` runs a transform chain over inline `code` or a page script's source (fetched by `scriptId`) and returns the transformed text — a `scriptId` saves you the copy step, nothing more. Neither reinjects, and neither substitutes for the output comparison.

## Stage 4 — Change the live script only when you have to

`ast_transform_apply` never changes the running page: it returns text. To make the page execute the transformed code, serve it through `script_replace_persist` (`url` + `replacement`, matched on the next load, so the change survives navigation) or inject it with `ai_hook`. Do that when the question is behavioural ("does this renamed function still work?"), not when the question is "what does this code say". For reading, a local copy is enough and cannot break the session.

## Stop conditions

- **Semantics verified, names still poor.** Renaming is cosmetic; stop when the control flow is readable and the outputs match.
- **The transform output is longer than the input by 3×+.** Usually an unpacked bundler module graph. Read the module of interest, not the whole file.
- **Self-defending code re-obfuscates on load.** Neutralise the checker (or work on a saved copy) before transforming; otherwise every stage gets undone by the next page load.

## What not to do

- Do not chain transforms without a verification point — a 5-stage pipeline that changed one constant is unfalsifiable.
- Do not ask an LLM to "clean up" a file you have not verified against a known input/output pair.
- Do not treat control-flow flattening as something to hand-edit. That is exactly what the deobfuscator's CFF pass is for.
