// e2e: drive the real observer on fixture source, assert the events it emits.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { readPurity, readContract, readDeps } from '../ts/tools/read.mjs';
import { check } from '../ts/tools/check.mjs';
import { validateEvents } from './validate-schema.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, '../ts/fixtures/sample.ts');
const OBSERVE = resolve(HERE, '../ts/tools/observe.mjs');

const evidence = JSON.parse(
  execFileSync(process.execPath, [OBSERVE, FIXTURE], { encoding: 'utf8' }));

assert.equal(evidence.language, 'ts');
const events = evidence.events;
const reading = readPurity(events, {
  hidden: { random: ['Math.random'], clock: ['Date'] },
  data: { constants: ['Math'] },
});

const findingsFor = (fn) => reading.findings
  .filter((f) => events[f.event].fn === fn)
  .map((f) => f.aspect);

const clean = (fn) => findingsFor(fn).length === 0;

// good: reads only params, returns a value -> no findings
assert.ok(clean('good'), `good should be clean, got ${JSON.stringify(findingsFor('good'))}`);

// hidden: reads module-level config (hidden input) and reaches Math.random
// through base() -> hidden-input + effect-call
assert.ok(findingsFor('hidden').includes('hidden-input'), 'hidden: missing hidden-input');
assert.ok(findingsFor('base').includes('effect-call'), 'base: missing effect-call on Math.random');

// writer: pushes into a param -> escaping write
assert.ok(findingsFor('writer').includes('escaping-write'), 'writer: missing escaping-write');

// localMut: mutates only its own array -> clean
assert.ok(clean('localMut'), `localMut should be clean, got ${JSON.stringify(findingsFor('localMut'))}`);

// opaque: calls a function passed in -> unresolved call, not a violation
assert.ok(findingsFor('opaque').includes('unresolved-call'), 'opaque: missing unresolved-call');
const uc = reading.findings.find((f) => events[f.event].fn === 'opaque' && f.aspect === 'unresolved-call');
assert.equal(uc.detail, 'param');

// partial: element access on param -> read event carries the index path
const idx = events.find((e) => e.fn === 'partial' && e.kind === 'read' && e.path?.includes('0'));
assert.ok(idx, 'partial: missing indexed read event');

// via chains: the Math.random call inside base must carry the via from hidden
const rnd = events.find((e) => e.kind === 'call' && e.target === 'Math.random');
assert.ok(rnd, 'missing Math.random call event');
assert.equal(rnd.fn, 'base');

// self-analysis: the observer eats its own source
const self = JSON.parse(execFileSync(process.execPath,
  [OBSERVE, resolve(HERE, '../ts/tools/observe.mjs')],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
assert.ok(self.events.length > 0, 'self-observation produced no events');
assert.ok(self.events.some((e) => e.kind === 'call'), 'self-observation produced no calls');

// --- dynamic layer: run the functions, runtime events join the stream ---
const RUNNABLE = resolve(HERE, '../ts/fixtures/runnable.mjs');
const dyn = [];
for (const name of ['good', 'nondet', 'partial', 'localMut'])
  dyn.push(...await check({ file: RUNNABLE, name }));
dyn.push(...await check({ file: RUNNABLE, name: 'writer' }, { cases: [[[1, 2, 3]]] }));

const dynPurity = readPurity(dyn);
const dynContract = readContract(dyn);
const has = (fn, aspect) => dynPurity.findings.some((f) => dyn[f.event].fn === fn && f.aspect === aspect)
  || dynContract.findings.some((f) => dyn[f.event].fn === fn && f.aspect === aspect);

assert.ok(!has('good', 'nondeterminism') && !has('good', 'escaping-write'), 'good should be clean dynamically');
assert.ok(has('nondet', 'nondeterminism'), 'nondet: two runs must diverge');
assert.ok(has('writer', 'escaping-write'), 'writer: mutated arg must be caught at runtime');
assert.ok(!has('localMut', 'escaping-write'), 'localMut: local mutation must not count');
assert.ok(has('partial', 'runtime-failure'), 'partial: throw on -1 must surface');

// deps reading on the fixture's static stream
const deps = readDeps(events);
assert.ok(deps.graph.nodes.length > 0, 'deps: no nodes');
assert.ok(deps.findings.some((f) => f.aspect === 'fan-in'), 'deps: no fan-in facts');

// the contract is enforced, not described: every emitted event — static,
// dynamic, self-observed — validates against lambdaray.v1.schema.json
const schemaErrors = [
  ...validateEvents(events).map((e) => `ts: ${e}`),
  ...validateEvents(dyn).map((e) => `ts-dyn: ${e}`),
  ...validateEvents(self.events).map((e) => `ts-self: ${e}`),
];
assert.equal(schemaErrors.length, 0, `schema violations:\n${schemaErrors.slice(0, 20).join('\n')}`);

console.log(`ok - ${events.length} events, ${reading.findings.length} findings, self ${self.events.length}, dynamic ${dyn.length} events`);
