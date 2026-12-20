// Item 2961 census: a sixth round of TS Gremlin shapes, after items 2939-2960. ONLY=<substring> runs the matching
// rows alone, each in its own process (an in-sweep row is perturbed by the ones before it, item 2949).
import { Graph } from '@lenke/core';
import {
  Order,
  V,
  as_,
  count,
  dedupe,
  group,
  groupCount,
  gt,
  has,
  hasLabel,
  in_,
  inV,
  is,
  limit,
  local,
  neq,
  order,
  out,
  outE,
  project,
  run,
  select,
  sum,
  traversal,
  union,
  values,
  where,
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

const fof = () => [as_('a'), out('E'), out('E'), where(neq('a'))];
const shapes: [string, ReturnType<typeof traversal>][] = [
  ['fof dedup().count()', traversal(V(), ...fof(), dedupe(), count())],
  ['fof values(n).sum()', traversal(V(), ...fof(), values('n'), sum())],
  ['fof groupCount().by(k)', traversal(V(), ...fof(), groupCount().by('k'))],
  [
    '3-hop where(neq(a)).count()',
    traversal(V(), as_('a'), out('E'), out('E'), out('E'), where(neq('a')), count()),
  ],
  [
    'order().by(out().count(),desc).limit(10)',
    traversal(V(), order().by(traversal(out('E'), count()), Order.desc), limit(10), values('n')),
  ],
  [
    'project(d).by(out().count()) limit 5',
    traversal(V(), project('d').by(traversal(out('E'), count())), limit(5)),
  ],
  [
    'group().by(k).by(out().count())',
    traversal(
      V(),
      group()
        .by('k')
        .by(traversal(out('E'), count())),
    ),
  ],
  [
    'where(out().count().is(gt(4))).count()',
    traversal(V(), where(traversal(out('E'), count(), is(gt(4)))), count()),
  ],
  ['local(out().count()).sum()', traversal(V(), local(traversal(out('E'), count())), sum())],
  [
    'union(out,in).dedup().count()',
    traversal(V(), union(traversal(out('E')), traversal(in_('E'))), dedupe(), count()),
  ],
  [
    'outE.has(w,gt).inV x2 count()',
    traversal(V(), outE('E'), has('w', gt(2)), inV(), outE('E'), has('w', gt(2)), inV(), count()),
  ],
  ['x2 hasLabel(Q).count()', traversal(V(), out('E'), out('E'), hasLabel('Q'), count())],
  [
    'x2 order().by(n).limit(5).values(n)',
    traversal(V(), out('E'), out('E'), order().by('n'), limit(5), values('n')),
  ],
  [
    'as(a) x2 select(a).dedup().count()',
    traversal(V(), as_('a'), out('E'), out('E'), select('a'), dedupe(), count()),
  ],
  ['x3 values(n).max() (ctl)', traversal(V(), out('E'), out('E'), out('E'), values('n'), sum())],
];

void group;
void groupCount;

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
