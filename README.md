# lambda-ray

Zero-execution deterministic static code X-ray and architectural red-light gate for `.ts`/`.js`, `.cs`, `.cpp`, and `.rs`.

## Usage

### Observe (passive X-ray)

```bash
lambda-ray <file> [--json]
```

Extracts per-function effects (`reads`, `writes`, `calls`, `subscripts`, `throws`, `catches`, `loops`, `suspends`, `metrics`) alongside file-level `declarations`, `comments`, `imports`, `hazards`, and `syntaxKinds` across TS/JS, C#, C++, and Rust.

### Gate (architectural red-light enforcement)

```bash
lambda-ray --gate <profile|policy.json> [--json] <files...>
```

Exit codes:
- `0`: all files pass policy checks (`PASS <files...>` in text mode, `{ passed: true, ... }` in `--json` mode).
- `1`: one or more policy violations, formatted as `file:line:col [rule] message` (or `{ passed: false, profile, files, violations }` with `--json`).
- `2`: usage, missing file, unsupported extension, or policy load/parse error.

## Built-in Profiles

### `strict-sim`

```bash
lambda-ray --gate strict-sim path/to/rules.ts
```

Enforces deterministic, data-oriented simulation boundaries across TS/JS, C#, C++, and Rust:
- **Zero OOP / dynamic dispatch**: forbids `class` / `record` class (`noClasses`), inheritance (`noInheritance`), `virtual` / `abstract` / `override` (`noPolymorphism`), dynamic/opaque calls (`noDynamicCalls`).
- **Zero reflection / unsafe / eval / blackboards**: forbids `eval` / `new Function` / `with` (`noEval`), `Reflect` / `Proxy` / `System.Reflection` / `GetType` / `dynamic_cast` / `typeid` / `std::any` / `TypeId` (`noReflection`), `unsafe` / `fixed` / `stackalloc` / `reinterpret_cast` / `const_cast` / `goto` / Rust `unsafe` / raw pointers (`noUnsafe`), `Map` / `Record<*, any>` / `Dictionary<string, object|dynamic>` / `Hashtable` / `std::unordered_map<std::string, std::any>` / `GameplayTag` / `Blackboard` (`noDynamicBlackboards`).
- **Zero hidden state & side effects**: forbids `global`, `module` / mutable `static`, and `closure` writes (`noGlobalWrites`, `noModuleWrites`, `noClosureWrites`), coroutine/async `suspends` (`noSuspends`), and impure external calls/reads such as `Math.random`, `Date.now`, `performance.now`, `Random`, `DateTime.Now`, `std::rand`, `std::chrono::system_clock`, `println!`, console/stdout, FS, Net, and Env I/O (`noImpureCalls`).
- **Zero comments**: rejects `//` and `/* */` comments (`noComments`).
- **Forbidden stdlib/layer imports**: blocks I/O, network, process, reflection, threading, and engine imports (`forbiddenImports`).
- **Anti-bloat ceilings**: `maxFunctionLines: 120`, `maxBranches: 24`, `maxNesting: 6`, `maxFunctionsPerFile: 24`.

### `strict-sim-allowlist`

```bash
lambda-ray --gate strict-sim-allowlist path/to/rules.ts
```

Extends `strict-sim` with strict per-language **AST syntax allowlists** and **external call allowlists**:
- Any AST `syntaxKind` outside the language's minimal pure-value allowlist fails with `file:line:col [disallowed-syntax] ...` (catching novel bypass syntax such as TS `Proxy`/`function*`/`with`/`class`/`any`, C# `delegate`/`goto`/`event`/`record class`, C++ `goto`/`reinterpret_cast`/`thread_local`, Rust `unsafe`/`static mut`/`macro_rules!`/`dyn Trait`).
- Any `external` call outside `allowedExternalCalls` (deterministic math, value conversions, and pure collection/string primitives) fails with `file:line:col [disallowed-external-call] ...`.

