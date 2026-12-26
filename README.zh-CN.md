# lambda-ray

[English](README.md) / [简体中文](README.zh-CN.md)

免执行静态分析与规则门禁工具（[`ray.js`](src/js/ray.js)），支持 TypeScript、JavaScript、C#、Rust 与 C++，按文件、行列号标出非局部读写和调用。

* 不运行目标代码即可输出 JSON 事实表（`lambda-ray <file> --json`）；通过退出 `0`，违规退出 `1`，参数或分析器异常退出 `2`
* `strict-sim` 与 `strict-sim-allowlist`（[`gate.js`](src/js/gate.js)）检查模块/静态变量写入、副作用调用、禁用导入与嵌套深度，支持 `policy.json` 覆盖
* `pure-fp-*` 分别用 TS 类型检查（[`pure-fp-ts.js`](src/js/pure-fp-ts.js)）、C# Roslyn/IL（[`PureFpVerifier.cs`](src/csharp/LambdaRay.Observe/PureFpVerifier.cs)）、Rust `syn`/`rustc`（[`pure_fp.rs`](src/rust/src/pure_fp.rs)）和 C++20 libclang（[`pure_fp.py`](src/cpp/pure_fp.py)）校验纯函数子集
* 附带代码审查助手技能 [`skills/lambda-ray/SKILL.md`](skills/lambda-ray/SKILL.md)

## 快速开始

JS/TS 检查只需 Node.js 18+；完整构建原生分析器需 .NET 10 SDK、Rust 1.85+，以及 Python 3 与 [`requirements.txt`](src/cpp/requirements.txt)：

```sh
npm ci
python -m pip install -r src/cpp/requirements.txt   # 仅 C++ 分析需要
npm run build && npm test
```

单文件分析与门禁检查示例（JS/TS 只需先跑 `npm ci`）：

```sh
printf 'let n = 0;\nexport function inc() { n += 1; }\n' > step.ts
node src/js/ray.js step.ts --json
node src/js/ray.js --gate strict-sim step.ts
```

只跑 JS/TS 测试：`node --test tests/ts-cli.e2e.test.mjs tests/pure-fp-ts.e2e.test.mjs`。规则用例见 [`tests/gate.e2e.test.mjs`](tests/gate.e2e.test.mjs)。[MIT](LICENSE)。
