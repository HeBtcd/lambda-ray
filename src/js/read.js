const MUTATING = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'set', 'add', 'delete', 'clear']);
const NONLOCAL = new Set(['closure', 'module', 'global', 'import', 'unknown']);
const matches = (target, list) => list.some((p) => target === p || target.startsWith(`${p}.`) || target.startsWith(`${p}(`));

export function readPurity(events, profile = {}) {
  const hidden = profile.hidden ?? {};
  const constants = new Set(profile.data?.constants ?? []);
  const mutating = new Set([...MUTATING, ...(profile.data?.mutators ?? [])]);
  const findings = [];
  events.forEach((e, i) => {
    if (e.kind === 'read' && NONLOCAL.has(e.home) && !['function', 'type'].includes(e.binding) && !constants.has(e.name))
      return findings.push({ aspect: 'hidden-input', event: i });
    if (e.kind === 'write' && ((NONLOCAL.has(e.home) && e.home !== 'param') || (e.home === 'param' && (e.path?.length ?? 0) > 0)))
      return findings.push({ aspect: 'escaping-write', event: i });
    if (e.kind === 'call' && e.resolved === false) {
      findings.push({ aspect: 'unresolved-call', event: i, detail: e.reason });
      if (e.receiverHome && e.receiverHome !== 'local' && mutating.has(e.path?.at(-1)))
        findings.push({ aspect: 'escaping-write', event: i, detail: 'unresolved callee' });
      return;
    }
    if (e.kind === 'call' && e.resolved) {
      const cat = Object.keys(hidden).find((c) => matches(e.target, hidden[c]));
      if (cat) return findings.push({ aspect: 'effect-call', event: i, detail: cat });
      if (e.receiverHome && e.receiverHome !== 'local' && mutating.has(e.path?.at(-1)))
        findings.push({ aspect: 'escaping-write', event: i });
    }
    if (e.kind === 'suspend') findings.push({ aspect: 'time-channel', event: i });
  });
  return { name: 'purity', findings };
}

export function readContract(events) {
  const findings = [];
  events.forEach((e, i) => {
    if (e.kind === 'throw') findings.push({ aspect: 'throw-site', event: i });
    if (e.kind === 'branch' && e.branchKind === 'catch') findings.push({ aspect: 'catch-site', event: i });
    if (e.kind === 'read' && (e.path?.length ?? 0) > 0 && (e.home === 'param' || e.home === 'unknown'))
      findings.push({ aspect: 'indexed-access', event: i });
    if ((e.kind === 'loop' && ['while', 'do'].includes(e.loopKind)) || e.kind === 'recursion')
      findings.push({ aspect: 'unbounded-loop', event: i });
  });
  return { name: 'contract', findings };
}

export function readDeps(events) {
  const nodes = new Set(events.filter((e) => e.kind === 'def').map((e) => e.name));
  const edges = new Map();
  let unresolved = 0;
  for (const e of events) {
    if (e.kind !== 'call') continue;
    if (e.resolved && nodes.has(e.target) && e.target !== e.fn) {
      if (!edges.has(e.fn)) edges.set(e.fn, new Set());
      edges.get(e.fn).add(e.target);
    } else if (e.resolved === false) unresolved++;
  }
  const index = new Map(), low = new Map(), onStack = new Set(), stack = [], sccs = [];
  let counter = 0;
  for (const v0 of nodes) {
    if (index.has(v0)) continue;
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
  }
  const fanIn = new Map();
  for (const [, tos] of edges) for (const to of tos) fanIn.set(to, (fanIn.get(to) ?? 0) + 1);
  const findings = [
    ...sccs.map((scc) => ({ aspect: 'cycle', detail: scc.join(' -> ') })),
    ...[...fanIn].map(([fn, c]) => ({ aspect: 'fan-in', detail: `${fn}: ${c}` })),
    ...(unresolved > 0 ? [{ aspect: 'unresolved-edges', detail: `${unresolved} call targets could not be resolved` }] : []),
  ];
  return { name: 'deps', findings, graph: { nodes: [...nodes], edges: [...edges].map(([f, t]) => [f, [...t]]) } };
}
