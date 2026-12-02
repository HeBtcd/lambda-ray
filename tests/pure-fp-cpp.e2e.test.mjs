import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..');
const CLI = resolve(REPO_ROOT, 'src/js/ray.js');

const tmpRoot = mkdtempSync(join(tmpdir(), 'lambda-ray-purefp-cpp-e2e-'));
let seq = 0;
after(() => rmSync(tmpRoot, { recursive: true, force: true }));

function makeCaseDir(name) {
  seq += 1;
  const dir = join(tmpRoot, `${String(seq).padStart(3, '0')}-${name}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
function writeFile(dir, relPath, content) {
  const full = join(dir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content.replace(/^\n/, '').replace(/\r\n/g, '\n'), 'utf8');
  return full;
}
function runCli(args, cwd = tmpRoot) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
function runGate(files, policy = 'pure-fp-cpp', cwd = tmpRoot) {
  const list = Array.isArray(files) ? files : [files];
  const res = runCli(['--gate', policy, '--json', ...list], cwd);
  const parsed = res.stdout.trim() ? JSON.parse(res.stdout) : null;
  return { status: res.status, stderr: res.stderr, report: parsed };
}
function assertRejectedWith(dir, filename, code, expectedRule, policy = 'pure-fp-cpp') {
  const f = writeFile(dir, filename, code);
  const { status, stderr, report } = runGate([f], policy, dir);
  assert.equal(status, 1, `expected FAIL for ${filename}, got ${status}\nstderr=${stderr}\n${JSON.stringify(report, null, 2)}`);
  const rules = new Set((report?.violations ?? []).map((v) => v.rule));
  assert.ok(rules.has(expectedRule), `expected ${expectedRule}, got [${[...rules].join(', ')}]\n${JSON.stringify(report?.violations, null, 2)}`);
  return report;
}

function findCppCompiler() {
  for (const cmd of ['c++', 'g++', 'clang++']) {
    const res = spawnSync(cmd, ['--version'], { encoding: 'utf8', stdio: 'ignore' });
    if (!res.error && res.status === 0) return { kind: 'gcc', cmd };
  }
  if (process.platform === 'win32') {
    const programFiles = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
    for (const base of programFiles) {
      const root = join(base, 'Microsoft Visual Studio');
      if (!existsSync(root)) continue;
      for (const version of readdirSync(root, { withFileTypes: true })) {
        if (!version.isDirectory()) continue;
        const versionDir = join(root, version.name);
        for (const edition of readdirSync(versionDir, { withFileTypes: true })) {
          if (!edition.isDirectory()) continue;
          const vcvars = join(versionDir, edition.name, 'VC/Auxiliary/Build/vcvars64.bat');
          if (existsSync(vcvars)) return { kind: 'msvc', vcvars };
        }
      }
    }
  }
  return null;
}

const CPP_COMPILER = findCppCompiler();

const TYPES = `#pragma once
#include "pure_fp.hpp"
enum class ExprKind { Lit, Add };
struct Expr {
  const ExprKind kind;
  const int value;
  const purefp::Box<Expr> left;
  const purefp::Box<Expr> right;
};
struct SumState { const int remaining; const int acc; };
`;
const RULES = `#include "types.hpp"
int eval(const Expr& e) {
  switch (e.kind) {
    case ExprKind::Lit: return e.value;
    case ExprKind::Add: return eval(e.left.get()) + eval(e.right.get());
  }
}
int sum_up_to(int n) {
  return purefp::pure_loop<SumState,int>(SumState{n, 0}, [](const SumState& s) {
    return s.remaining <= 0
      ? purefp::done_step<SumState,int>(s, s.acc)
      : purefp::continue_step<SumState,int>(SumState{s.remaining - 1, s.acc + s.remaining}, 0);
  });
}
purefp::Vector<int> countdown(int start) {
  return purefp::pure_unfold<int,int>(start, [](const int& cur) {
    return cur <= 0 ? purefp::stop_step<int,int>(0, 0) : purefp::emit_step<int,int>(cur, cur - 1);
  });
}
int pipeline() {
  const auto xs = purefp::pure_range(0, 4);
  const auto ys = purefp::pure_map(xs, [](int x) { return x * 2; });
  const auto zs = purefp::pure_filter(ys, [](int x) { return x % 4 == 0; });
  return purefp::pure_fold(zs, 0, [](int acc, int x) { return acc + x; });
}
`;

describe('pure-fp-cpp closed C++ functional subset gate', () => {
  it('lists pure-fp-cpp in --gate --help', () => {
    const res = runCli(['--gate', '--help']);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /pure-fp-cpp/);
  });

  it('passes clean multi-file closed ADT + exhaustive switch + pure_loop/unfold/combinators', () => {
    const dir = makeCaseDir('clean-multi-file');
    const types = writeFile(dir, 'types.hpp', TYPES);
    const rules = writeFile(dir, 'rules.cpp', RULES);
    const { status, stderr, report } = runGate([types, rules], 'pure-fp-cpp', dir);
    assert.equal(status, 0, `expected PASS\nstderr=${stderr}\n${JSON.stringify(report, null, 2)}`);
    assert.equal(report.passed, true);
    assert.equal(report.clangChecked, true);
  });

  it('compiles and runs constructible recursive ADTs plus vectors beyond the old 1024-element cap', { skip: CPP_COMPILER ? false : 'no C++ compiler available' }, () => {
    const dir = makeCaseDir('runtime-exec');
    writeFile(dir, 'types.hpp', TYPES);
    writeFile(dir, 'rules.cpp', RULES);
    const main = writeFile(dir, 'main.cpp', `extern "C" int puts(const char*);
#include "types.hpp"
int eval(const Expr& e);
int sum_up_to(int n);
int pipeline();
int main() {
  const Expr lit19{ExprKind::Lit, 19, purefp::Box<Expr>(), purefp::Box<Expr>()};
  const Expr lit23{ExprKind::Lit, 23, purefp::Box<Expr>(), purefp::Box<Expr>()};
  const Expr tree{ExprKind::Add, 0, purefp::Box<Expr>(lit19), purefp::Box<Expr>(lit23)};
  const auto big = purefp::pure_range(0, 2000);
  const bool ok = eval(tree) == 42 && sum_up_to(10000) == 50005000 && pipeline() == 4 && big.size() == 2000 && big.at(1999) == 1999;
  puts(ok ? "ok" : "bad");
  return ok ? 0 : 1;
}
`);
    const exe = join(dir, process.platform === 'win32' ? 'run.exe' : 'run');
    let compile;
    if (CPP_COMPILER.kind === 'msvc') {
      const batch = join(dir, 'compile.bat');
      writeFileSync(
        batch,
        `@echo off\r\ncall "${CPP_COMPILER.vcvars}" >nul\r\ncl /nologo /std:c++20 /EHsc "${main}" "${join(dir, 'rules.cpp')}" /I"${resolve(REPO_ROOT, 'src/cpp/pure_fp')}" /Fe"${exe}"\r\n`,
        'utf8',
      );
      compile = spawnSync('cmd.exe', ['/c', batch], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    } else {
      compile = spawnSync(
        CPP_COMPILER.cmd,
        ['-std=c++20', main, join(dir, 'rules.cpp'), '-I', resolve(REPO_ROOT, 'src/cpp/pure_fp'), '-o', exe],
        { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
    }
    assert.equal(compile.status, 0, compile.stderr + compile.stdout);
    const run = spawnSync(exe, [], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.equal(run.stdout.trim(), 'ok');
  });

  it('supports a documented pure-domain marker plus imperative Shell in the same file', () => {
    const dir = makeCaseDir('mixed-mode');
    const mixed = writeFile(dir, 'mixed.cpp', `#include "pure_fp.hpp"
// lambda-ray:pure-domain
int double_it(int x) { return x * 2; }

int shell_run() {
  int total = 0;
  for (int i = 0; i < 3; ++i) { total += i; }
  const auto xs = purefp::pure_range(0, 3);
  const auto ys = purefp::pure_map(xs, double_it);
  const auto zs = purefp::pure_map(xs, [](int x) { return x + 10; });
  return ys.size() + zs.size() + total;
}
`);
    const { status, stderr, report } = runGate([mixed], 'pure-fp-cpp', dir);
    assert.equal(status, 0, `expected mixed PASS\nstderr=${stderr}\n${JSON.stringify(report, null, 2)}`);
  });

  it('supports custom policy extends + extraAllowedCalls + noComments + purePaths', () => {
    const dir = makeCaseDir('custom-policy');
    const policy = writeFile(dir, 'policy.json', JSON.stringify({
      extends: 'pure-fp-cpp',
      noComments: true,
      purePaths: ['pure.cpp'],
      extraAllowedCalls: ['/^__builtin_abs$/'],
    }));
    const pure = writeFile(dir, 'pure.cpp', 'int f(int x) { return __builtin_abs(x); }\n');
    const shell = writeFile(dir, 'shell.cpp', `// shell comments and loops are outside the pure domain
int shell() {
  int total = 0;
  for (int i = 0; i < 2; ++i) { total += i; }
  return total;
}
`);
    const good = runGate([pure, shell], policy, dir);
    assert.equal(good.status, 0, JSON.stringify(good.report, null, 2));

    writeFile(dir, 'pure.cpp', '// pure comments are rejected\nint f(int x) { return x + 1; }\n');
    const bad = runGate([pure, shell], policy, dir);
    assert.equal(bad.status, 1);
    assert.ok(bad.report.violations.some((v) => v.rule === 'no-comments'));
  });

  it('rejects purity violations: system IO/time/random imports and mutable global reads', () => {
    const dir = makeCaseDir('purity-violations');
    assertRejectedWith(dir, 'io.cpp', '#include <iostream>\nint f() { return 1; }', 'disallowed-import');
    assertRejectedWith(dir, 'time.cpp', '#include <ctime>\nint f() { return 1; }', 'disallowed-import');
    assertRejectedWith(dir, 'random.cpp', '#include <random>\nint f() { return 1; }', 'disallowed-import');
    assertRejectedWith(dir, 'global.cpp', 'int g = 0;\nint f() { return g; }', 'impure-read');
  });

  it('rejects mutable fields, containers, pointers, non-const references, assignment and mutation', () => {
    const dir = makeCaseDir('immutability-violations');
    assertRejectedWith(dir, 'field.cpp', 'struct A { int x; };\nint f() { return 1; }', 'no-mutable-member');
    assertRejectedWith(dir, 'vector.cpp', '#include <vector>\nint f(const std::vector<int>& xs) { return 0; }', 'disallowed-type');
    assertRejectedWith(dir, 'ptr.cpp', 'int f(int* x) { return *x; }', 'disallowed-type');
    assertRejectedWith(dir, 'refmut.cpp', 'int f(int& x) { return x; }', 'no-ref-mutation');
    assertRejectedWith(dir, 'assign.cpp', 'int f(int n) { int x = n; x = n + 1; return x; }', 'no-mutation');
  });

  it('rejects loops, void functions, reassignment, discarded expressions, and exceptions', () => {
    const dir = makeCaseDir('expression-violations');
    assertRejectedWith(dir, 'while.cpp', 'int f(int n) { int x = n; while (x > 0) { x -= 1; } return x; }', 'no-loops');
    assertRejectedWith(dir, 'for.cpp', 'int f(int n) { int x = 0; for (int i = 0; i < n; ++i) { x += i; } return x; }', 'no-loops');
    assertRejectedWith(dir, 'void.cpp', 'void f(int n) { }', 'no-void');
    assertRejectedWith(dir, 'discard.cpp', 'int g(int x) { return x; }\nint f(int n) { g(n); return n; }', 'no-discarded-expression');
    assertRejectedWith(dir, 'try.cpp', 'int f(int n) { try { return n; } catch (...) { return 0; } }', 'no-catch');
  });

  it('rejects classes, inheritance, virtual dispatch, and non-exhaustive closed-enum switches', () => {
    const dir = makeCaseDir('adt-violations');
    assertRejectedWith(dir, 'class.cpp', 'class A { public: int x; };\nint f() { return 1; }', 'no-classes');
    assertRejectedWith(dir, 'inherit.cpp', 'struct A {};\nstruct B : A {};\nint f() { return 1; }', 'open-inheritance');
    assertRejectedWith(dir, 'virtual.cpp', 'struct A { virtual int f() const; };\nint f() { return 1; }', 'no-polymorphism');
    assertRejectedWith(dir, 'nonexhaustive.cpp', 'enum class E { A, B };\nint f(const E& e) { switch (e) { case E::A: return 1; } }', 'non-exhaustive-switch');
  });

  it('rejects shell-to-pure higher-order escape hatches as impure-delegate-arg', () => {
    const dir = makeCaseDir('cross-boundary');
    const base = `#include "pure_fp.hpp"
// lambda-ray:pure-domain
int double_it(int x) { return x * 2; }

`;
    const cases = [
      ['capture.cpp', `${base}int shell_run() {
  int total = 0;
  const auto xs = purefp::pure_range(0, 3);
  const auto ys = purefp::pure_map(xs, [total](int x) { return x + total; });
  return ys.size() + total;
}
`],
      ['effect.cpp', `${base}int shell_run() {
  const auto xs = purefp::pure_range(0, 3);
  const auto ys = purefp::pure_map(xs, [](int x) { int y = x; y += 1; return y; });
  return ys.size();
}
`],
      ['opaque.cpp', `${base}int shell_run() {
  const auto xs = purefp::pure_range(0, 3);
  auto f = [](int x) { return x + 1; };
  const auto ys = purefp::pure_map(xs, f);
  return ys.size();
}
`],
    ];
    for (const [name, src] of cases) {
      assertRejectedWith(dir, name, src, 'impure-delegate-arg');
    }
  });

  it('rejects local static state, pointer/reference returns, and const_cast', () => {
    const dir = makeCaseDir('reported-purity-regressions');
    assertRejectedWith(dir, 'local_static.cpp', 'int f(int x) { static int c = 0; return x + c; }', 'no-mutable-static');
    assertRejectedWith(dir, 'return_ptr.cpp', 'int* f() { return nullptr; }', 'disallowed-type');
    assertRejectedWith(dir, 'return_ref.cpp', 'int g = 0; const int& f() { return g; }', 'disallowed-type');
    assertRejectedWith(dir, 'const_cast.cpp', 'int f(const int& x) { return const_cast<int&>(x); }', 'no-mutation');
    assertRejectedWith(dir, 'reinterpret_cast.cpp', 'int f(const int& x) { return reinterpret_cast<const int&>(x); }', 'no-mutation');
    assertRejectedWith(dir, 'cstyle_ref_cast.cpp', 'int f(const int& x) { return (int&)x; }', 'no-mutation');

    const numericCast = writeFile(dir, 'cstyle_numeric.cpp', 'int f(double x) { return (int)x; }\n');
    const good = runGate([numericCast], 'pure-fp-cpp', dir);
    assert.equal(good.status, 0, JSON.stringify(good.report, null, 2));
  });

  it('checks implicit lambda captures and user-defined pure higher-order functions', () => {
    const dir = makeCaseDir('reported-hof-regressions');
    assertRejectedWith(
      dir,
      'implicit_capture.cpp',
      `#include "pure_fp.hpp"
int f() { int m = 1; const auto xs = purefp::pure_range(0, 2); const auto ys = purefp::pure_map(xs, [&](int x) { return x + m; }); return ys.size(); }
`,
      'impure-delegate-arg',
    );
    assertRejectedWith(
      dir,
      'user_hof_impure.cpp',
      `// lambda-ray:pure-domain
int transform(int x, int (*f)(int)) { return f(x); }
int impure(int x) { static int c = 0; return x + c; }
int shell() { return transform(1, impure); }
`,
      'impure-delegate-arg',
    );

    const good = writeFile(
      dir,
      'user_hof_good.cpp',
      `// lambda-ray:pure-domain
int transform(int x, int (*f)(int)) { return f(x); }
int pureid(int x) { return x; }
int shell() { return transform(1, pureid); }
`,
    );
    const goodRes = runGate([good], 'pure-fp-cpp', dir);
    assert.equal(goodRes.status, 0, JSON.stringify(goodRes.report, null, 2));
  });

  it('scans block comments lexically and enforces function metrics', () => {
    const dir = makeCaseDir('comments-and-metrics');
    const commentPolicy = writeFile(
      dir,
      'comments.json',
      JSON.stringify({ extends: 'pure-fp-cpp', noComments: true, purePaths: ['pure.cpp'] }),
    );
    const pure = writeFile(dir, 'pure.cpp', 'int f() { return "https://example.com"[0]; }\n');
    const good = runGate([pure], commentPolicy, dir);
    assert.equal(good.status, 0, JSON.stringify(good.report, null, 2));

    writeFile(dir, 'pure.cpp', 'int f() { return 1; }\n/* block comment */\n');
    const bad = runGate([pure], commentPolicy, dir);
    assert.equal(bad.status, 1);
    assert.ok(bad.report.violations.some((v) => v.rule === 'no-comments'));

    const metricsPolicy = writeFile(
      dir,
      'metrics.json',
      JSON.stringify({ extends: 'pure-fp-cpp', maxFunctionLines: 2, maxBranches: 1, maxNesting: 1, maxFunctionsPerFile: 1 }),
    );
    const metricsFile = writeFile(dir, 'metrics.cpp', `int a(int x) {
  if (x > 0) { if (x > 1) { return 2; } return 1; }
  return 0;
}
int b(int x) { return x; }
`);
    const metrics = runGate([metricsFile], metricsPolicy, dir);
    assert.equal(metrics.status, 1);
    const rules = new Set(metrics.report.violations.map((v) => v.rule));
    for (const rule of ['max-function-lines', 'max-branches', 'max-nesting', 'max-functions-per-file']) {
      assert.ok(rules.has(rule), `missing ${rule}; got ${[...rules].join(', ')}`);
    }
  });

  it('returns exit 2 for missing files and non-C++ inputs', () => {
    const dir = makeCaseDir('usage-errors');
    const missing = runCli(['--gate', 'pure-fp-cpp', join(dir, 'missing.cpp')], dir);
    assert.equal(missing.status, 2);
    const txt = writeFile(dir, 'x.txt', 'hello');
    const wrong = runCli(['--gate', 'pure-fp-cpp', txt], dir);
    assert.equal(wrong.status, 2);
  });
});