### `pure-fp-cs`

```bash
lambda-ray --gate pure-fp-cs path/to/PureDomain.cs [Shell.cs...]
```

Enforces a closed, domain-Turing-complete **pure functional C# subset** via Roslyn `SemanticModel` / `IOperation` analysis paired with an in-memory **IL + metadata audit** (`System.Reflection.Metadata`) — with zero `.csproj` / assembly split constraints:
- **Purity + Library Taming**: allows only Pure Domain calls and an explicit Taming allowlist of deterministic pure BCL members (`System.Math`, `Immutable*`, `System.String`, `LambdaRay.PureFp.*`). Rejects impure BCL calls, mutable statics, static ctors, and unverified `Func<,>` arguments passed from Shell into Pure Domain HOFs.
- **Recursive Deep Immutability**: accepts primitives, `enum`, `readonly (record) struct`, `sealed record`, closed `abstract record`, `ImmutableArray<T>` / `ImmutableDictionary<K,V>` / `ImmutableHashSet<T>` / `ImmutableList<T>`, and pure `Func<...>`. Rejects `T[]`, `IEnumerable<T>`, `IReadOnlyList<T>`, `List<T>`, `Dictionary<K,V>`, `Span<T>`, `ReadOnlySpan<T>`, `ValueTuple`, `ref`/`out`, and shallow mutable fields/properties.
- **Strict Expression Orientation + Stack-Safe Turing Completeness**: forbids loops (`for`/`while`/`do`/`foreach`), `void`, `Action<>`, local variable reassignment, discarded expression statements, `goto`, `lock`, `try`/`catch`, `async`/`await`, and `yield`. Auto-injects the `LambdaRay.PureFp` prelude ([PureFp.cs](src/csharp/PureFp/PureFp.cs)) providing stack-safe `Pure.Loop` / `Pure.Unfold` / `Map` / `Filter` / `Fold` and closed Sum Types (`Option<T>`, `Step<TState, TResult>`, `UnfoldStep<TState, TItem>`).
- **ADTs & Closed Sum Types**: permits `abstract record` with explicit `private` constructor + `sealed record` variants and enforces exhaustive `switch` expressions (`CS8509` treated as violation), rejecting open OOP classes, interfaces, and virtual/override dispatch.
- **Mixed Mode without Assembly Splits**: annotate pure types/methods with `[PureDomain]` (or set `pureNamespaces` in `policy.json`) to coexist with imperative Shell code in the same project/file while checking cross-boundary `Func<,>` arguments at Shell → Pure call sites.

### `pure-fp-ts`

```bash
lambda-ray --gate pure-fp-ts path/to/types.ts path/to/rules.ts [Shell.ts...]
```

Enforces a closed pure functional TypeScript/JavaScript subset using the TypeScript compiler's real `TypeChecker` across all input files. It forbids impure ambient APIs, mutable bindings/containers/arrays, loops, `void` functions, reassignment, discarded expressions, classes/open polymorphism, non-exhaustive discriminated-union switches, suppression comments, and unsafe type erosion. The trusted prelude [prelude.ts](src/js/pure-fp/prelude.ts) provides `Pure.loop` / `Pure.unfold` and immutable collection combinators. Mixed projects can mark pure items with `/** @pureDomain */` or configure `purePaths`; Shell → Pure higher-order arguments are checked and escape hatches report `impure-delegate-arg`.

### `pure-fp-rs`

```bash
lambda-ray --gate pure-fp-rs path/to/types.rs path/to/rules.rs [shell.rs...]
```

