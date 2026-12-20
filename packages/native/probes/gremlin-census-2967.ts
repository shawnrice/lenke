// Item 2967 census: a seventh round of TS Gremlin shapes, after items 2939-2966. ONLY=<substring> runs the matching
// rows alone, each in its own process (an in-sweep row is perturbed by the ones before it, item 2949).
import { Graph } from '@lenke/core';
import {
  Order,
  V,
  as_,
  both,
  coalesce,
  constant,
  count,
  dedupe,
  elementMap,
  gt,
  has,
  hasLabel,
  label,
  limit,
  lt,
  optional,
  order,
  out,
  path,
  project,
  range,
  run,
  select,
  sum,
  traversal,
  values,
  valueMap,
  groupCount,
  max,
  mean,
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
    'project(d).by(out().count()) all',
    traversal(V(), project('d').by(traversal(out('E'), count())), select('d'), sum()),
  ],
  [
    'x2 coalesce(values(k),constant(-1)).sum()',
    traversal(
      V(),
      out('E'),
      out('E'),
      coalesce(traversal(values('k')), traversal(constant(-1))),
      sum(),
    ),
  ],
  [
    'x2 optional(out()).count()',
    traversal(V(), out('E'), out('E'), optional(traversal(out('E'))), count()),
  ],
  ['x2 path().by(n).limit(5)', traversal(V(), out('E'), out('E'), path().by('n'), limit(5))],
  [
    'x2 order().by(n,desc).range(10,20)',
    traversal(V(), out('E'), out('E'), order().by('n', Order.desc), range(10, 20), values('n')),
  ],
  [
    'x1 has(n,lt(1000)) x2 count()',
    traversal(V(), out('E'), has('n', lt(1000)), out('E'), out('E'), count()),
  ],
  [
    'x2 has(k,gt(50)).values(n).mean()',
    traversal(V(), out('E'), out('E'), has('k', gt(50)), values('n'), mean()),
  ],
  ['x2 valueMap(n) limit 5', traversal(V(), out('E'), out('E'), valueMap('n'), limit(5))],
  ['x2 elementMap().count()', traversal(V(), out('E'), out('E'), elementMap(), count())],
  [
    'x2 groupCount().by(label)',
    traversal(V(), out('E'), out('E'), groupCount().by(traversal(label()))),
  ],
  [
    'both x2 dedup().values(n).max()',
    traversal(V(), both('E'), both('E'), dedupe(), values('n'), max()),
  ],
  [
    'as(a) x2 as(b) select(a,b).count()',
    traversal(V(), as_('a'), out('E'), out('E'), as_('b'), select('a', 'b'), count()),
  ],
  [
    'hasLabel(Q).out.hasLabel(Q).out.count()',
    traversal(V(), hasLabel('Q'), out('E'), hasLabel('Q'), out('E'), count()),
  ],
  [
    'x2 coalesce(values(k),constant(-1)) rows',
    traversal(V(), out('E'), out('E'), coalesce(traversal(values('k')), traversal(constant(-1)))),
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
