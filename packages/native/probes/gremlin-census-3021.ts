// Item 3021 census: a twelfth round of TS Gremlin shapes, after items 3015-3020. ONLY=<substring> runs the matching
// rows alone, each in its own process (an in-sweep row is perturbed by the ones before it, item 2949).
import { Graph } from '@lenke/core';
import {
  Order,
  V,
  both,
  choose,
  constant,
  count,
  dedupe,
  gt,
  has,
  hasLabel,
  inE,
  inV,
  limit,
  local,
  max,
  mean,
  order,
  out,
  outE,
  run,
  sum,
  traversal,
  values,
  within,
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
    'local(outE().values(w).sum()).max()',
    traversal(V(), local(traversal(outE('E'), values('w'), sum())), max()),
  ],
  [
    'local(out().values(n).max()).sum()',
    traversal(V(), hasLabel('Q'), local(traversal(out('E'), values('n'), max())), sum()),
  ],
  [
    'outE().has(w,gt(2)).inV().has(k,1).count()',
    traversal(V(), outE('E'), has('w', gt(2)), inV(), has('k', 1), count()),
  ],
  [
    'both().both().dedup().count()',
    traversal(V(), hasLabel('Q'), both('E'), both('E'), dedupe(), count()),
  ],
  [
    'out().out().order().by(n,desc).limit(3)',
    traversal(V(), out('E'), out('E'), order().by('n', Order.desc), limit(3), values('n')),
  ],
  [
    'out().choose(has(k), values(k), constant(0)).sum()',
    traversal(
      V(),
      out('E'),
      choose(traversal(has('k')), traversal(values('k')), traversal(constant(0))),
      sum(),
    ),
  ],
  [
    'out().inE().values(w).sum()',
    traversal(V(), hasLabel('Q'), out('E'), inE('E'), values('w'), sum()),
  ],
  [
    'has(k,within(1,2)).out().values(n).mean()',
    traversal(V(), has('k', within(1, 2)), out('E'), values('n'), mean()),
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
