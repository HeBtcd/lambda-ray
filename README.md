# lambda-ray

[English](README.md) / [简体中文](README.zh-CN.md)

Static side-effect analyzer and policy gate ([`ray.js`](src/js/ray.js)) for TypeScript, JavaScript, C# (Roslyn/IL), Rust (`syn`/`rustc`), and C++20 (libclang).

* Outputs JSON fact graphs (`lambda-ray <file> --json`) with file/line/column locations; exit codes `0` (pass), `1` (policy violation), `2` (invalid input / missing analyzer)
* `strict-sim` and `strict-sim-allowlist` ([`gate.js`](src/js/gate.js)): checks module/static writes, side-effect calls, banned imports, nesting depth, and `policy.json` overrides
* `pure-fp-*` verifiers: TS ([`pure-fp-ts.js`](src/js/pure-fp-ts.js)), C# Roslyn/IL ([`PureFpVerifier.cs`](src/csharp/LambdaRay.Observe/PureFpVerifier.cs)), Rust `syn`/`rustc` ([`pure_fp.rs`](src/rust/src/pure_fp.rs)), C++20 libclang ([`pure_fp.py`](src/cpp/pure_fp.py))
* Companion skill: [`skills/lambda-ray/SKILL.md`](skills/lambda-ray/SKILL.md)

## Getting Started

Node.js 18+ (JS/TS); native analyzers require .NET 10 SDK, Rust 1.85+, Python 3 + [`requirements.txt`](src/cpp/requirements.txt):

```sh
npm ci
python -m pip install -r src/cpp/requirements.txt   # C++ only
npm run build && npm test
```

```sh
printf 'let n = 0;
export function inc() { n += 1; }
' > step.ts
node src/js/ray.js step.ts --json
node src/js/ray.js --gate strict-sim step.ts
```

`node --test tests/ts-cli.e2e.test.mjs tests/pure-fp-ts.e2e.test.mjs` · [`tests/gate.e2e.test.mjs`](tests/gate.e2e.test.mjs) · [MIT](LICENSE)
