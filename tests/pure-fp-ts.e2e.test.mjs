import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..');
const CLI = resolve(REPO_ROOT, 'src/js/ray.js');
const PRELUDE = resolve(REPO_ROOT, 'src/js/pure-fp/prelude.ts');

const tmpRoot = mkdtempSync(join(tmpdir(), 'lambda-ray-purefp-ts-e2e-'));
let seq = 0;

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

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
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function runGate(files, policy = 'pure-fp-ts', cwd = tmpRoot) {
  const list = Array.isArray(files) ? files : [files];
  const res = runCli(['--gate', policy, '--json', ...list], cwd);
  const parsed = res.stdout.trim() ? JSON.parse(res.stdout) : null;
  return { status: res.status, stderr: res.stderr, report: parsed };
}

function assertRejectedWith(dir, filename, code, expectedRule, policy = 'pure-fp-ts') {
  const f = writeFile(dir, filename, code);
  const { status, stderr, report } = runGate([f], policy, dir);
  assert.equal(status, 1, `expected FAIL (exit 1) for ${filename}, got ${status}\nstderr=${stderr}\nreport=${JSON.stringify(report, null, 2)}`);
  const rules = new Set((report?.violations ?? []).map((v) => v.rule));
  assert.ok(
    rules.has(expectedRule),
    `expected rule '${expectedRule}' for ${filename}, got [${[...rules].join(', ')}]\nviolations=${JSON.stringify(report?.violations, null, 2)}`
  );
  return report;
}

