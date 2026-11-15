# lambda-ray

Mechanical observation of source code. Observers emit an event stream, readings project facts over it, `gate` turns findings into an exit code. Events record what physically happened; interpretation lives in readings and profiles. Never executes the target on the static path, so it is safe in pre-commit/CI.

## Use

```bash
cd ts && npm ci && cd ..
node ts/gate.mjs examples/sample.ts examples/profile.json   # -> BLOCKED, exit 1
node ts/gate.mjs examples/sample.cpp                        # cpp via tree-sitter
node ts/gate.mjs examples/Sample.cs                         # csharp via Roslyn
node ts/observe.mjs examples/sample.ts                      # raw evidence JSON
```

## Layout

- `schema/` — lambdaray.v1 event vocabulary and profile shape
- `ts/` — observer, readings (`readPurity`/`readContract`/`readDeps`), dynamic `check`, `gate` CLI
- `cpp/`, `csharp/` — same event vocabulary via tree-sitter-cpp and Roslyn
- `examples/` — observed inputs plus a sample blocking profile
- `skills/` — agent-facing doctrine (`functional-programming`)
