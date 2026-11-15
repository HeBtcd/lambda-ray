# lambda-ray

A harness for writing elegant functional code: shine a ray through the lambda, project what the events reveal. Source goes in, mechanical events come out (`observe`), readings project answers over the same event stream (`read`), and what static observation cannot prove falls to dynamic execution (`check`, upcoming). Events record what physically happened; interpretation lives in the readings. Purity is one reading, not the product.

## Layout

- `contracts/lambdaray.v1.schema.json` — the mechanical event vocabulary, evidence shape, and run profile (interpretation config)
- `ts/tools/observe.mjs` — observer: TS source file -> event stream (CLI prints evidence JSON)
- `ts/tools/read.mjs` — readings: `readPurity`, `readContract`, `readDeps` (facts, not scores)
- `ts/tools/check.mjs` — dynamic layer: runs the function, emits runtime events (`source: dynamic`) into the same stream: exec/diverge/mutated/threw
- `ts/tools/gate.mjs` — verdict layer: dispatches to the observer matching the file's language (ts in-process, cpp via `python`, csharp via `dotnet`), runs the readings a profile enables, exits 1 when a finding's aspect is on that reading's `block` list; no profile means advisory only. Static path only — it never executes the target, so it is safe in pre-commit/CI
- `csharp/LambdaRay.Observe/` — Roslyn observer for C#: methods, local functions and top-level statements -> the same event vocabulary; `this`/member bindings read as `module`, delegate params surface as unresolved:param
- `cpp/observe.py` — tree-sitter-cpp observer: lexical home resolution only; needs `pip install tree_sitter tree_sitter_cpp`
- `*/fixtures/` — observed source files for tests
- `tests/` — e2e: drives the real observer CLIs on fixtures, plus self-observation

## Verify

```bash
cd ts && npm ci
node tests/observe.test.mjs     # ts: events + readings + dynamic check + self-observation
node tests/lang.test.mjs        # cpp + csharp observers (builds the csproj; sets NUGET_PACKAGES itself)
```

## Rules

- Events are data. They describe what physically happened (a binding was read, a call could not be resolved); they never say "violation" or "impure". Interpretation lives in readings and profiles.
- "Unresolvable" is data too: an unresolved call target is a fact to narrow dynamically, never a silent pass.
- The observer is itself a function: `observe.mjs` fed to itself must emit clean mechanical events. The e2e covers this.
