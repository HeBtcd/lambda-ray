# lambda-ray

[English](README.md) / [简体中文](README.zh-CN.md)

Zero-execution static analyzer and policy gate ([`ray.js`](src/js/ray.js)) for TypeScript, JavaScript, C#, Rust, and C++ that reports nonlocal reads, writes, and calls by file, line, and column.

* Emits JSON fact graphs (`lambda-ray <file> --json`) without running target code; exits `0` on pass, `1` on gate violation, `2` on invalid input or missing analyzer
* Enforces `strict-sim` and `strict-sim-allowlist` gates ([`gate.js`](src/js/gate.js)) against mutable module/static state, side-effect calls, banned imports, and nesting limits, with custom `policy.json` overrides
* Verifies narrower `pure-fp-*` subsets across TS ([`pure-fp-ts.js`](src/js/pure-fp-ts.js)), C# Roslyn/IL ([`PureFpVerifier.cs`](src/csharp/LambdaRay.Observe/PureFpVerifier.cs)), Rust `syn`/`rustc` ([`pure_fp.rs`](src/rust/src/pure_fp.rs)), and C++20 libclang ([`pure_fp.py`](src/cpp/pure_fp.py))
* Ships a companion review skill at [`skills/lambda-ray/SKILL.md`](skills/lambda-ray/SKILL.md)

## Getting Started

Node.js 18+ runs JS/TS checks out of the box; full native build/tests also need .NET 10 SDK, Rust 1.85+, and Python 3 with [`requirements.txt`](src/cpp/requirements.txt):

```sh
npm ci
python -m pip install -r src/cpp/requirements.txt   # needed for C++ only
npm run build && npm test
```

Inspect a file or run a gate (JS/TS only needs `npm ci`):

```sh
printf 'let n = 0;\nexport function inc() { n += 1; }\n' > step.ts
node src/js/ray.js step.ts --json
node src/js/ray.js --gate strict-sim step.ts
```

JS/TS tests: `node --test tests/ts-cli.e2e.test.mjs tests/pure-fp-ts.e2e.test.mjs`. Policy fixtures: [`tests/gate.e2e.test.mjs`](tests/gate.e2e.test.mjs). [MIT](LICENSE).
