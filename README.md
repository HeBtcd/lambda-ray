# lambda-ray

Point `gate` at a source file. It prints findings: each names the file and line, the expression, and what the code does there (reads a name it was not given, writes to an object it does not own, throws, loops without a bound). A profile says which findings block; the exit code follows. The static path never runs the file, so `gate` is safe in a pre-commit hook or CI.

## Run

```bash
cd src/ts && npm ci && cd ../..
node src/ts/gate.mjs fixtures/sample.ts fixtures/profile.json
```

```
  hidden: purity/hidden-input config
    at fixtures/sample.ts:9
  writer: purity/escaping-write xs.push
    at fixtures/sample.ts:12
  opaque: purity/unresolved-call cb (param)
    at fixtures/sample.ts:22
  partial: contract/indexed-access xs
    at fixtures/sample.ts:24
  deps/fan-in (base: 1)
  deps/unresolved-edges (1 call targets could not be resolved)
BLOCKED fixtures\sample.ts:
  hidden: purity/hidden-input config
    at fixtures/sample.ts:9
  writer: purity/escaping-write xs.push
    at fixtures/sample.ts:12
```

Point it at your own file the same way. `gate` picks the observer by extension: `.ts`/`.js`/`.mjs` in-process, `.cpp` through tree-sitter (`pip install -r src/cpp/requirements.txt`), `.cs` through Roslyn (.NET SDK; the first run builds it). With no profile, findings are advisory and the exit is 0. A profile lists the aspects that block:

```json
{ "readings": { "purity": { "block": ["hidden-input", "escaping-write"] } } }
```

## How it reads

Each observer turns a file into events: what was bound, read, called, thrown. Three readings project the same stream:

- `purity`: hidden-input, escaping-write, effect-call, nondeterminism, time-channel
- `contract`: throw-site, catch-site, indexed-access, unbounded-loop, runtime-failure
- `deps`: cycles, fan-in, unresolved edges

Events are plumbing; findings are the product. A call the observer cannot resolve is a fact to narrow with `check` (run the function, observe what happens), never a silent pass.

## Layout

- `schema/` — event vocabulary and profile shape
- `src/ts/` — the tool: `observe`, `read`, `check`, `gate` (Node)
- `src/cpp/`, `src/csharp/` — observer backends: tree-sitter-cpp, Roslyn
- `fixtures/` — inputs for the commands above; `sample.ts` is deliberately impure so the demo blocks
- `skills/lambda-ray/` — the doctrine these readings are drawn from
