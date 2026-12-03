// Item 2944 census: a third round of TS Gremlin chain shapes, after items 2939-2943.
import { Graph } from '@lenke/core';
import {
  V,
  as_,
  count,
  group,
  groupCount,
  gt,
  has,
  hasLabel,
  max,
  out,
  outE,
  inV,
  repeat,
  run,
  select,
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
    labels: ['P'],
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

const hops = [out('E'), out('E'), out('E')];
const shapes: [string, ReturnType<typeof traversal>][] = [
  [
    'repeat(out).times(3).count()',
    traversal(V(), hasLabel('P'), repeat(out('E')).times(3), count()),
  ],
  [
    'repeat(out).times(3).values(n).sum()',
    traversal(V(), hasLabel('P'), repeat(out('E')).times(3), values('n'), sum()),
  ],
  [
    'repeat(out).times(3).groupCount().by(k)',
    traversal(V(), hasLabel('P'), repeat(out('E')).times(3), groupCount().by('k')),
  ],
  [
    'as(a) x3 select(a).group().by(k).by(count())',
    traversal(V(), hasLabel('P'), as_('a'), ...hops, select('a'), group().by('k').by(count())),
  ],
  [
    'as(a) x3 select(a).values(n).sum()',
    traversal(V(), hasLabel('P'), as_('a'), ...hops, select('a'), values('n'), sum()),
  ],
  [
    'as(a) x3 select(a).count()',
    traversal(V(), hasLabel('P'), as_('a'), ...hops, select('a'), count()),
  ],
  [
    'x1 as(b) x2 select(b).groupCount().by(k)',
    traversal(
      V(),
      hasLabel('P'),
      out('E'),
      as_('b'),
      out('E'),
      out('E'),
      select('b'),
      groupCount().by('k'),
    ),
  ],
  [
    'x3 where(values(n).is(gt)).count()',
    traversal(V(), hasLabel('P'), ...hops, has('n', gt(25000)), count()),
  ],
  [
    'outE.inV x3 count()',
    traversal(V(), hasLabel('P'), outE('E'), inV(), outE('E'), inV(), outE('E'), inV(), count()),
  ],
  [
    'outE x2 values(w).sum()',
    traversal(V(), hasLabel('P'), out('E'), outE('E'), values('w'), sum()),
  ],
  ['x3 values(n).max() (ctl)', traversal(V(), hasLabel('P'), ...hops, values('n'), max())],
];

void where;

for (const [name, t] of shapes) {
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
    JSON.stringify(f()).slice(0, 40),
  );
}
