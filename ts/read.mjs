// readings: projections over the event stream. Events record what physically
// happened; readings decide what it means. Same events, different questions.

const MUTATING_METHODS = new Set([
  // js/ts containers
  'push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse',
  'fill', 'copyWithin', 'set', 'add', 'delete', 'clear',
  // cross-language: csharp collections, cpp containers, generic mutators
  'Add', 'AddRange', 'Insert', 'Remove', 'RemoveAt', 'RemoveAll', 'Clear', 'Sort',
  'push_back', 'push_front', 'pop_back', 'pop_front', 'emplace_back', 'emplace_front',
  'insert', 'erase', 'append', 'extend', 'put',
]);

const NONLOCAL = new Set(['closure', 'module', 'global', 'import', 'unknown']);

function matchesList(target, list) {
  return list.some((p) => target === p || target.startsWith(`${p}.`) || target.startsWith(`${p}(`));
}

export function readPurity(events, profile = {}) {
  const hidden = profile.hidden ?? {};
  const constants = new Set(profile.data?.constants ?? []);
  const mutating = new Set([...MUTATING_METHODS, ...(profile.data?.mutators ?? [])]);
  const findings = [];

  events.forEach((e, i) => {
    if (e.kind === 'read'
        && NONLOCAL.has(e.home)
        && !['function', 'type'].includes(e.binding)
        && !constants.has(e.name)) {
      findings.push({ aspect: 'hidden-input', event: i });
      return;
    }
    if (e.kind === 'write'
        && (NONLOCAL.has(e.home) && e.home !== 'param'
          || (e.home === 'param' && (e.path?.length ?? 0) > 0))) {
      findings.push({ aspect: 'escaping-write', event: i });
      return;
    }
    if (e.kind === 'call' && e.resolved === false) {
      findings.push({ aspect: 'unresolved-call', event: i, detail: e.reason });
      const method = e.path?.at(-1);
      if (e.receiverHome && e.receiverHome !== 'local' && mutating.has(method))
        findings.push({ aspect: 'escaping-write', event: i, detail: 'unresolved callee' });
      return;
    }
    if (e.kind === 'call' && e.resolved) {
      const cat = Object.keys(hidden).find((c) => matchesList(e.target, hidden[c]));
      if (cat) {
        findings.push({ aspect: 'effect-call', event: i, detail: cat });
        return;
      }
      const method = e.path?.at(-1);
      if (e.receiverHome && e.receiverHome !== 'local' && mutating.has(method))
        findings.push({ aspect: 'escaping-write', event: i });
    }
    if (e.kind === 'diverge')
      findings.push({ aspect: 'nondeterminism', event: i });
    if (e.kind === 'mutated')
      findings.push({ aspect: 'escaping-write', event: i, detail: 'proved at runtime' });
    if (e.kind === 'suspend')
      findings.push({ aspect: 'time-channel', event: i });
  });

  return { name: 'purity', findings };
}

// contract reading: what does the function promise, where does it fail?
// Facts only: throw sites, catches, indexed access on params, unbounded
// loops. "Is Option better than throw" is the judge's question, not ours.

export function readContract(events) {
  const findings = [];
  events.forEach((e, i) => {
    if (e.kind === 'throw')
      findings.push({ aspect: 'throw-site', event: i });
    if (e.kind === 'branch' && e.branchKind === 'catch')
      findings.push({ aspect: 'catch-site', event: i });
    if (e.kind === 'read' && (e.path?.length ?? 0) > 0 && (e.home === 'param' || e.home === 'unknown'))
      findings.push({ aspect: 'indexed-access', event: i });
    if (e.kind === 'loop' && ['while', 'do', 'recursion'].includes(e.loopKind))
      findings.push({ aspect: 'unbounded-loop', event: i });
    if (e.kind === 'threw')
      findings.push({ aspect: 'runtime-failure', event: i, detail: e.detail });
  });
  return { name: 'contract', findings };
}

// deps reading: call graph facts. Edges, cycles (SCC), fan-in counts.
// A cycle is reported as a fact with its member path; whether it is a
// stable abstraction or a tangle is the judge's question.

export function readDeps(events) {
  const nodes = new Set(events.filter((e) => e.kind === 'def').map((e) => e.name));
  const edges = new Map();
  let unresolved = 0;
  events.forEach((e) => {
    if (e.kind !== 'call') return;
    if (e.resolved && nodes.has(e.target) && e.target !== e.fn) {
      if (!edges.has(e.fn)) edges.set(e.fn, new Set());
      edges.get(e.fn).add(e.target);
    } else if (e.resolved === false) unresolved++;
  });

  // Tarjan SCC, iterative
  const index = new Map(), low = new Map(), onStack = new Set(), stack = [], sccs = [];
  let counter = 0;
  const strongconnect = (v0) => {
    const work = [[v0, 0]];
    while (work.length) {
      const [v, pi] = work.at(-1);
      if (pi === 0) { index.set(v, counter); low.set(v, counter); counter++; stack.push(v); onStack.add(v); }
      const succs = [...(edges.get(v) ?? [])];
      if (pi < succs.length) {
        work.at(-1)[1]++;
        const w = succs[pi];
        if (!index.has(w)) work.push([w, 0]);
        else if (onStack.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
      } else {
        if (low.get(v) === index.get(v)) {
          const scc = [];
          for (;;) { const w = stack.pop(); onStack.delete(w); scc.push(w); if (w === v) break; }
          if (scc.length > 1) sccs.push(scc);
        }
        work.pop();
        if (work.length) low.set(work.at(-1)[0], Math.min(low.get(work.at(-1)[0]), low.get(v)));
      }
    }
  };
  for (const n of nodes) if (!index.has(n)) strongconnect(n);

  const fanIn = new Map();
  for (const [from, tos] of edges) for (const to of tos) fanIn.set(to, (fanIn.get(to) ?? 0) + 1);

  const findings = [];
  sccs.forEach((scc) => findings.push({ aspect: 'cycle', detail: scc.join(' -> ') }));
  fanIn.forEach((count, fn) => findings.push({ aspect: 'fan-in', detail: `${fn}: ${count}` }));
  if (unresolved > 0) findings.push({ aspect: 'unresolved-edges', detail: `${unresolved} call targets could not be resolved` });
  return { name: 'deps', findings, graph: { nodes: [...nodes], edges: [...edges].map(([f, t]) => [f, [...t]]) } };
}
