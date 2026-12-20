// Item 2954 census: a fifth round of TS Gremlin chain shapes, after items 2939-2953. ONLY=<substring> runs the
// matching rows alone, each in its own process (an in-sweep row is perturbed by the ones before it, item 2949).
import { Graph } from '@lenke/core';
import {
  V,
  as_,
  both,
  count,
  dedupe,
  gt,
  group,
  groupCount,
  has,
  hasLabel,
  in_,
  limit,
  max,
  out,
  outE,
  path,
  project,
  select,
  simplePath,
  sum,
  traversal,
  union,
  values,
  where,
  neq,
  run,
} from '@lenke/gremlin';

const g = new Graph();
const N = 50000;

for (let i = 0; i < N; i++) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties: i % 7 === 0 ? { n: i } : { k: i % 97, n: i },
  });
}

for (let e = 0; e < N * 4; e++) {
  const i = e % N;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${(i * 7 + 3 + Math.floor(e / N) * 2654435761) % N}`)!,
    labels: ['E'],
    properties: { w: e % 5 },
  });
}

const x3 = () => [out('E'), out('E'), out('E')];
const shapes: [string, ReturnType<typeof traversal>][] = [
  [
    'as(a) both x2 select(a).groupCount().by(k)',
    traversal(V(), as_('a'), both('E'), both('E'), select('a'), groupCount().by('k')),
  ],
  ['both x3 values(n).max()', traversal(V(), both('E'), both('E'), both('E'), values('n'), max())],
  ['x3 groupCount().by(label)', traversal(V(), ...x3(), groupCount().by(traversal(values('k'))))],
  [
    'x1 has(n,gt) x2 values(n).sum()',
    traversal(V(), out('E'), has('n', gt(25000)), out('E'), out('E'), values('n'), sum()),
  ],
  ['x3 has(n,gt) count()', traversal(V(), ...x3(), has('n', gt(25000)), count())],
  ['x3 dedup().values(n).sum()', traversal(V(), ...x3(), dedupe(), values('n'), sum())],
  ['x3 limit(10).values(n)', traversal(V(), ...x3(), limit(10), values('n'))],
  ['x3 path().count()', traversal(V(), ...x3(), path(), count())],
  ['x3 simplePath().count()', traversal(V(), ...x3(), simplePath(), count())],
  [
    'as(a) x2 where(neq(a)).count()',
    traversal(V(), as_('a'), out('E'), out('E'), where(neq('a')), count()),
  ],
  [
    'x2 project(n,k).by(n).by(k) limit 5',
    traversal(V(), out('E'), out('E'), project('n', 'k').by('n').by('k'), limit(5)),
  ],
  [
    'union(out,in) x2 count()',
    traversal(V(), union(traversal(out('E')), traversal(in_('E'))), out('E'), count()),
  ],
  ['outE x1 inV-less values(w).sum()', traversal(V(), out('E'), outE('E'), values('w'), sum())],
  ['x2 outE values(w).sum()', traversal(V(), out('E'), out('E'), outE('E'), values('w'), sum())],
  ['x3 group().by(k).by(count())', traversal(V(), ...x3(), group().by('k').by(count()))],
  ['hasLabel(Q) x3 values(n).sum()', traversal(V(), hasLabel('Q'), ...x3(), values('n'), sum())],
  ['x3 values(n).max() (ctl)', traversal(V(), ...x3(), values('n'), max())],
];

for (const [name, t] of shapes.filter(([n]) => n.includes(process.env.ONLY ?? ''))) {
  const f = () => [...run(t, g)];
  const ts: number[] = [];

  try {
    f();
  } catch (error) {
    console.log(name.padEnd(44), 'RAISES', String(error).slice(0, 60));
    continue;
  }

  for (let r = 0; r < 3; r++) {
    const s = performance.now();

    f();
    ts.push(performance.now() - s);
  }

  ts.sort((x, y) => x - y);
  console.log(
    name.padEnd(44),
    ts[1].toFixed(1).padStart(9),
    'ms',
    JSON.stringify(f(), (_k, v: unknown) => (v instanceof Map ? v.size : v)).slice(0, 30),
  );
}
