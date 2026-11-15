# AGENTS.md

`lambda-ray` is a zero-execution static code gate for `.ts`/`.js`, `.cpp`, and `.cs` files.

## Commands

- Run gate: `node src/js/gate.js <file> [profile.json] [--json]`
- CLI help (lists readings & aspects): `node src/js/gate.js --help`
- Quick checks:
  - JS/TS: `node src/js/gate.js src/js/read.js --json`
  - C++: `python -m py_compile src/cpp/observe.py`
  - C#: `dotnet build src/csharp/LambdaRay.Observe/LambdaRay.Observe.csproj`

## Layout

- `src/js/` — CLI (`gate.js`), TS/JS observer (`observe.js`), readings (`read.js`)
- `src/cpp/` — C++ observer (`observe.py`, requires `tree-sitter-cpp`)
- `src/csharp/` — C# observer (`LambdaRay.Observe`, requires .NET SDK)
- `skills/lambda-ray/` — Functional design skill (`SKILL.md`)
- `.claude-plugin/plugin.json` — Claude Code plugin manifest