Enforces a closed pure functional Rust subset with multi-file `syn` analysis plus a real `rustc` crate harness for type, borrow, and exhaustive-`match` validation. It forbids impure std paths/macros, `mut`/`&mut`/interior mutability/mutable statics, loops, unit-returning pure functions, discarded expressions, `async`/`unsafe`/`extern`, `dyn Trait` open polymorphism, and mutable containers. The trusted prelude [prelude.rs](src/rust/pure_fp/prelude.rs) provides `pure_loop` / `pure_unfold` and immutable `Vector` combinators while Rust's native `enum`/`match` supplies closed ADTs. Mixed crates can mark items with `#[doc = "lambda-ray:pure-domain"]`, or configure `pureModules`/`purePaths`; Shell → Pure callbacks are checked and report `impure-delegate-arg`.

### `pure-fp-cpp`

```bash
lambda-ray --gate pure-fp-cpp path/to/types.hpp path/to/rules.cpp [shell.cpp...]
```

Enforces a closed pure functional C++20 subset using libclang semantic cursors/types (`libclang==18.1.1`, installed from `src/cpp/requirements.txt`). It forbids impure system imports/calls, mutable globals, mutable fields/containers, raw pointers, non-const references, loops, `void` pure functions, assignment/increment, discarded expressions, classes/inheritance/virtual dispatch, and non-exhaustive closed-enum switches. The trusted header-only prelude [pure_fp.hpp](src/cpp/pure_fp/pure_fp.hpp) is dependency-free and provides deep-copy `purefp::Box`, `pure_loop` / `pure_unfold`, immutable `Vector`, and collection combinators. Mixed files can use `// lambda-ray:pure-domain` immediately before a pure declaration, or configure `pureNamespaces`/`purePaths`; Shell → Pure callbacks are checked and report `impure-delegate-arg`.

C++ semantics that libclang cannot resolve (including unavailable or incompatible host standard-library headers, user-defined templates/macros/operator overloads outside the closed subset) fail closed as compile or subset violations rather than being treated as verified pure code.

## Custom `policy.json` Format

A custom JSON policy can stand alone or extend a built-in profile such as `"extends": "strict-sim-allowlist"`, `"extends": "pure-fp-ts"`, `"extends": "pure-fp-rs"`, or `"extends": "pure-fp-cpp"`:

```json
{
  "extends": "strict-sim-allowlist",
  "noComments": true,
  "extraForbiddenImports": ["render", "../net/*"],
  "maxFunctionLines": 80,
  "maxBranches": 16,
  "maxNesting": 4,
  "maxFunctionsPerFile": 20,
  "noThrows": false,
  "noCatches": false,
  "noLoops": false
}
```

Available policy keys:
- Booleans: `noClasses`, `noInheritance`, `noPolymorphism`, `noReflection`, `noUnsafe`, `noEval`, `noDynamicBlackboards`, `noDynamicCalls`, `noGlobalWrites`, `noModuleWrites`, `noClosureWrites`, `noSuspends`, `noImpureCalls`, `noComments`, `noThrows`, `noCatches`, `noLoops`.
- Arrays / per-language maps: `forbiddenImports` (replaces base list when extending), `extraForbiddenImports` (appends to base `forbiddenImports`), `syntaxAllowlist` (`{ ts, csharp, cpp, rust }` or array), `allowedExternalCalls` (`{ ts, csharp, cpp, rust }` or array, supports exact strings or `/regex/`), `extraAllowedCalls` (pure-FP positive Library Taming extensions), `purePaths`, `pureNamespaces`, and `pureModules` (language-specific mixed-mode pure-domain scopes).
- Numbers: `maxFunctionLines`, `maxBranches`, `maxNesting`, `maxFunctionsPerFile`.

## Runtimes

- **TS/JS**: Node.js `>=18` (TypeScript compiler API)
- **C#**: .NET SDK (`LambdaRay.Observe`, Roslyn)
- **C++**: Python 3 + `pip install -r src/cpp/requirements.txt` (`tree-sitter-cpp` for observe mode; pinned binary `libclang` for `pure-fp-cpp`)
- **Rust**: Cargo/rustc (`src/rust`, observer mode and `pure-fp-rs` compile audit)