describe('pure-fp-ts closed TypeScript functional subset gate', () => {
  it('lists pure-fp-ts in --gate --help', () => {
    const res = runCli(['--gate', '--help']);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /pure-fp-ts/);
  });

  it('passes clean multi-file closed ADT + exhaustive switch + Pure.loop/unfold/combinators', () => {
    const dir = makeCaseDir('clean-multi-file');
    const types = writeFile(
      dir,
      'types.ts',
      `export type Expr =
  | { readonly kind: 'lit'; readonly value: number }
  | { readonly kind: 'add'; readonly left: Expr; readonly right: Expr }
  | { readonly kind: 'mul'; readonly left: Expr; readonly right: Expr };

export type CollatzState = { readonly value: number; readonly steps: number };
`,
    );
    const rules = writeFile(
      dir,
      'rules.ts',
      `import { Pure, Step, UnfoldStep, Vec } from 'lambda-ray/pure-fp';
import { CollatzState, Expr } from './types';

export function evalExpr(expr: Expr): number {
  switch (expr.kind) {
    case 'lit': return expr.value;
    case 'add': return evalExpr(expr.left) + evalExpr(expr.right);
    case 'mul': return evalExpr(expr.left) * evalExpr(expr.right);
  }
}

export function collatzSteps(n: number): number {
  return Pure.loop({ value: n, steps: 0 } as const, (s): Step<CollatzState, number> =>
    s.value <= 1
      ? Step.done<CollatzState, number>(s.steps)
      : Step.continue<CollatzState, number>({
          value: s.value % 2 === 0 ? s.value / 2 : 3 * s.value + 1,
          steps: s.steps + 1,
        }));
}

export function countdown(start: number): Vec<number> {
  return Pure.unfold(start, (cur): UnfoldStep<number, number> =>
    cur <= 0 ? UnfoldStep.stop<number, number>() : UnfoldStep.emit(cur, cur - 1));
}

export function pipeline(csv: string, bonus: number): number {
  const tokens = Pure.split(csv, ',');
  const nums = Pure.map(tokens, (t) => Number.parseInt(t, 10));
  const positives = Pure.filter(nums, (x) => x > 0);
  const doubled = Pure.map(positives, (x) => x * 2 + bonus);
  const found = Pure.at(doubled, 0);
  const head = (() => {
    switch (found.kind) {
      case 'some': return found.value;
      case 'none': return 0;
    }
  })();
  return head + Pure.fold(Pure.range(0, 3), 0, (acc, x) => acc + x + bonus * 0);
}
`,
    );

    const { status, stderr, report } = runGate([types, rules], 'pure-fp-ts', dir);
    assert.equal(status, 0, `expected PASS, got ${status}\nstderr=${stderr}\n${JSON.stringify(report, null, 2)}`);
    assert.equal(report.passed, true);
  });

  it('runs accepted pure ADT + 100,000-iteration Pure.loop without stack overflow on Node', () => {
    const dir = makeCaseDir('runtime-exec');
    copyFileSync(PRELUDE, join(dir, 'prelude.ts'));
    const gated = writeFile(
      dir,
      'domain.gated.ts',
      `import { Pure, Step, Vec } from 'lambda-ray/pure-fp';

export type Expr =
  | { readonly kind: 'lit'; readonly value: number }
  | { readonly kind: 'add'; readonly left: Expr; readonly right: Expr };

type SumState = { readonly remaining: number; readonly acc: number };

export function evalExpr(expr: Expr): number {
  switch (expr.kind) {
    case 'lit': return expr.value;
    case 'add': return evalExpr(expr.left) + evalExpr(expr.right);
  }
}

export function sumUpTo(n: number): number {
  return Pure.loop({ remaining: n, acc: 0 } as const, (s): Step<SumState, number> =>
    s.remaining <= 0
      ? Step.done<SumState, number>(s.acc)
      : Step.continue<SumState, number>({ remaining: s.remaining - 1, acc: s.acc + s.remaining }));
}

export function evens(count: number): Vec<number> {
  return Pure.filter(Pure.range(0, count), (x) => x % 2 === 0);
}
`,
    );
    const gateRes = runGate([gated], 'pure-fp-ts', dir);
    assert.equal(gateRes.status, 0, JSON.stringify(gateRes.report, null, 2));

    const runtimeSource = readFileSync(gated, 'utf8').replaceAll('lambda-ray/pure-fp', './prelude.ts');
    writeFile(dir, 'domain.ts', runtimeSource);
    writeFile(
      dir,
      'run.mjs',
      `import { evalExpr, evens, sumUpTo } from './domain.ts';
import { Pure } from './prelude.ts';
const tree = { kind: 'add', left: { kind: 'lit', value: 19 }, right: { kind: 'lit', value: 23 } };
console.log([evalExpr(tree), sumUpTo(100000), evens(6).toArray().join(',')].join('|'));
`,
    );
    const runRes = spawnSync(process.execPath, [join(dir, 'run.mjs')], { cwd: dir, encoding: 'utf8' });
    assert.equal(runRes.status, 0, runRes.stderr + runRes.stdout);
    assert.equal(runRes.stdout.trim().split(/\r?\n/).at(-1), '42|5000050000|0,2,4');
  });

  it('supports @pureDomain + imperative Shell in the same file without package splitting', () => {
    const dir = makeCaseDir('mixed-mode');
    const mixed = writeFile(
      dir,
      'mixed.ts',
      `import { Pure, Vec } from 'lambda-ray/pure-fp';

/** @pureDomain */
export function transform(xs: Vec<number>, fn: (x: number) => number): Vec<number> {
  return Pure.map(xs, fn);
}

/** @pureDomain */
export function double(x: number): number {
  return x * 2;
}

export function shellRun(): number {
  const log: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    log.push(i);
  }
  const input = Pure.vec([1, 2, 3]);
  const a = transform(input, double);
  const b = transform(a, (x) => x + 10);
  console.log(log.length, b.length);
  return b.length;
}
`,
    );

    const { status, stderr, report } = runGate([mixed], 'pure-fp-ts', dir);
    assert.equal(status, 0, `expected PASS for mixed mode, got:\n${stderr}\n${JSON.stringify(report, null, 2)}`);
  });

  it('supports purePaths and extraAllowedCalls + noComments via custom policy.json', () => {
    const dir = makeCaseDir('custom-policy');
    const policy = writeFile(
      dir,
      'policy.json',
      JSON.stringify({
        extends: 'pure-fp-ts',
        noComments: true,
        purePaths: ['pure.ts'],
        extraAllowedCalls: ['/^Object\\.getOwnPropertyNames$/'],
      }),
    );
    const pure = writeFile(
      dir,
      'pure.ts',
      `export function countOwnKeys(x: { readonly a: number }): number {
  return Object.getOwnPropertyNames(x).length;
}
`,
    );
    const shell = writeFile(
      dir,
      'shell.ts',
      `// shell comment is allowed outside purePaths
for (let i = 0; i < 2; i += 1) console.log(i);
`,
    );

    const { status, report } = runGate([pure, shell], policy, dir);
    assert.equal(status, 0, JSON.stringify(report, null, 2));

    const commentedPure = writeFile(
      dir,
      'pure.ts',
      `// disallowed pure comment
export function f(x: number): number {
  return x + 1;
}
`,
    );
    const badRes = runGate([commentedPure, shell], policy, dir);
    assert.equal(badRes.status, 1);
    assert.ok(badRes.report.violations.some((v) => v.rule === 'no-comments'));
  });

  it('rejects Feature 1 violations (purity, ambient state, module mutable state, impure method groups)', () => {
    const dir = makeCaseDir('f1-purity');

    assertRejectedWith(
      dir,
      'ConsoleCall.ts',
      `export function f(x: number): number { console.log(x); return x; }`,
      'disallowed-call',
    );
    assertRejectedWith(
      dir,
      'DateNow.ts',
      `export function f(): number { return Date.now(); }`,
      'disallowed-call',
    );
    assertRejectedWith(
      dir,
      'MathRandom.ts',
      `export function f(): number { return Math.random(); }`,
      'disallowed-call',
    );
    assertRejectedWith(
      dir,
      'MutableModule.ts',
      `let count = 0; export function f(): number { return count; }`,
      'no-mutable-static',
    );
    assertRejectedWith(
      dir,
      'ProcessEnv.ts',
      `export function f(): string { return process.env.HOME ?? ''; }`,
      'impure-read',
    );
    assertRejectedWith(
      dir,
      'ImpureMethodGroup.ts',
      `import { Pure, Vec } from 'lambda-ray/pure-fp';
export function f(xs: Vec<number>): Vec<number> { return Pure.map(xs, console.log); }`,
      'impure-delegate-arg',
    );
  });

  it('rejects Feature 2 violations (mutable arrays, Map/Set, mutable properties, assignment, any/unknown escape)', () => {
    const dir = makeCaseDir('f2-immutability');

    for (const [name, code, rule] of [
      ['MutableArray.ts', 'export function f(xs: number[]): number { return xs.length; }', 'disallowed-type'],
      ['MutableTuple.ts', 'export function f(x: [number, number]): number { return x[0]; }', 'disallowed-type'],
      ['MapType.ts', 'export function f(xs: Map<string, number>): number { return xs.size; }', 'disallowed-type'],
      ['SetType.ts', 'export function f(xs: Set<number>): number { return xs.size; }', 'disallowed-type'],
      ['MutableProp.ts', 'export type Box = { value: number }; export function f(x: Box): number { return x.value; }', 'no-mutable-member'],
      ['IndexSignature.ts', 'export type Dict = { readonly [k: string]: number }; export function f(x: Dict): number { return x.a; }', 'disallowed-type'],
      ['PropertyAssign.ts', 'export type Box = { readonly value: number }; export function f(x: Box): number { x.value = 1; return x.value; }', 'no-mutation'],
      ['IndexAssign.ts', 'export function f(xs: readonly number[]): number { xs[0] = 1; return xs[0] ?? 0; }', 'no-mutation'],
      ['DeleteProp.ts', 'export type Box = { readonly value?: number }; export function f(x: Box): number { delete x.value; return 0; }', 'no-mutation'],
      ['AnyType.ts', 'export function f(x: any): number { return x; }', 'disallowed-type'],
      ['AsAny.ts', 'export function f(x: number): number { return (x as any); }', 'disallowed-type'],
    ]) {
      assertRejectedWith(dir, name, code, rule);
    }
  });

  it('rejects Feature 3 violations (loops, void, reassignment, discarded statements, catch/async/yield)', () => {
    const dir = makeCaseDir('f3-expressions');

    for (const [name, code, rule] of [
      ['ForLoop.ts', 'export function f(n: number): number { for (let i = 0; i < n; i += 1) { } return 0; }', 'no-loops'],
      ['ForOfLoop.ts', 'export function f(xs: readonly number[]): number { for (const x of xs) { return x; } return 0; }', 'no-loops'],
      ['WhileLoop.ts', 'export function f(n: number): number { while (n > 0) { return n; } return 0; }', 'no-loops'],
      ['DoLoop.ts', 'export function f(n: number): number { do { return n; } while (n > 0); }', 'no-loops'],
      ['VoidFunction.ts', 'export function f(x: number): void { }', 'no-void'],
      ['LocalLet.ts', 'export function f(x: number): number { let a = x; return a; }', 'no-mutation'],
      ['LocalReassign.ts', 'export function f(x: number): number { let a = x; a = a + 1; return a; }', 'no-mutation'],
      ['DiscardedExpr.ts', 'function h(x: number): number { return x + 1; } export function f(x: number): number { h(x); return x; }', 'no-discarded-expression'],
      ['TryCatch.ts', 'export function f(x: number): number { try { return x; } catch { return 0; } }', 'no-catch'],
      ['AsyncFunction.ts', 'export async function f(): Promise<number> { return 1; }', 'no-suspends'],
      ['GeneratorFn.ts', 'export function* f(): Generator<number> { yield 1; }', 'no-suspends'],
    ]) {
      assertRejectedWith(dir, name, code, rule);
    }
  });

  it('rejects Feature 4 violations (classes, interfaces, object-oriented construction, non-exhaustive switch)', () => {
    const dir = makeCaseDir('f4-adt');

    for (const [name, code, rule] of [
      ['PlainClass.ts', 'export class Entity { readonly hp: number = 1; }', 'no-classes'],
      ['InterfaceDecl.ts', 'export interface Shape { readonly area: number }', 'no-interfaces'],
      ['NewClass.ts', 'class Box { readonly x: number = 1 } export function f(): number { return new Box().x; }', 'no-classes'],
      ['NonExhaustive.ts', `export type Expr = { readonly kind: 'a' } | { readonly kind: 'b' };
export function f(e: Expr): number { switch (e.kind) { case 'a': return 1; } }`, 'non-exhaustive-switch'],
    ]) {
      assertRejectedWith(dir, name, code, rule);
    }
  });

  it('rejects impure function references passed to readonly-array higher-order methods', () => {
    const dir = makeCaseDir('array-hof-delegates');
    assertRejectedWith(
      dir,
      'ArrayConsoleLog.ts',
      'export function f(xs: readonly number[]): readonly number[] { return xs.map(console.log); }',
      'impure-delegate-arg',
    );
    assertRejectedWith(
      dir,
      'ArrayDateNow.ts',
      'export function f(xs: readonly number[]): readonly number[] { return xs.map(Date.now); }',
      'impure-delegate-arg',
    );
  });

  it('requires a syntactic never assertion for default switch exhaustiveness', () => {
    const dir = makeCaseDir('switch-never-proof');
    assertRejectedWith(
      dir,
      'CommentNever.ts',
      `export type E = { readonly kind: 'a' } | { readonly kind: 'b' };
export function f(e: E): number { switch (e.kind) { case 'a': return 1; default: /* never */ return 0; } }`,
      'non-exhaustive-switch',
    );

    const valid = writeFile(
      dir,
      'RealNever.ts',
      `export type E = { readonly kind: 'a' } | { readonly kind: 'b' };
export function f(e: E): number {
  switch (e.kind) {
    case 'a': return 1;
    case 'b': return 2;
    default: const exhaustive: never = e; return exhaustive;
  }
}`,
    );
    const good = runGate([valid], 'pure-fp-ts', dir);
    assert.equal(good.status, 0, JSON.stringify(good.report, null, 2));
  });

  it('scans comments lexically without confusing string URLs for comments', () => {
    const dir = makeCaseDir('lexical-comments');
    const policy = writeFile(
      dir,
      'policy.json',
      JSON.stringify({ extends: 'pure-fp-ts', noComments: true, purePaths: ['pure.ts'] }),
    );
    const urlOnly = writeFile(dir, 'pure.ts', `export function f(): string { return 'https://example.com'; }\n`);
    const good = runGate([urlOnly], policy, dir);
    assert.equal(good.status, 0, JSON.stringify(good.report, null, 2));

    writeFile(dir, 'pure.ts', `/** @pureDomain */
export function f(): number { return 1; }
// after the marker
`);
    const bad = runGate([urlOnly], policy, dir);
    assert.equal(bad.status, 1);
    assert.ok(bad.report.violations.some((v) => v.rule === 'no-comments'));
  });

  it('scans comments inside @pureDomain functions in mixed-mode files', () => {
    const dir = makeCaseDir('mixed-mode-comments');
    const policy = writeFile(
      dir,
      'policy.json',
      JSON.stringify({ extends: 'pure-fp-ts', noComments: true }),
    );
    const mixed = writeFile(
      dir,
      'mixed.ts',
      `/** @pureDomain */
export function pureF(x: number): number {
  // comment inside the pure domain
  return x + 1;
}
export function shellRun(): number {
  // shell comments are outside the pure domain
  return pureF(1);
}
`,
    );
    const bad = runGate([mixed], policy, dir);
    assert.equal(bad.status, 1);
    assert.ok(bad.report.violations.some((v) => v.rule === 'no-comments'), JSON.stringify(bad.report, null, 2));

    writeFile(
      dir,
      'mixed.ts',
      `/** @pureDomain */
export function pureF(x: number): number {
  return x + 1;
}
export function shellRun(): number {
  // shell comments are outside the pure domain
  return pureF(1);
}
`,
    );
    const good = runGate([mixed], policy, dir);
    assert.equal(good.status, 0, JSON.stringify(good.report, null, 2));
  });

  it('checks call-expression arguments at the shell-to-pure boundary', () => {
    const dir = makeCaseDir('boundary-call-args');
    const mutable = writeFile(
      dir,
      'boundary.ts',
      `/** @pureDomain */
export function pureSum(xs: readonly number[]): number {
  return xs.reduce((a, x) => a + x, 0);
}
export function mkMutableArray(): number[] {
  return [1, 2, 3];
}
export function shellRun(): number {
  return pureSum(mkMutableArray());
}
`,
    );
    const bad = runGate([mutable], 'pure-fp-ts', dir);
    assert.equal(bad.status, 1);
    assert.ok(bad.report.violations.some((v) => v.rule === 'disallowed-type'), JSON.stringify(bad.report, null, 2));

    writeFile(
      dir,
      'boundary.ts',
      `/** @pureDomain */
export function pureSum(xs: readonly number[]): number {
  return xs.reduce((a, x) => a + x, 0);
}
export function mkImmutable(): readonly number[] {
  return [1, 2, 3];
}
export function shellRun(): number {
  return pureSum(mkImmutable());
}
`,
    );
    const good = runGate([mutable], 'pure-fp-ts', dir);
    assert.equal(good.status, 0, JSON.stringify(good.report, null, 2));
  });

  it('blocks cross-boundary Shell -> Pure higher-order escape hatches', () => {
    const dir = makeCaseDir('cross-boundary-hof');
    const prelude = `import { Pure, Vec } from 'lambda-ray/pure-fp';
/** @pureDomain */
export function transform(xs: Vec<number>, fn: (x: number) => number): Vec<number> {
  return Pure.map(xs, fn);
}
`;

    assertRejectedWith(
      dir,
      'CaptureShellVar.ts',
      prelude + `export function shellRun(): number {
  let mut = 1;
  const out = transform(Pure.vec([1, 2]), (x) => { mut += x; return x; });
  return mut + out.length;
}`,
      'impure-delegate-arg',
    );

    assertRejectedWith(
      dir,
      'ShellLambdaImpureCall.ts',
      prelude + `export function shellRun(): number {
  const out = transform(Pure.vec([1, 2]), (x) => (Date.now() * 0) + x);
  return out.length;
}`,
      'impure-delegate-arg',
    );

    assertRejectedWith(
      dir,
      'OpaqueShellCallback.ts',
      prelude + `export function shellRun(cb: (x: number) => number): number {
  const out = transform(Pure.vec([1, 2]), cb);
  return out.length;
}`,
      'impure-delegate-arg',
    );

    assertRejectedWith(
      dir,
      'ShellMethodFunction.ts',
      prelude + `function shellDouble(x: number): number { return x * 2; }
export function shellRun(): number {
  const out = transform(Pure.vec([1, 2]), shellDouble);
  return out.length;
}`,
      'impure-delegate-arg',
    );
  });

  it('catches TypeScript suppression comments', () => {
    const dir = makeCaseDir('hardening');
    assertRejectedWith(
      dir,
      'TsIgnore.ts',
      `// @ts-ignore
export function f(x: number): number { return x; }`,
      'no-pragma-suppress',
    );
    assertRejectedWith(
      dir,
      'TsExpectError.ts',
      `// @ts-expect-error
export function f(x: number): number { return x; }`,
      'no-pragma-suppress',
    );
  });
});
