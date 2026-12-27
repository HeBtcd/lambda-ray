# lambda-ray

[English](README.md) / [简体中文](README.zh-CN.md)

静态副作用分析与规则门禁工具（[`ray.js`](src/js/ray.js)）：支持 TypeScript、JavaScript、C#（Roslyn/IL）、Rust（`syn`/`rustc`）与 C++20（libclang）。

* 输出含文件/行/列定位的 JSON 事实图（`lambda-ray <file> --json`）；退出码 `0`（通过）、`1`（违规）、`2`（输入错误/分析器缺失）
* `strict-sim` 与 `strict-sim-allowlist`（[`gate.js`](src/js/gate.js)）：检测模块/静态变量写入、副作用调用、禁用导入与嵌套深度，支持 `policy.json`
* `pure-fp-*` 验证器：TS（[`pure-fp-ts.js`](src/js/pure-fp-ts.js)）、C# Roslyn/IL（[`PureFpVerifier.cs`](src/csharp/LambdaRay.Observe/PureFpVerifier.cs)）、Rust `syn`/`rustc`（[`pure_fp.rs`](src/rust/src/pure_fp.rs)）、C++20 libclang（[`pure_fp.py`](src/cpp/pure_fp.py)）
* 配套技能：[`skills/lambda-ray/SKILL.md`](skills/lambda-ray/SKILL.md)

## 快速开始

JS/TS 需 Node.js 18+；原生分析器需 .NET 10 SDK、Rust 1.85+、Python 3 与 [`requirements.txt`](src/cpp/requirements.txt)：

```sh
npm ci
python -m pip install -r src/cpp/requirements.txt   # 仅 C++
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
