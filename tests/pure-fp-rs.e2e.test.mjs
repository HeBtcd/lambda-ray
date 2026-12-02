import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..');
const CLI = resolve(REPO_ROOT, 'src/js/ray.js');
const PRELUDE = resolve(REPO_ROOT, 'src/rust/pure_fp/prelude.rs');

const tmpRoot = mkdtempSync(join(tmpdir(), 'lambda-ray-purefp-rs-e2e-'));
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
function runGate(files, policy = 'pure-fp-rs', cwd = tmpRoot) {
  const list = Array.isArray(files) ? files : [files];
  const res = runCli(['--gate', policy, '--json', ...list], cwd);
  const parsed = res.stdout.trim() ? JSON.parse(res.stdout) : null;
  return { status: res.status, stderr: res.stderr, report: parsed };
}
function assertRejectedWith(dir, filename, code, expectedRule, policy = 'pure-fp-rs') {
  const f = writeFile(dir, filename, code);
  const { status, stderr, report } = runGate([f], policy, dir);
  assert.equal(status, 1, `expected FAIL for ${filename}, got ${status}\nstderr=${stderr}\n${JSON.stringify(report, null, 2)}`);
  const rules = new Set((report?.violations ?? []).map((v) => v.rule));
  assert.ok(rules.has(expectedRule), `expected ${expectedRule}, got [${[...rules].join(', ')}]\n${JSON.stringify(report?.violations, null, 2)}`);
  return report;
}

const TYPES = `#[derive(Clone)]
pub enum Expr { Lit(i64), Add(Box<Expr>, Box<Expr>) }
#[derive(Clone)]
pub struct SumState { pub remaining: i64, pub acc: i64 }
`;
const RULES = `use crate::pure_fp::{pure_filter, pure_loop, pure_map, pure_range, pure_unfold, pure_vector, Step, UnfoldStep, Vector};
use crate::types::{Expr, SumState};

pub fn eval(expr: &Expr) -> i64 {
    match expr {
        Expr::Lit(v) => *v,
        Expr::Add(left, right) => eval(left) + eval(right),
    }
}

pub fn sum_up_to(n: i64) -> i64 {
    pure_loop(SumState { remaining: n, acc: 0 }, |s| {
        if s.remaining <= 0 {
            Step::Done(s.acc)
        } else {
            Step::Continue(SumState { remaining: s.remaining - 1, acc: s.acc + s.remaining })
        }
    })
}

pub fn countdown(start: i64) -> Vector<i64> {
    pure_unfold(start, |cur| {
        if cur <= 0 { UnfoldStep::Stop } else { UnfoldStep::Emit(cur, cur - 1) }
    })
}

pub fn pipeline() -> i64 {
    let xs = pure_vector(vec![1, 2, 3]);
    let ys = pure_map(&xs, |x| x * 2);
    let zs = pure_filter(&ys, |x| x % 4 == 0);
    pure_range(0, 1).len() as i64 + zs.len() as i64
}
`;

