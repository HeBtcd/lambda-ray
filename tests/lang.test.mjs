// e2e: drive the real cpp + csharp observers on fixtures and assert the
// mechanical events each one must surface.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert';
import { validateEvents } from './validate-schema.mjs';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed:\n${r.stderr || r.stdout}`);
  return JSON.parse(r.stdout);
};

const has = (events, q) => events.some((e) =>
  Object.entries(q).every(([k, v]) => e[k] === v));
const must = (cond, msg) => assert(cond, msg);

// ---- cpp ------------------------------------------------------------------

const cpp = run('python', ['cpp/observe.py', 'cpp/fixtures/sample.cpp'], { cwd: ROOT });
const ce = cpp.events;
must(cpp.language === 'cpp', 'cpp language tag');
must(ce.length > 30, `cpp too few events: ${ce.length}`);

must(has(ce, { kind: 'import', fn: '<module>' }), 'cpp: include not recorded as import');
must(has(ce, { kind: 'def', name: 'hidden' }), 'cpp: def hidden');
must(has(ce, { kind: 'read', fn: 'hidden', name: 'config', home: 'module' }),
  'cpp: hidden must read config as module state');
must(has(ce, { kind: 'call', fn: 'hidden', expression: 'base', resolved: true }),
  'cpp: hidden -> base must resolve and be followed');
must(has(ce, { kind: 'call', expression: 'std::rand', resolved: false, reason: 'opaque' }),
  'cpp: std::rand must be an opaque external call');
must(has(ce, { kind: 'call', fn: 'writer', expression: 'xs.push_back', receiverHome: 'param' }),
  'cpp: xs.push_back receiver must be param');
must(has(ce, { kind: 'call', fn: 'localMut', expression: 't.push_back', receiverHome: 'local' }),
  'cpp: local mutation must be local');
must(has(ce, { kind: 'call', fn: 'opaque', expression: 'cb', resolved: false, reason: 'param' }),
  'cpp: callback call must be unresolved:param');
must(has(ce, { kind: 'throw', fn: 'partial' }), 'cpp: throw observed');

// self-observation: the observer is a function too; it must at least parse
// itself without crashing (tree-sitter on python is out of scope: cpp observer
// observes cpp, so self-analysis is the fixture itself plus the csharp tool's
// own source file for the csharp pass below).

// ---- csharp ---------------------------------------------------------------

const csProj = 'csharp/LambdaRay.Observe/LambdaRay.Observe.csproj';
spawnSync('dotnet', ['build', '-v', 'q', csProj], {
  cwd: ROOT, encoding: 'utf8',
  env: { ...process.env, NUGET_PACKAGES: resolve(ROOT, 'csharp/.cache/nuget') },
});
const cs = run('dotnet', ['run', '--no-build', '--project', csProj, '--', 'csharp/fixtures/Sample.cs'],
  { cwd: ROOT });
const se = cs.events;
must(cs.language === 'csharp', 'csharp language tag');
must(se.length > 30, `csharp too few events: ${se.length}`);

must(has(se, { kind: 'def', name: 'Hidden' }), 'csharp: def Hidden');
must(has(se, { kind: 'read', fn: 'Hidden', name: 'Discount', home: 'module' }),
  'csharp: Config.Discount must read as member state');
must(has(se, { kind: 'call', fn: 'Hidden', expression: 'Base', resolved: true }),
  'csharp: Hidden -> Base must resolve and be followed');
must(has(se, { kind: 'call', expression: 'Rng.Next', receiverHome: 'module', resolved: true }),
  'csharp: Rng.Next receiver must be a static field (module)');
must(has(se, { kind: 'call', fn: 'Writer', expression: 'xs.Add', receiverHome: 'param' }),
  'csharp: xs.Add receiver must be param');
must(has(se, { kind: 'call', fn: 'LocalMut', expression: 't.Add', receiverHome: 'local' }),
  'csharp: local mutation must be local');
must(has(se, { kind: 'call', fn: 'Opaque', expression: 'cb', resolved: false, reason: 'param' }),
  'csharp: delegate param call must be unresolved:param');
must(has(se, { kind: 'throw', fn: 'Partial' }), 'csharp: throw observed');
must(!se.some((e) => e.name === 'var'), 'csharp: var must not be a read');
// self-observation: observe the observer's own Program.cs
const self = run('dotnet', ['run', '--no-build', '--project', csProj, '--',
  'csharp/LambdaRay.Observe/Program.cs'], { cwd: ROOT });
must(self.events.length > 100, 'csharp self-observation produced too little');

// the contract is enforced, not described: every emitted event validates
// against lambdaray.v1.schema.json
const schemaErrors = [
  ...validateEvents(ce).map((e) => `cpp: ${e}`),
  ...validateEvents(se).map((e) => `csharp: ${e}`),
  ...validateEvents(self.events).map((e) => `csharp-self: ${e}`),
];
must(schemaErrors.length === 0, `schema violations:\n${schemaErrors.slice(0, 20).join('\n')}`);

console.log(`ok - cpp ${ce.length} events, csharp ${se.length} events, csharp self ${self.events.length}`);
