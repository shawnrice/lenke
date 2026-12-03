// Item 2942 census: more TS Gremlin chain shapes, after items 2939-2941.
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
  limit,
  max,
  mean,
  min,
  order,
  out,
  run,
  select,
  sum,
  traversal,
  values,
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
    properties: {},
  });
}

const hops = [out('E'), out('E'), out('E')];
const shapes: [string, ReturnType<typeof traversal>][] = [
  [
    'x3 has(n, gt).values(n).sum()',
    traversal(V(), hasLabel('P'), ...hops, has('n', gt(25000)), values('n'), sum()),
  ],
  ['x3 has(n, gt).count()', traversal(V(), hasLabel('P'), ...hops, has('n', gt(25000)), count())],
  [
    'x3 has(n, gt).groupCount().by(k)',
    traversal(V(), hasLabel('P'), ...hops, has('n', gt(25000)), groupCount().by('k')),
  ],
  [
    'x3 has(n,gt).group().by(k).by(sum)',
    traversal(
      V(),
      hasLabel('P'),
      ...hops,
      has('n', gt(25000)),
      group()
        .by('k')
        .by(traversal(values('n'), sum())),
    ),
  ],
  [
    'x3 values(n).order().by(desc).limit(5)',
    traversal(V(), hasLabel('P'), ...hops, values('n'), order().by(Order.desc), limit(5)),
  ],
  [
    'x3 order().by(n, desc).limit(5).values(n)',
    traversal(V(), hasLabel('P'), ...hops, order().by('n', Order.desc), limit(5), values('n')),
  ],
  ['x3 dedupe().by(k).count()', traversal(V(), hasLabel('P'), ...hops, dedupe().by('k'), count())],
  ['x3 dedupe().count()', traversal(V(), hasLabel('P'), ...hops, dedupe(), count())],
  [
    'as(a) x3 select(a).groupCount().by(k)',
    traversal(V(), hasLabel('P'), as_('a'), ...hops, select('a'), groupCount().by('k')),
  ],
  [
    'x3 group().by(k).by(values(n).mean())',
    traversal(
      V(),
      hasLabel('P'),
      ...hops,
      group()
        .by('k')
        .by(traversal(values('n'), mean())),
    ),
  ],
  [
    'x3 group().by(k).by(values(n).min())',
    traversal(
      V(),
      hasLabel('P'),
      ...hops,
      group()
        .by('k')
        .by(traversal(values('n'), min())),
    ),
  ],
  ['x3 values(n).max() (ctl)', traversal(V(), hasLabel('P'), ...hops, values('n'), max())],
];

for (const [name, t] of shapes) {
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
    JSON.stringify(f()).slice(0, 40),
  );
}