describe('pure-fp-rs closed Rust functional subset gate', () => {
  it('lists pure-fp-rs in --gate --help', () => {
    const res = runCli(['--gate', '--help']);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /pure-fp-rs/);
  });

  it('passes clean multi-file closed ADT + exhaustive match + pure_loop/unfold/combinators', () => {
    const dir = makeCaseDir('clean-multi-file');
    const types = writeFile(dir, 'types.rs', TYPES);
    const rules = writeFile(dir, 'rules.rs', RULES);
    const { status, stderr, report } = runGate([types, rules], 'pure-fp-rs', dir);
    assert.equal(status, 0, `expected PASS\nstderr=${stderr}\n${JSON.stringify(report, null, 2)}`);
    assert.equal(report.passed, true);
    assert.equal(report.rustcChecked, true);
  });

  it('compiles and runs accepted ADT + 100,000 pure_loop iterations without stack overflow', () => {
    const dir = makeCaseDir('runtime-exec');
    const types = writeFile(dir, 'types.rs', TYPES);
    const rules = writeFile(dir, 'rules.rs', RULES);
    const gate = runGate([types, rules], 'pure-fp-rs', dir);
    assert.equal(gate.status, 0, JSON.stringify(gate.report, null, 2));

    copyFileSync(PRELUDE, join(dir, 'pure_fp.rs'));
    writeFile(dir, 'main.rs', `mod pure_fp;
mod types;
mod rules;
use rules::{eval, pipeline, sum_up_to};
use types::Expr;
fn main() {
    let tree = Expr::Add(Box::new(Expr::Lit(19)), Box::new(Expr::Lit(23)));
    println!("{}|{}|{}", eval(&tree), sum_up_to(100000), pipeline());
}
`);
    const exe = join(dir, process.platform === 'win32' ? 'run.exe' : 'run');
    const compile = spawnSync('rustc', ['--edition=2021', join(dir, 'main.rs'), '-o', exe], { cwd: dir, encoding: 'utf8' });
    assert.equal(compile.status, 0, compile.stderr);
    const run = spawnSync(exe, [], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.equal(run.stdout.trim().split(/\r?\n/).at(-1), '42|5000050000|2');
  });

  it('supports documented pure-domain markers plus imperative Shell in one crate/file set', () => {
    const dir = makeCaseDir('mixed-mode');
    const mixed = writeFile(dir, 'mixed.rs', `use crate::pure_fp::{pure_map, pure_vector, Vector};

#[doc = "lambda-ray:pure-domain"]
pub fn transform(xs: &Vector<i64>, f: impl Fn(&i64) -> i64) -> Vector<i64> {
    pure_map(xs, f)
}

pub fn double(x: &i64) -> i64 {
    *x * 2
}

pub fn shell_run() -> i64 {
    let mut log = Vec::new();
    for i in 0..3 {
        log.push(i);
    }
    let input = pure_vector(vec![1, 2, 3]);
    let a = transform(&input, double);
    let b = transform(&a, |x| *x + 10);
    println!("{} {}", log.len(), b.len());
    b.len() as i64
}
`);
    const { status, stderr, report } = runGate([mixed], 'pure-fp-rs', dir);
    assert.equal(status, 0, `expected mixed PASS\nstderr=${stderr}\n${JSON.stringify(report, null, 2)}`);
  });

  it('supports custom policy extends + extraAllowedCalls + noComments + purePaths', () => {
    const dir = makeCaseDir('custom-policy');
    const policy = writeFile(dir, 'policy.json', JSON.stringify({
      extends: 'pure-fp-rs',
      noComments: true,
      purePaths: ['pure.rs'],
      extraAllowedCalls: ['/^core::mem::size_of$/'],
    }));
    const pure = writeFile(dir, 'pure.rs', `pub fn word_size() -> usize {
    core::mem::size_of::<i64>()
}
`);
    const shell = writeFile(dir, 'shell.rs', `// shell comments and loops are outside the pure domain
pub fn shell() {
    for i in 0..2 { println!("{}", i); }
}
`);
    const good = runGate([pure, shell], policy, dir);
    assert.equal(good.status, 0, JSON.stringify(good.report, null, 2));

    writeFile(dir, 'pure.rs', `// pure comments are rejected
pub fn f(x: i64) -> i64 { x + 1 }
`);
    const bad = runGate([pure, shell], policy, dir);
    assert.equal(bad.status, 1);
    assert.ok(bad.report.violations.some((v) => v.rule === 'no-comments'));
  });

  it('scans comments lexically without confusing string URLs for comments', () => {
    const dir = makeCaseDir('lexical-comments');
    const policy = writeFile(
      dir,
      'policy.json',
      JSON.stringify({ extends: 'pure-fp-rs', noComments: true, purePaths: ['pure.rs'] }),
    );
    const pure = writeFile(
      dir,
      'pure.rs',
      `pub fn url() -> &'static str { "https://example.com" }
pub fn raw() -> &'static str { r"https://example.com//not-a-comment" }
pub fn hash_raw() -> &'static str { r#"https://example.com/*nor*/this"# }
pub fn ch() -> char { '/' }
pub fn escaped() -> &'static str { "quote: \\" still string // nope" }
pub fn lifetime<'a>(x: &'a i64) -> &'a i64 { x }
`,
    );
    const good = runGate([pure], policy, dir);
    assert.equal(good.status, 0, JSON.stringify(good.report, null, 2));

    writeFile(dir, 'pure.rs', 'pub fn f(x: i64) -> i64 { x } /* trailing block */\n');
    const bad = runGate([pure], policy, dir);
    assert.equal(bad.status, 1);
    assert.ok(bad.report.violations.some((v) => v.rule === 'no-comments'));
  });

  it('rejects purity violations: IO, time/process/env, mutable static and interior mutability', () => {
    const dir = makeCaseDir('purity-violations');
    assertRejectedWith(dir, 'print.rs', 'pub fn f(x: i64) -> i64 { println!("{}", x); x }', 'disallowed-call');
    assertRejectedWith(dir, 'env.rs', 'use std::env;\npub fn f() -> i64 { 0 }', 'disallowed-import');
    assertRejectedWith(dir, 'staticmut.rs', 'static mut X: i64 = 0;\npub fn f() -> i64 { unsafe { X } }', 'no-mutable-static');
    assertRejectedWith(dir, 'cell.rs', 'use std::cell::Cell;\npub fn f(x: Cell<i64>) -> i64 { 0 }', 'disallowed-type');
  });

  it('rejects mutable containers, &mut, mutation, and shallow mutability escape hatches', () => {
    const dir = makeCaseDir('immutability-violations');
    assertRejectedWith(dir, 'vec.rs', 'pub fn f(x: Vec<i64>) -> i64 { 0 }', 'disallowed-type');
    assertRejectedWith(dir, 'refmut.rs', 'pub fn f(x: &mut i64) -> i64 { *x }', 'no-ref-mutation');
    assertRejectedWith(dir, 'assign.rs', 'pub fn f(x: i64) -> i64 { let mut y = x; y += 1; y }', 'no-mutation');
    assertRejectedWith(dir, 'mutex.rs', 'use std::sync::Mutex;\npub fn f(x: Mutex<i64>) -> i64 { 0 }', 'disallowed-type');
  });

  it('rejects loops, unit-returning pure functions, reassignment, discarded expressions, async and unsafe', () => {
    const dir = makeCaseDir('expression-violations');
    assertRejectedWith(dir, 'while.rs', 'pub fn f(n: i64) -> i64 { let mut x = n; while x > 0 { x -= 1; } x }', 'no-loops');
    assertRejectedWith(dir, 'for.rs', 'pub fn f(n: i64) -> i64 { let mut x = 0; for i in 0..n { x += i; } x }', 'no-loops');
    assertRejectedWith(dir, 'unit.rs', 'pub fn f(n: i64) { }', 'no-void');
    assertRejectedWith(dir, 'discard.rs', 'pub fn f(n: i64) -> i64 { n + 1; n }', 'no-discarded-expression');
    assertRejectedWith(dir, 'async.rs', 'pub async fn f(n: i64) -> i64 { n }', 'no-suspends');
    assertRejectedWith(dir, 'unsafe.rs', 'pub fn f(n: i64) -> i64 { unsafe { n } }', 'no-unsafe');
  });

  it('rejects open polymorphism/dyn trait objects and non-exhaustive matches', () => {
    const dir = makeCaseDir('adt-violations');
    assertRejectedWith(dir, 'dyn.rs', 'trait Shape { fn area(&self) -> i64; }\npub fn f(x: &dyn Shape) -> i64 { x.area() }', 'no-polymorphism');
    assertRejectedWith(dir, 'nonexhaustive.rs', 'pub enum E { A, B }\npub fn f(e: E) -> i64 { match e { E::A => 1 } }', 'non-exhaustive-switch');
  });

  it('rejects shell-to-pure higher-order escape hatches as impure-delegate-arg', () => {
    const dir = makeCaseDir('cross-boundary');
    const preludeRefs = 'use crate::pure_fp::{pure_map, pure_vector, Vector};';
    const pure = `#[doc = "lambda-ray:pure-domain"]
pub fn transform(xs: &Vector<i64>, f: impl Fn(&i64) -> i64) -> Vector<i64> {
    pure_map(xs, f)
}
`;
    const cases = [
      ['capture.rs', `${preludeRefs}\n${pure}\npub fn shell() -> i64 {\n let input = pure_vector(vec![1]);\n let mut total = 0;\n transform(&input, |x| { total += *x; *x });\n 0\n}`],
      ['effect.rs', `${preludeRefs}\n${pure}\npub fn shell() -> i64 {\n let input = pure_vector(vec![1]);\n transform(&input, |x| { println!("{}", x); *x });\n 0\n}`],
      ['opaque.rs', `${preludeRefs}\n${pure}\npub fn shell() -> i64 {\n let input = pure_vector(vec![1]);\n let f = |x: &i64| *x + 1;\n transform(&input, f);\n 0\n}`],
    ];
    for (const [name, src] of cases) {
      assertRejectedWith(dir, name, src, 'impure-delegate-arg');
    }
  });

  it('rejects pure-domain delegate references, nested-function bypasses, impl-shell bypasses, and bare vec construction', () => {
    const dir = makeCaseDir('reported-boundary-regressions');
    assertRejectedWith(
      dir,
      'hof_ref.rs',
      `use crate::pure_fp::{pure_map, Vector};
#[doc = "lambda-ray:pure-domain"]
pub fn pure_neighbor(xs: &Vector<i64>) -> Vector<i64> { pure_map(xs, impure_one) }
pub fn impure_one(x: &i64) -> i64 { println!("{}", x); *x }
`,
      'impure-delegate-arg',
    );
    assertRejectedWith(
      dir,
      'nested.rs',
      'pub fn f(x: i64) -> i64 { fn f(x: i64) -> i64 { println!("{}", x); loop {} } f(x) }',
      'no-loops',
    );
    assertRejectedWith(
      dir,
      'impl_shell.rs',
      `use crate::pure_fp::{pure_map, pure_vector, Vector};
#[doc = "lambda-ray:pure-domain"]
pub fn tr(xs: &Vector<i64>, f: impl Fn(&i64) -> i64) -> Vector<i64> { pure_map(xs, f) }
pub struct App;
impl App { pub fn run(&mut self) -> i64 { let xs = pure_vector(vec![1]); tr(&xs, |x| { println!("{}", x); *x }); 0 } }
`,
      'impure-delegate-arg',
    );
    assertRejectedWith(
      dir,
      'bare_vec.rs',
      'pub fn f() -> usize { let v = vec![1, 2, 3]; v.len() }',
      'disallowed-call',
    );
  });

  it('does not make verified shell functions directly callable and enforces maxFunctionLines', () => {
    const dir = makeCaseDir('verified-shell-and-metrics');
    assertRejectedWith(
      dir,
      'direct_shell.rs',
      `#[doc = "lambda-ray:pure-domain"]
pub fn f() -> i64 { shell_double(1) }
pub fn shell_double(x: i64) -> i64 { x * 2 }
`,
      'disallowed-call',
    );

    const policy = writeFile(dir, 'policy.json', JSON.stringify({ extends: 'pure-fp-rs', maxFunctionLines: 2 }));
    const longFn = writeFile(dir, 'long.rs', `pub fn f(x: i64) -> i64 {
    let a = x + 1;
    let b = a + 1;
    b
}
`);
    const res = runGate([longFn], policy, dir);
    assert.equal(res.status, 1, JSON.stringify(res.report, null, 2));
    assert.ok(res.report.violations.some((v) => v.rule === 'max-function-lines'));
  });

  it('returns exit 2 for missing files and non-Rust inputs', () => {
    const dir = makeCaseDir('usage-errors');
    const missing = runCli(['--gate', 'pure-fp-rs', join(dir, 'missing.rs')], dir);
    assert.equal(missing.status, 2);
    const txt = writeFile(dir, 'x.txt', 'hello');
    const wrong = runCli(['--gate', 'pure-fp-rs', txt], dir);
    assert.equal(wrong.status, 2);
  });
});
