// dynamic layer: run the function, emit runtime events into the same stream.
// Static events say what the code does; dynamic events say what it did.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

// canonical: deterministic serialization for equality (sorted keys).
export const canon = (v) => JSON.stringify(v, (_k, x) =>
  x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]]))
    : x);

const POOL = [0, 1, -1, 42, '', 'x', [], [1, 2], {}, { a: 1 }, null, true];

function genInputs(arity, cases) {
  if (cases) return cases;
  const picks = POOL.slice(0, 6);
  return picks.map((v) => Array.from({ length: arity }, (_, i) => (i === 0 ? v : picks[(i + 1) % picks.length])));
}

// check(fn) -> runtime events. fn is { file, name }; arity from fn.length.
export async function check({ file, name }, opts = {}) {
  const mod = await import(pathToFileURL(resolve(file)).href);
  const fn = mod[name];
  if (typeof fn !== 'function') throw new Error(`${name} is not exported from ${file}`);
  const events = [];
  const ev = (base) => events.push({ source: 'dynamic', fn: name, via: [], at: { file, line: 0, col: 0 }, ...base });

  for (const args of genInputs(fn.length, opts.cases)) {
    const before = args.map((a) => {
      try { return canon(a); } catch { return '<unserializable>'; }
    });
    let r1, r2, threw;
    try { r1 = fn(...args); } catch (e) { threw = e; }
    if (threw) {
      ev({ kind: 'threw', expression: `${name}(${args.map((a) => canon(a)).join(',')})`, detail: String(threw).slice(0, 120) });
      continue;
    }
    try { r2 = fn(...args); } catch (e) { threw = e; }
    const after = args.map((a) => {
      try { return canon(a); } catch { return '<unserializable>'; }
    });
    if (threw) {
      ev({ kind: 'threw', expression: `${name}(…second run)`, detail: 'threw on second run only' });
      continue;
    }
    ev({ kind: 'exec', expression: `${name}(${args.map((a) => canon(a)).join(',')})`, name: canon(r1).slice(0, 80) });
    if (canon(r1) !== canon(r2))
      ev({ kind: 'diverge', expression: `${name}(same args, two runs)`, detail: `${canon(r1).slice(0, 60)} != ${canon(r2).slice(0, 60)}` });
    args.forEach((a, i) => {
      if (before[i] !== after[i])
        ev({ kind: 'mutated', name: `arg${i}`, expression: `${before[i].slice(0, 60)} -> ${after[i].slice(0, 60)}` });
    });
  }
  return events;
}

if (process.argv[1] && process.argv[1].endsWith('check.mjs')) {
  const [file, name] = process.argv.slice(2);
  const events = await check({ file, name });
  console.log(JSON.stringify(events, null, 1));
}
