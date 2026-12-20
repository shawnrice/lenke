// Item 3015 census: an eleventh round of TS Gremlin shapes, after items 3010-3014. ONLY=<substring> runs the matching
// rows alone, each in its own process (an in-sweep row is perturbed by the ones before it, item 2949).
import { Graph } from '@lenke/core';
import {
  V,
  count,
  dedupe,
  group,
  gt,
  has,
  hasLabel,
  in_,
  is,
  limit,
  max,
  order,
  out,
  outE,
  repeat,
  run,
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
    'out().out().has(n, gt(25000)).count()',
    traversal(V(), out('E'), out('E'), has('n', gt(25000)), count()),
  ],
  [
    'repeat(out()).times(3).count()',
    traversal(V(), hasLabel('Q'), repeat(traversal(out('E'))).times(3), count()),
  ],
  [
    'out().where(in().count().is(gt(5))).count()',
    traversal(V(), out('E'), where(traversal(in_('E'), count(), is(gt(5)))), count()),
  ],
  [
    'out().out().values(k).dedup().count()',
    traversal(V(), out('E'), out('E'), values('k'), dedupe(), count()),
  ],
  [
    'union(out(), in()).count()',
    traversal(V(), union(traversal(out('E')), traversal(in_('E'))), count()),
  ],
  [
    'group().by(k).by(outE().values(w).sum())',
    traversal(
      V(),
      group()
        .by('k')
        .by(traversal(outE('E'), values('w'), sum())),
    ),
  ],
  [
    'out().order().by(n).limit(5)',
    traversal(V(), out('E'), order().by('n'), limit(5), values('n')),
  ],
  ['has(k,1).out().out().count()', traversal(V(), has('k', 1), out('E'), out('E'), count())],
  ['out().out().values(n).max()', traversal(V(), out('E'), out('E'), values('n'), max())],
  [
    'union(out(), in()).values(n).sum()',
    traversal(
      V(),
      hasLabel('Q'),
      union(traversal(out('E')), traversal(in_('E'))),
      values('n'),
      sum(),
    ),
  ],
  ['x3 values(n).sum() (ctl)', traversal(V(), out('E'), out('E'), out('E'), values('n'), sum())],
];

for (const [name, t] of shapes.filter(([n]) => n.includes(process.env.ONLY ?? ''))) {
  const f = () => [...run(t, g)];
  const ts: number[] = [];

  try {
    f();
  } catch (error) {
    console.log(name.padEnd(46), 'RAISES', String(error).slice(0, 60));
    continue;
  }

  for (let r = 0; r < 3; r++) {
    const s = performance.now();

    f();
    ts.push(performance.now() - s);
  }

  ts.sort((x, y) => x - y);
  console.log(
    name.padEnd(46),
    ts[1].toFixed(1).padStart(9),
    'ms',
    JSON.stringify(f(), (_k, v: unknown) => (v instanceof Map ? v.size : v)).slice(0, 30),
  );
}
