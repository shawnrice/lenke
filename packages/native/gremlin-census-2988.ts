// Item 2988 census: an eighth round of TS Gremlin shapes, after items 2968-2987. ONLY=<substring> runs the matching
// rows alone, each in its own process (an in-sweep row is perturbed by the ones before it, item 2949).
import { Graph } from '@lenke/core';
import {
  Order,
  V,
  as_,
  both,
  coalesce,
  count,
  dedupe,
  fold,
  groupCount,
  gt,
  hasLabel,
  in_,
  is,
  limit,
  local,
  mean,
  order,
  out,
  outE,
  project,
  repeat,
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

const shapes: [string, ReturnType<typeof traversal>][] = [
  [
    'groupCount().by(out.count) (out-degree hist)',
    traversal(V(), groupCount().by(traversal(out('E'), count()))),
  ],
  [
    'groupCount().by(in.count) (in-degree hist)',
    traversal(V(), groupCount().by(traversal(in_('E'), count()))),
  ],
  [
    'where(out.count.is(gt 4)).count()',
    traversal(V(), where(traversal(out('E'), count(), is(gt(4)))), count()),
  ],
  [
    'where(in.count.is(gt 4)).count()',
    traversal(V(), where(traversal(in_('E'), count(), is(gt(4)))), count()),
  ],
  ['local(out.count).sum()', traversal(V(), local(traversal(out('E'), count())), sum())],
  [
    'project(o,i).by(out.count).by(in.count) limit 1',
    traversal(
      V(),
      project('o', 'i')
        .by(traversal(out('E'), count()))
        .by(traversal(in_('E'), count())),
      limit(1),
    ),
  ],
  [
    'order().by(in.count, desc).limit(5)',
    traversal(V(), order().by(traversal(in_('E'), count()), Order.desc), limit(5), values('n')),
  ],
  [
    'repeat(out).times(3).dedup().count()',
    traversal(V(), hasLabel('Q'), repeat(traversal(out('E'))).times(3), dedupe(), count()),
  ],
  [
    'union(out,in).count()',
    traversal(V(), hasLabel('Q'), union(traversal(out('E')), traversal(in_('E'))), count()),
  ],
  [
    'union(out,in).dedup().count()',
    traversal(
      V(),
      hasLabel('Q'),
      union(traversal(out('E')), traversal(in_('E'))),
      dedupe(),
      count(),
    ),
  ],
  [
    'coalesce(out.out, in).count()',
    traversal(
      V(),
      hasLabel('Q'),
      coalesce(traversal(out('E'), out('E')), traversal(in_('E'))),
      count(),
    ),
  ],
  [
    'outE.values(w).mean() grouped? no: x2 mean',
    traversal(V(), out('E'), outE('E'), values('w'), mean()),
  ],
  [
    'both.both.dedup().count()',
    traversal(V(), hasLabel('Q'), both('E'), both('E'), dedupe(), count()),
  ],
  [
    'as(a).out.out.where(neq a) select(a) dedup count',
    traversal(V(), as_('a'), out('E'), out('E'), select('a'), dedupe(), count()),
  ],
  ['x2 values(n).fold() (one list)', traversal(V(), out('E'), out('E'), values('n'), fold())],
  ['x3 values(n).sum() (ctl)', traversal(V(), out('E'), out('E'), out('E'), values('n'), sum())],
];

for (const [name, t] of shapes.filter(([n]) => n.includes(process.env.ONLY ?? ''))) {
  const f = () => [...run(t, g)];
  const ts: number[] = [];

  try {
    f();
  } catch (error) {
    console.log(name.padEnd(50), 'RAISES', String(error).slice(0, 60));
    continue;
  }

  for (let r = 0; r < 3; r++) {
    const s = performance.now();

    f();
    ts.push(performance.now() - s);
  }

  ts.sort((x, y) => x - y);
  console.log(
    name.padEnd(50),
    ts[1].toFixed(1).padStart(9),
    'ms',
    JSON.stringify(f(), (_k, v: unknown) => (v instanceof Map ? v.size : v)).slice(0, 30),
  );
}
