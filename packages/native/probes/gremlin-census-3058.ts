// Item 3058 census (TS Gremlin, 200,000 vertices / fanout 8): the NEIGHBOURS of shapes items 2988-3030 took — other
// spellings, projections instead of counts, one hop instead of two. ONLY=<substring> selects rows.
import { Graph } from '@lenke/core';
import {
  Order,
  V,
  both,
  count,
  dedupe,
  group,
  groupCount,
  gt,
  has,
  hasLabel,
  in_,
  inE,
  is,
  limit,
  local,
  max,
  mean,
  not,
  order,
  out,
  outE,
  repeat,
  run,
  sum,
  traversal,
  values,
  where,
} from '@lenke/gremlin';

const g = new Graph();
const N = Number(process.env.N ?? 200000);

for (let i = 0; i < N; i++) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties: i % 7 === 0 ? { n: i } : { k: i % 97, n: i },
  });
}

for (let e = 0; e < N * 8; e++) {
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
    'out()x2.values(k).dedup().count()',
    traversal(V(), out('E'), out('E'), values('k'), dedupe(), count()),
  ],
  ['out()x2.dedup().count()', traversal(V(), out('E'), out('E'), dedupe(), count())],
  ['out().values(k).groupCount()', traversal(V(), out('E'), values('k'), groupCount())],
  ['out()x2.values(k).groupCount()', traversal(V(), out('E'), out('E'), values('k'), groupCount())],
  ['out().groupCount().by(k)', traversal(V(), out('E'), groupCount().by('k'))],
  ['out()x2.values(n).mean()', traversal(V(), out('E'), out('E'), values('n'), mean())],
  ['out()x2.values(n).max()', traversal(V(), out('E'), out('E'), values('n'), max())],
  [
    'Q out()x2.values(k).dedup()',
    traversal(V(), hasLabel('Q'), out('E'), out('E'), values('k'), dedupe()),
  ],
  ['out()x2.has(k,1).count()', traversal(V(), out('E'), out('E'), has('k', 1), count())],
  ['out().has(k,1).out().count()', traversal(V(), out('E'), has('k', 1), out('E'), count())],
  [
    'where(out().has(k,1)).count()',
    traversal(V(), where(traversal(out('E'), has('k', 1))), count()),
  ],
  ['not(out().has(k,1)).count()', traversal(V(), not(traversal(out('E'), has('k', 1))), count())],
  [
    'out()x2.order().by(n,desc).limit(10)',
    traversal(V(), out('E'), out('E'), order().by('n', Order.desc), limit(10), values('n')),
  ],
  [
    'order().by(n,desc).limit(10)',
    traversal(V(), order().by('n', Order.desc), limit(10), values('n')),
  ],
  ['outE().values(w).groupCount()', traversal(V(), outE('E'), values('w'), groupCount())],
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
    'group().by(k).by(out().values(n).max())',
    traversal(
      V(),
      group()
        .by('k')
        .by(traversal(out('E'), values('n'), max())),
    ),
  ],
  [
    'local(out().values(n).max()).sum()',
    traversal(V(), local(traversal(out('E'), values('n'), max())), sum()),
  ],
  ['out().inE().count()', traversal(V(), out('E'), inE('E'), count())],
  ['both().dedup().count()', traversal(V(), both('E'), dedupe(), count())],
  [
    'repeat(out()).times(2).dedup().count()',
    traversal(V(), repeat(traversal(out('E'))).times(2), dedupe(), count()),
  ],
  [
    'out()x2.where(values(k).is(gt(50))).count()',
    traversal(V(), out('E'), out('E'), where(traversal(values('k'), is(gt(50)))), count()),
  ],
  ['in().out().count()', traversal(V(), in_('E'), out('E'), count())],
  [
    'out()x2.groupCount().by(k) (ctl, item 3029)',
    traversal(V(), out('E'), out('E'), groupCount().by('k')),
  ],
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

  for (let r = 0; r < 2; r++) {
    const s = performance.now();

    f();
    ts.push(performance.now() - s);
  }

  ts.sort((x, y) => x - y);
  console.log(
    name.padEnd(46),
    ts[0].toFixed(1).padStart(9),
    'ms',
    JSON.stringify(f(), (_k, v: unknown) => (v instanceof Map ? v.size : v)).slice(0, 30),
  );
}
