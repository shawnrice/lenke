// Item 3010 census: a tenth round of TS Gremlin shapes, after items 2994-3009. ONLY=<substring> runs the matching
// rows alone, each in its own process (an in-sweep row is perturbed by the ones before it, item 2949).
import { Graph } from '@lenke/core';
import {
  V,
  both,
  count,
  dedupe,
  Order,
  group,
  groupCount,
  gt,
  has,
  hasLabel,
  in_,
  inV,
  limit,
  mean,
  order,
  out,
  outE,
  run,
  sum,
  traversal,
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
  ['out().in().count()', traversal(V(), hasLabel('Q'), out('E'), in_('E'), count())],
  ['both().both().count()', traversal(V(), hasLabel('Q'), both('E'), both('E'), count())],
  ['out().has(k, gt(50)).count()', traversal(V(), out('E'), has('k', gt(50)), count())],
  [
    'out().where(out().has(k,1)).count()',
    traversal(V(), out('E'), where(traversal(out('E'), has('k', 1))), count()),
  ],
  [
    'group().by(k).by(out().count())',
    traversal(
      V(),
      hasLabel('Q'),
      group()
        .by('k')
        .by(traversal(out('E'), count())),
    ),
  ],
  [
    'out().out().values(n).mean()',
    traversal(V(), hasLabel('Q'), out('E'), out('E'), values('n'), mean()),
  ],
  ['outE().inV().out().count()', traversal(V(), outE('E'), inV(), out('E'), count())],
  [
    'Q out().out().dedup().count()',
    traversal(V(), hasLabel('Q'), out('E'), out('E'), dedupe(), count()),
  ],
  [
    'order().by(out().count(), desc).limit(5)',
    traversal(V(), order().by(traversal(out('E'), count()), Order.desc), limit(5)),
  ],
  ['out().groupCount().by(label)', traversal(V(), out('E'), out('E'), groupCount())],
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
