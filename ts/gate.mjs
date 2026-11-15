// gate: readings -> verdict. observe says what physically happened; the
// profile says which findings block. Exit 1 on a blocking finding, 0 clean.
// usage: node gate.mjs <file> [profile.json] [--json]
//   language comes from the file extension (or profile.language).
//   profile.readings names which readings run; each may carry { block: [aspects] }.
//   no profile: every reading runs, everything is advisory, exit 0.
//   static path only: the target file is never executed.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, relative, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { observe } from './observe.mjs';
import { readPurity, readContract, readDeps } from './read.mjs';
import { repoRoot } from './repo-root.mjs';

const READINGS = { purity: readPurity, contract: readContract, deps: readDeps };
const ROOT = repoRoot(fileURLToPath(new URL('.', import.meta.url)));

// observers are discovered under the repo root, not addressed by layout:
// any <dir>/observe.py is the cpp observer, any <dir>/<dir>/*.csproj is the
// csharp one. Renaming a language dir cannot desync these.
const cppObserver = () => {
  for (const dir of readdirSync(ROOT, { withFileTypes: true }))
    if (dir.isDirectory()) {
      const script = resolve(ROOT, dir.name, 'observe.py');
      if (existsSync(script)) return script;
    }
  throw new Error('no cpp observer (*/observe.py) under repo root');
};

const csharpProject = () => {
  for (const dir of readdirSync(ROOT, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const langDir = resolve(ROOT, dir.name);
    for (const sub of readdirSync(langDir, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      const found = readdirSync(resolve(langDir, sub.name)).find((f) => f.endsWith('.csproj'));
      if (found) return resolve(langDir, sub.name, found);
    }
  }
  throw new Error('no csharp observer (*/*.csproj) under repo root');
};

const LANGS = new Map(Object.entries({
  '.ts': 'ts', '.tsx': 'ts', '.mts': 'ts', '.cts': 'ts',
  '.js': 'ts', '.mjs': 'ts', '.cjs': 'ts', '.jsx': 'ts',
  '.cs': 'csharp',
  '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp',
  '.hpp': 'cpp', '.hh': 'cpp', '.h': 'cpp', '.hxx': 'cpp',
}));

function subprocess(cmd, args, env) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, cwd: ROOT,
    env: env ?? process.env,
  });
  if (r.error || r.status !== 0)
    throw new Error(`${cmd} ${args[0]} failed: ${r.error?.message ?? ''}\n${r.stderr || r.stdout}`);
  return JSON.parse(r.stdout).events;
}

function eventsFor(file, language) {
  if (language === 'ts') return observe(resolve(file));
  if (language === 'cpp') return subprocess('python', [cppObserver(), resolve(file)]);
  if (language === 'csharp') {
    const csproj = csharpProject();
    const env = { ...process.env, NUGET_PACKAGES: resolve(dirname(dirname(csproj)), '.cache/nuget') };
    spawnSync('dotnet', ['build', '-v', 'q', csproj], { cwd: ROOT, encoding: 'utf8', env });
    return subprocess('dotnet', ['run', '--no-build', '--project', csproj, '--', resolve(file)], env);
  }
  throw new Error(`no observer for language ${language}`);
}

// the event stream is internal plumbing between observer and readings; the
// gate emits states: each finding carries its own site, nothing points back
// into the stream.
function toState(r, f, events) {
  const e = f.event != null ? events[f.event] : undefined;
  return {
    reading: r.name, aspect: f.aspect,
    fn: e?.fn, expression: e?.expression ?? e?.name,
    at: e?.at, detail: f.detail,
  };
}

export function gate(file, profile = {}) {
  const byExt = LANGS.get(extname(file).toLowerCase());
  if (byExt && profile.language && profile.language !== byExt)
    throw new Error(`profile.language ${profile.language} conflicts with ${extname(file)} (${byExt})`);
  const language = byExt ?? profile.language;
  if (!language) throw new Error(`cannot infer language of ${file}; set profile.language`);
  const events = eventsFor(file, language);
  const enabled = profile.readings ?? { purity: {}, contract: {}, deps: {} };
  const findings = Object.entries(READINGS)
    .filter(([name]) => name in enabled)
    .flatMap(([name, read]) => {
      const r = read(events, profile);
      return r.findings.map((f) => toState(r, f, events));
    });
  const blocking = findings.filter((f) => enabled[f.reading]?.block?.includes(f.aspect));
  return { target: { file, name: '<all>' }, language, findings, blocking };
}

function describe(item) {
  const where = item.at ? `${item.at.file}:${item.at.line}` : '';
  const head = `${item.fn ? `${item.fn}: ` : ''}${item.reading}/${item.aspect}` +
    `${item.expression ? ` ${item.expression}` : ''}` +
    `${item.detail ? ` (${item.detail})` : ''}`;
  return where ? `${head}\n    at ${where}` : head;
}

function report(evidence, file) {
  const { findings, blocking } = evidence;
  for (const f of findings) console.log(`  ${describe(f)}`);
  if (!findings.length) console.log('  (no findings)');
  if (blocking.length) {
    console.log(`BLOCKED ${file}:`);
    for (const b of blocking) console.log(`  ${describe(b)}`);
  } else {
    console.log(`PASS ${file}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [file, profilePath, ...flags] = process.argv.slice(2);
  if (!file) {
    console.error('usage: node gate.mjs <file> [profile.json] [--json]');
    process.exit(2);
  }
  try {
    const profile = profilePath ? JSON.parse(readFileSync(profilePath, 'utf8')) : {};
    const evidence = gate(file, profile);
    if (flags.includes('--json')) console.log(JSON.stringify(evidence, null, 1));
    else report(evidence, relative(process.cwd(), resolve(file)));
    process.exit(evidence.blocking.length ? 1 : 0);
  } catch (e) {
    console.error(`gate: ${e.message}`);
    process.exit(2);
  }
}
