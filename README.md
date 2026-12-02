# lambda-ray

Zero-execution deterministic static code X-ray (`observe`) and architectural red-light policy gate CLI (`strict-sim`, `strict-sim-allowlist`, `pure-fp-cs`, `pure-fp-ts`, `pure-fp-rs`, `pure-fp-cpp`) for TypeScript/JavaScript, C#, C++20, and Rust.

## CLI

```sh
lambda-ray <file> [--json]
lambda-ray --gate <profile|policy.json> [--json] <files...>
```

- Exit `0`: observed cleanly or gate passed (`PASS <files...>` / `{ passed: true }`).
- Exit `1`: policy violation formatted as `file:line:col [rule] message`.
- Exit `2`: usage, missing file/binary, unsupported extension, or parse/policy error.

## Profiles

| Profile | Languages | Enforcement |
|---|---|---|
| `strict-sim` | TS/JS, C#, C++, Rust | Forbids OOP classes, inheritance, polymorphism, reflection, `unsafe`, `eval`, dynamic blackboards, global/module/closure writes, suspends, impure calls, comments, and complexity bloat (`noDynamicCalls` rejects `dynamic` everywhere and `opaque` calls in type-checked `ts`, while syntactic `cpp`/`rust`/single-file `csharp` emit `opaque` for unresolved method calls) |
| `strict-sim-allowlist` | TS/JS, C#, C++, Rust | Adds per-language AST `syntaxKinds` and `allowedExternalCalls` allowlists |
| `pure-fp-cs` | C# (`[PureDomain]` / `pureNamespaces`) | Roslyn `SemanticModel`/`IOperation` + IL audit (`PureFp.cs` prelude) |
| `pure-fp-ts` | TS/JS (`@pureDomain` / `purePaths`) | TypeScript `TypeChecker` purity, deep immutability, exhaustive union checks (`prelude.ts`) |
| `pure-fp-rs` | Rust (`#[doc = "lambda-ray:pure-domain"]`) | `syn` + `rustc` type/borrow/exhaustiveness audit (`prelude.rs`) |
| `pure-fp-cpp` | C++20 (`// lambda-ray:pure-domain`) | `libclang` semantic purity/immutability/exhaustiveness audit (`pure_fp.hpp`) |

Custom `policy.json` may set `"extends"` and override booleans (`noComments`, `noLoops`, ...), ceilings (`maxFunctionLines`, `maxBranches`, `maxNesting`, `maxFunctionsPerFile`), or arrays (`extraForbiddenImports`, `extraAllowedCalls`, `purePaths`, `pureNamespaces`, `pureModules`).

## Architecture status

`lambda-ray` is an experimental internal engineering gate, not a finished unified compiler product. The TypeScript, C++, C#, and Rust observers emit similarly shaped JSON facts, but they are four independent monolithic frontends rather than one typed shared IR with compiler-style nanopasses. `strict-sim` additionally uses regex/name tables for some impurity decisions, so its output is deterministic evidence for review rather than a proof of purity or a cross-language correctness guarantee.

## Build & Host Requirements

Requires Node.js `>=18`, .NET 10 SDK (`LambdaRay.Observe`, Roslyn), Rust/Cargo `>=1.85`, and Python 3 (`pip install -r src/cpp/requirements.txt` for `tree-sitter-cpp` and `libclang==18.1.1`).

```sh
npm install
npm run build
npm test
```
