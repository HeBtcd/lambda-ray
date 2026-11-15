#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, relative, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { observe } from './observe.js';
import { readPurity, readContract, readDeps } from './read.js';

const READINGS = { purity: readPurity, contract: readContract, deps: readDeps };
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const LANGS = {
  '.ts': 'ts', '.tsx': 'ts', '.mts': 'ts', '.cts': 'ts',
  '.js': 'ts', '.mjs': 'ts', '.cjs': 'ts', '.jsx': 'ts',
  '.cs': 'csharp',
  '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hh': 'cpp', '.h': 'cpp', '.hxx': 'cpp',
};

function subprocess(cmd, args, env) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, cwd: ROOT, env: env ?? process.env });
  if (r.error || r.status !== 0) throw new Error(`${cmd} ${args[0]} failed: ${r.error?.message ?? ''}\n${r.stderr || r.stdout}`);
  return JSON.parse(r.stdout).events;
}

function eventsFor(file, lang) {
  if (lang === 'ts') return observe(resolve(file), process.cwd());
  if (lang === 'cpp') return subprocess('python', [resolve(ROOT, 'src/cpp/observe.py'), resolve(file)]);
  if (lang === 'csharp') {
    const csproj = resolve(ROOT, 'src/csharp/LambdaRay.Observe/LambdaRay.Observe.csproj');
    return subprocess('dotnet', ['run', '--project', csproj, '--', resolve(file)], { ...process.env, NUGET_PACKAGES: resolve(ROOT, 'src/.cache/nuget') });
  }
  throw new Error(`no observer for ${lang}`);
}

export function gate(file, profile = {}) {
  const byExt = LANGS[extname(file).toLowerCase()];
  if (byExt && profile.language && profile.language !== byExt)
    throw new Error(`profile.language ${profile.language} conflicts with ${extname(file)} (${byExt})`);
  const language = byExt ?? profile.language;
  if (!language) throw new Error(`no observer for ${file}`);
  const events = eventsFor(file, language);
  const enabled = profile.readings ?? { purity: {}, contract: {}, deps: {} };
  const findings = Object.entries(READINGS).filter(([n]) => n in enabled).flatMap(([n, read]) => {
    const r = read(events, profile);
    return r.findings.map((f) => {
      const e = f.event != null ? events[f.event] : undefined;
      return { reading: r.name, aspect: f.aspect, fn: e?.fn, expression: e?.expression ?? e?.name, at: e?.at, detail: f.detail };
    });
  });
  return { target: { file, name: '<all>' }, language, findings, blocking: findings.filter((f) => enabled[f.reading]?.block?.includes(f.aspect)) };
}

const fmt = (i) => `${i.fn ? `${i.fn}: ` : ''}${i.reading}/${i.aspect}${i.expression ? ` ${i.expression}` : ''}${i.detail ? ` (${i.detail})` : ''}${i.at ? `\n    at ${i.at.file}:${i.at.line}` : ''}`;

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`usage: lambda-ray <file> [profile.json] [--json]
readings:
  purity:   hidden-input, escaping-write, effect-call, unresolved-call, time-channel
  contract: throw-site, catch-site, indexed-access, unbounded-loop
  deps:     cycle, fan-in, unresolved-edges
profile: { "readings": { "purity": { "block": ["hidden-input", "escaping-write"] } } }`);
    process.exit(0);
  }
  const [file, profilePath] = args.filter((a) => !a.startsWith('-'));
  if (!file) { console.error('usage: lambda-ray <file> [profile.json] [--json]'); process.exit(2); }
  try {
    const ev = gate(file, profilePath ? JSON.parse(readFileSync(profilePath, 'utf8')) : {});
    if (args.includes('--json')) console.log(JSON.stringify(ev, null, 1));
    else {
      for (const f of ev.findings) console.log(`  ${fmt(f)}`);
      if (!ev.findings.length) console.log('  (no findings)');
      console.log(ev.blocking.length ? `BLOCKED ${relative(process.cwd(), resolve(file))}:\n${ev.blocking.map((b) => `  ${fmt(b)}`).join('\n')}` : `PASS ${relative(process.cwd(), resolve(file))}`);
    }
    process.exit(ev.blocking.length ? 1 : 0);
  } catch (e) { console.error(`gate: ${e.message}`); process.exit(2); }
}
