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
const PRELUDE = resolve(REPO_ROOT, 'src/csharp/PureFp/PureFp.cs');

const tmpRoot = mkdtempSync(join(tmpdir(), 'lambda-ray-purefp-e2e-'));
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

function runGate(files, policy = 'pure-fp-cs', cwd = tmpRoot) {
  const list = Array.isArray(files) ? files : [files];
  const res = runCli(['--gate', policy, '--json', ...list], cwd);
  const parsed = res.stdout.trim() ? JSON.parse(res.stdout) : null;
  return { status: res.status, stderr: res.stderr, report: parsed };
}

function assertRejectedWith(dir, filename, code, expectedRule, policy = 'pure-fp-cs') {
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

describe('pure-fp-cs closed C# functional subset gate', () => {
  it('lists pure-fp-cs in --gate --help', () => {
    const res = runCli(['--gate', '--help']);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /pure-fp-cs/);
  });

  it('passes clean multi-file closed ADT + recursive tree + Pure.Loop + Pure.Unfold + combinators + IL audit', () => {
    const dir = makeCaseDir('clean-multi-file');
    const types = writeFile(
      dir,
      'Types.cs',
      `using System.Collections.Immutable;
using LambdaRay.PureFp;

namespace Domain
{
    public enum OpKind { Neg, Abs }

    public abstract record Expr
    {
        private Expr() { }
        public sealed record Lit(int Value) : Expr;
        public sealed record Add(Expr Left, Expr Right) : Expr;
        public sealed record Mul(Expr Left, Expr Right) : Expr;
        public sealed record Unary(OpKind Op, Expr Inner) : Expr;
    }

    public readonly record struct CollatzState(int Value, int Steps);
}
`,
    );

    const rules = writeFile(
      dir,
      'Rules.cs',
      `using System;
using System.Collections.Immutable;
using LambdaRay.PureFp;

namespace Domain
{
    public static class Evaluator
    {
        public static readonly ImmutableArray<int> SeedWeights = ImmutableArray.Create(1, 2, 3);

        public static int Eval(Expr expr) => expr switch
        {
            Expr.Lit l => l.Value,
            Expr.Add a => Eval(a.Left) + Eval(a.Right),
            Expr.Mul m => Eval(m.Left) * Eval(m.Right),
            Expr.Unary u => u.Op switch
            {
                OpKind.Neg => -Eval(u.Inner),
                OpKind.Abs => Math.Abs(Eval(u.Inner)),
            },
        };

        public static int CollatzSteps(int n) =>
            Pure.Loop(
                new CollatzState(n, 0),
                s => s.Value <= 1
                    ? Step.Done<CollatzState, int>(s.Steps)
                    : Step.Continue<CollatzState, int>(
                        s with
                        {
                            Value = s.Value % 2 == 0 ? s.Value / 2 : 3 * s.Value + 1,
                            Steps = s.Steps + 1
                        }));

        public static ImmutableArray<int> Countdown(int start) =>
            Pure.Unfold(
                start,
                cur => cur <= 0
                    ? UnfoldStep.Stop<int, int>()
                    : UnfoldStep.Emit(cur, cur - 1));

        public static int Pipeline(string csv, int bonus)
        {
            var tokens = Pure.Split(csv, ',');
            var nums = Pure.Map(tokens, t => int.Parse(t));
            var positives = Pure.Filter(nums, x => x > 0);
            var doubled = Pure.Map(positives, x => x * 2 + bonus);
            var indexed = Pure.ToMap(Pure.Range(0, doubled.Length), i => $"k{i}", i => doubled[i]);
            var found = Pure.Get(indexed, "k0");
            var head = found switch
            {
                Option<int>.Some s => s.Value,
                Option<int>.None => 0,
            };
            return head + Pure.Fold(SeedWeights, 0, (acc, w) => acc + w);
        }
    }
}
`,
    );

    const { status, stderr, report } = runGate([types, rules], 'pure-fp-cs', dir);
    assert.equal(status, 0, `expected PASS, got ${status}\nstderr=${stderr}\n${JSON.stringify(report, null, 2)}`);
    assert.equal(report.passed, true);
    assert.equal(report.ilAudited, true);
  });

  it('compiles and runs accepted pure ADT + 100,000-iteration Pure.Loop + Pure.Unfold without stack overflow on .NET 10', () => {
    const dir = makeCaseDir('runtime-exec');
    copyFileSync(PRELUDE, join(dir, 'PureFp.cs'));
    writeFile(
      dir,
      'RuntimeCheck.csproj',
      `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
  </PropertyGroup>
</Project>
`,
    );
    const domain = writeFile(
      dir,
      'Domain.cs',
      `using System.Collections.Immutable;
using LambdaRay.PureFp;

[assembly: PureDomain]

namespace App.Domain
{
    public abstract record Expr
    {
        private Expr() { }
        public sealed record Lit(int Value) : Expr;
        public sealed record Add(Expr L, Expr R) : Expr;
    }

    public readonly record struct SumState(int Remaining, long Acc);

    public static class Kernel
    {
        public static int Eval(Expr e) => e switch
        {
            Expr.Lit l => l.Value,
            Expr.Add a => Eval(a.L) + Eval(a.R),
        };

        public static long SumUpTo(int n) =>
            Pure.Loop(
                new SumState(n, 0),
                s => s.Remaining <= 0
                    ? Step.Done<SumState, long>(s.Acc)
                    : Step.Continue<SumState, long>(new SumState(s.Remaining - 1, s.Acc + s.Remaining)));

        public static ImmutableArray<int> Evens(int count) =>
            Pure.Filter(Pure.Range(0, count), x => x % 2 == 0);
    }
}
`,
    );
    writeFile(
      dir,
      'Program.cs',
      `using System;
using App.Domain;

var tree = new Expr.Add(new Expr.Lit(19), new Expr.Lit(23));
var evalRes = Kernel.Eval(tree);
var loopSum = Kernel.SumUpTo(100_000);
var evens = Kernel.Evens(6);
Console.WriteLine($"{evalRes}|{loopSum}|{string.Join(",", evens)}");
`,
    );

    const gateRes = runGate([domain], 'pure-fp-cs', dir);
    assert.equal(gateRes.status, 0, JSON.stringify(gateRes.report, null, 2));
    assert.equal(gateRes.report.ilAudited, true);

    const runRes = spawnSync('dotnet', ['run', '--project', join(dir, 'RuntimeCheck.csproj'), '--nologo'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(runRes.status, 0, runRes.stderr + runRes.stdout);
    const lines = runRes.stdout.trim().split(/\r?\n/);
    assert.equal(lines.at(-1), '42|5000050000|0,2,4');
  });

  it('supports mixed [PureDomain] + imperative Shell in the same project/file without assembly splitting', () => {
    const dir = makeCaseDir('mixed-mode');
    const mixed = writeFile(
      dir,
      'MixedApp.cs',
      `using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using LambdaRay.PureFp;

namespace Mixed
{
    public readonly record struct Tile(int X, int Y);

    [PureDomain]
    public static class PureRules
    {
        public static ImmutableArray<int> Transform(ImmutableArray<int> xs, Func<int, int> fn) =>
            Pure.Map(xs, fn);

        public static int Double(int x) => x * 2;
    }

    public class ShellProgram
    {
        private readonly List<int> _log = new();

        public void Run()
        {
            for (var i = 0; i < 3; i++)
            {
                _log.Add(i);
            }
            var input = ImmutableArray.Create(1, 2, 3);
            var a = PureRules.Transform(input, PureRules.Double);
            var b = PureRules.Transform(a, x => x + 10);
            Console.WriteLine(b.Length);
        }
    }
}
`,
    );

    const { status, stderr, report } = runGate([mixed], 'pure-fp-cs', dir);
    assert.equal(status, 0, `expected PASS for mixed mode, got:\n${stderr}\n${JSON.stringify(report, null, 2)}`);
    assert.equal(report.ilAudited, true);
  });

  it('supports pureNamespaces and extraAllowedCalls + noComments via custom policy.json', () => {
    const dir = makeCaseDir('custom-policy');
    const policy = writeFile(
      dir,
      'policy.json',
      JSON.stringify({
        extends: 'pure-fp-cs',
        noComments: true,
        pureNamespaces: ['MyGame.Pure'],
        extraAllowedCalls: ['/^System\\.Guid\\.Equals$/'],
      }),
    );
    const code = writeFile(
      dir,
      'Scoped.cs',
      `using System;

namespace MyGame.Pure
{
    public static class Core
    {
        public static bool SameId(Guid a, Guid b) => a.Equals(b);
    }
}

namespace MyGame.Shell
{
    public class Runner
    {
        // shell comment is allowed outside pureNamespaces
        public void Main()
        {
            for (var i = 0; i < 2; i++) Console.WriteLine(i);
        }
    }
}
`,
    );

    const { status, report } = runGate([code], policy, dir);
    assert.equal(status, 0, JSON.stringify(report, null, 2));

    const commentedPure = writeFile(
      dir,
      'CommentedPure.cs',
      `namespace MyGame.Pure
{
    public static class Bad
    {
        // disallowed pure comment
        public static int F(int x) => x + 1;
    }
}
`,
    );
    const badRes = runGate([commentedPure], policy, dir);
    assert.equal(badRes.status, 1);
    assert.ok(badRes.report.violations.some((v) => v.rule === 'no-comments'));
  });

  it('rejects Feature 1 violations (purity, ambient state, static ctors, impure method groups, overloaded impure ops)', () => {
    const dir = makeCaseDir('f1-purity');

    assertRejectedWith(
      dir,
      'ConsoleCall.cs',
      `using System;
public static class S { public static int F(int x) { return x + (Console.Read() * 0); } }`,
      'disallowed-call',
    );

    assertRejectedWith(
      dir,
      'DateTimeNow.cs',
      `using System;
public static class S { public static long F() => DateTime.Now.Ticks; }`,
      'disallowed-call',
    );

    assertRejectedWith(
      dir,
      'GuidNew.cs',
      `using System;
public static class S { public static Guid F() => Guid.NewGuid(); }`,
      'disallowed-call',
    );

    assertRejectedWith(
      dir,
      'RandomShared.cs',
      `using System;
public static class S { public static int F() => Random.Shared.Next(); }`,
      'disallowed-call',
    );

    assertRejectedWith(
      dir,
      'MutableStatic.cs',
      `public static class S { private static int _c = 0; public static int F() => _c; }`,
      'no-mutable-static',
    );

    assertRejectedWith(
      dir,
      'StaticCtor.cs',
      `public static class S { static S() { } public static int F() => 1; }`,
      'no-static-ctor',
    );

    assertRejectedWith(
      dir,
      'MethodGroupImpure.cs',
      `using System.Collections.Immutable;
using System.IO;
using LambdaRay.PureFp;
public static class S
{
    public static ImmutableArray<string> ReadAll(ImmutableArray<string> paths) =>
        Pure.Map(paths, File.ReadAllText);
}`,
      'impure-delegate-arg',
    );

    assertRejectedWith(
      dir,
      'ImpureOperator.cs',
      `using System;
public readonly struct Weird
{
    public static int operator +(Weird a, Weird b) => (int)DateTime.UtcNow.Ticks;
}
public static class S { public static int F() => new Weird() + new Weird(); }`,
      'disallowed-call',
    );
  });

  it('rejects Feature 2 violations (IEnumerable, IReadOnlyList, List, Dictionary, arrays, Span, ReadOnlySpan, ValueTuple, ref/out, mutable props, shallow records, Builder)', () => {
    const dir = makeCaseDir('f2-immutability');

    for (const [name, code, rule] of [
      ['Enumerable.cs', 'using System.Collections.Generic;\npublic static class S { public static int F(IEnumerable<int> xs) => 1; }', 'disallowed-type'],
      ['ReadOnlyList.cs', 'using System.Collections.Generic;\npublic static class S { public static int F(IReadOnlyList<int> xs) => 1; }', 'disallowed-type'],
      ['ReadOnlyDict.cs', 'using System.Collections.Generic;\npublic static class S { public static int F(IReadOnlyDictionary<string, int> d) => 1; }', 'disallowed-type'],
      ['MutableList.cs', 'using System.Collections.Generic;\npublic static class S { public static int F(List<int> xs) => 1; }', 'disallowed-type'],
      ['MutableDict.cs', 'using System.Collections.Generic;\npublic static class S { public static int F(Dictionary<string, int> d) => 1; }', 'disallowed-type'],
      ['RawArray.cs', 'public static class S { public static int F(int[] xs) => 1; }', 'disallowed-type'],
      ['SpanParam.cs', 'using System;\npublic static class S { public static int F(Span<int> xs) => 1; }', 'disallowed-type'],
      ['ReadOnlySpanParam.cs', 'using System;\npublic static class S { public static int F(ReadOnlySpan<int> xs) => 1; }', 'disallowed-type'],
      ['TupleType.cs', 'public static class S { public static (int A, int B) F(int x) => (x, x + 1); }', 'disallowed-type'],
      ['MutableStruct.cs', 'public struct BadStruct { public int X; }', 'mutable-struct'],
      ['MutableProp.cs', 'public sealed record BadRec { public int X { get; set; } }', 'no-mutable-member'],
      ['RefParam.cs', 'public static class S { public static int F(ref int x) => x; }', 'no-ref-mutation'],
      ['OutParam.cs', 'public static class S { public static int F(out int x) => 1; }', 'no-ref-mutation'],
      ['Builder.cs', 'using System.Collections.Immutable;\npublic static class S { public static ImmutableArray<int> F() => ImmutableArray.CreateBuilder<int>().ToImmutable(); }', 'disallowed-call'],
      ['ShallowRecord.cs', 'using System.Collections.Generic;\npublic sealed record BadShallow(List<int> Items);', 'disallowed-type'],
    ]) {
      assertRejectedWith(dir, name, code, rule);
    }
  });

  it('rejects Feature 3 violations (for/while/do/foreach, void, Action, reassignment, discarded stmt, goto, lock, try/catch, async/yield, using)', () => {
    const dir = makeCaseDir('f3-expressions');

    for (const [name, code, rule] of [
      ['ForLoop.cs', 'public static class S { public static int F(int n) { for (var i = 0; i < n; i++) { } return 0; } }', 'no-loops'],
      ['WhileLoop.cs', 'public static class S { public static int F(int n) { while (n > 0) { return n; } return 0; } }', 'no-loops'],
      ['DoLoop.cs', 'public static class S { public static int F(int n) { do { return n; } while (n > 0); } }', 'no-loops'],
      ['ForeachLoop.cs', 'using System.Collections.Immutable;\npublic static class S { public static int F(ImmutableArray<int> xs) { foreach (var x in xs) { return x; } return 0; } }', 'no-loops'],
      ['VoidMethod.cs', 'public static class S { public static void F(int x) { } }', 'no-void'],
      ['ActionParam.cs', 'using System;\npublic static class S { public static int F(Action<int> a) => 1; }', 'disallowed-type'],
      ['LocalReassign.cs', 'public static class S { public static int F(int x) { var a = x; a = a + 1; return a; } }', 'no-mutation'],
      ['LocalInc.cs', 'public static class S { public static int F(int x) { var a = x; a++; return a; } }', 'no-mutation'],
      ['DiscardedExpr.cs', 'public static class S { public static int Helper(int x) => x + 1;\n public static int F(int x) { Helper(x); return x; } }', 'no-discarded-expression'],
      ['GotoStmt.cs', 'public static class S { public static int F(int x) { if (x > 0) goto done; return 0; done: return 1; } }', 'no-goto'],
      ['LockStmt.cs', 'public static class S { public static int F(int x) { lock ("k") { return x; } } }', 'no-lock'],
      ['TryCatch.cs', 'public static class S { public static int F(int x) { try { return x; } catch { return 0; } } }', 'no-catch'],
      ['AsyncMethod.cs', 'using System.Threading.Tasks;\npublic static class S { public static async Task<int> F() => await Task.FromResult(1); }', 'disallowed-type'],
      ['YieldStmt.cs', 'public static class S { public static int F() { yield return 1; } }', 'no-suspends'],
      ['UsingVar.cs', 'using System;\npublic static class S { public static int F() { using var x = new System.IO.MemoryStream(); return 0; } }', 'no-using-disposable'],
    ]) {
      assertRejectedWith(dir, name, code, rule);
    }
  });

  it('rejects Feature 4 violations (plain class, open record, open abstract record, interface, virtual/override, non-exhaustive switch, unsafe enum cast)', () => {
    const dir = makeCaseDir('f4-adt');

    for (const [name, code, rule] of [
      ['PlainClass.cs', 'public class Entity { public int Hp { get; } }', 'no-classes'],
      ['OpenRecord.cs', 'public record OpenRec(int X);', 'open-inheritance'],
      ['OpenAbstractRecord.cs', 'public abstract record OpenAdt { public sealed record A(int X) : OpenAdt; }', 'open-sum-type'],
      ['InterfaceDecl.cs', 'public interface IShape { int Area(); }', 'no-interfaces'],
      ['OverrideMethod.cs', 'public sealed record R(int X) { public virtual int F() => X; }', 'no-polymorphism'],
      ['NonExhaustive.cs', 'public enum Mode { A, B }\npublic static class S { public static int F(Mode m) => m switch { Mode.A => 1 }; }', 'non-exhaustive-switch'],
      ['NonExhaustiveAdt.cs', 'public abstract record Expr { private Expr() { } public sealed record A(int X) : Expr; public sealed record B(int X) : Expr; }\npublic static class S { public static int F(Expr e) => e switch { Expr.A a => a.X }; }', 'non-exhaustive-switch'],
      ['UnsafeEnumCast.cs', 'public enum Mode { A = 0, B = 1 }\npublic static class S { public static Mode F(int x) => (Mode)x; }', 'unsafe-enum-cast'],
    ]) {
      assertRejectedWith(dir, name, code, rule);
    }
  });

  it('blocks all cross-boundary Shell -> Pure Func<,> escape hatches', () => {
    const dir = makeCaseDir('cross-boundary-func');

    assertRejectedWith(
      dir,
      'CaptureShellVar.cs',
      `using System;
using System.Collections.Immutable;
using LambdaRay.PureFp;
public static class PureApi
{
    [PureDomain]
    public static ImmutableArray<int> Map(ImmutableArray<int> xs, Func<int, int> fn) => Pure.Map(xs, fn);
}
public class Shell
{
    public void Run()
    {
        var mut = 1;
        var res = PureApi.Map(ImmutableArray.Create(1, 2), x => { mut += x; return x; });
    }
}`,
      'impure-delegate-arg',
    );

    assertRejectedWith(
      dir,
      'ShellLambdaImpureCall.cs',
      `using System;
using System.Collections.Immutable;
using LambdaRay.PureFp;
public static class PureApi
{
    [PureDomain]
    public static ImmutableArray<int> Map(ImmutableArray<int> xs, Func<int, int> fn) => Pure.Map(xs, fn);
}
public class Shell
{
    public void Run()
    {
        var res = PureApi.Map(ImmutableArray.Create(1, 2), x => (int)DateTime.Now.Ticks + x);
    }
}`,
      'impure-delegate-arg',
    );

    assertRejectedWith(
      dir,
      'OpaqueShellDelegateVar.cs',
      `using System;
using System.Collections.Immutable;
using LambdaRay.PureFp;
public static class PureApi
{
    [PureDomain]
    public static ImmutableArray<int> Map(ImmutableArray<int> xs, Func<int, int> fn) => Pure.Map(xs, fn);
}
public class Shell
{
    public void Run(Func<int, int> unknown)
    {
        var res = PureApi.Map(ImmutableArray.Create(1, 2), unknown);
    }
}`,
      'impure-delegate-arg',
    );

    assertRejectedWith(
      dir,
      'MutableInstanceMethodGroup.cs',
      `using System;
using System.Collections.Immutable;
using LambdaRay.PureFp;
public static class PureApi
{
    [PureDomain]
    public static ImmutableArray<int> Map(ImmutableArray<int> xs, Func<int, int> fn) => Pure.Map(xs, fn);
}
public class MutableBox
{
    public int Bias = 5;
    public int Add(int x) => x + Bias;
    public void Run()
    {
        var res = PureApi.Map(ImmutableArray.Create(1, 2), this.Add);
    }
}`,
      'impure-delegate-arg',
    );
  });

  it('catches suppressions, unsafe attributes, Marshal/Unsafe backdoors, and non-scalar interpolation', () => {
    const dir = makeCaseDir('hardening');

    for (const [name, code, rule] of [
      ['PragmaDisable.cs', '#pragma warning disable CS8509\npublic static class S { public static int F(int x) => x; }', 'no-pragma-suppress'],
      ['SuppressAttr.cs', 'using System.Diagnostics.CodeAnalysis;\n[assembly: SuppressMessage("X", "Y")]\npublic static class S { public static int F(int x) => x; }', 'no-suppress-message'],
      ['ModuleInit.cs', 'using System.Runtime.CompilerServices;\npublic static class S { [ModuleInitializer] public static int F() => 1; }', 'no-module-init'],
      ['ExplicitLayout.cs', 'using System.Runtime.InteropServices;\n[StructLayout(LayoutKind.Explicit)]\npublic readonly struct Pun { [FieldOffset(0)] public readonly int A; }', 'no-explicit-layout'],
      ['MarshalAsArray.cs', 'using System.Collections.Immutable;\nusing System.Runtime.InteropServices;\npublic static class S { public static int F(ImmutableArray<int> a) => ImmutableCollectionsMarshal.AsArray(a).Length; }', 'disallowed-call'],
      ['UnsafeAsRef.cs', 'using System.Runtime.CompilerServices;\npublic static class S { public static int F(int x) => Unsafe.SizeOf<int>(); }', 'disallowed-call'],
      ['NonScalarInterp.cs', 'public sealed record Box(int V);\npublic static class S { public static string F(Box b) => $"val={b}"; }', 'disallowed-call'],
    ]) {
      assertRejectedWith(dir, name, code, rule);
    }
  });
});
