// Item 2939 census: Gremlin spellings of the chain questions GQL's level folds now answer (items 2918-2938).
import { Graph } from '@lenke/core';
import {
  V,
  count,
  dedupe,
  group,
  groupCount,
  hasLabel,
  max,
  mean,
  out,
  run,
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
  ['x3 values(n).sum()', traversal(V(), hasLabel('P'), ...hops, values('n'), sum())],
  ['x3 values(n).max()', traversal(V(), hasLabel('P'), ...hops, values('n'), max())],
  ['x3 values(n).mean()', traversal(V(), hasLabel('P'), ...hops, values('n'), mean())],
  ['x3 count()', traversal(V(), hasLabel('P'), ...hops, count())],
  [
    'x3 values(k).dedupe().count()',
    traversal(V(), hasLabel('P'), ...hops, values('k'), dedupe(), count()),
  ],
  ['x3 groupCount().by(k)', traversal(V(), hasLabel('P'), ...hops, groupCount().by('k'))],
  [
    'x3 group().by(k).by(count())',
    traversal(V(), hasLabel('P'), ...hops, group().by('k').by(count())),
  ],
  [
    'x3 group().by(k).by(values(n).sum())',
    traversal(
      V(),
      hasLabel('P'),
      ...hops,
      group()
        .by('k')
        .by(traversal(values('n'), sum())),
    ),
  ],
  [
    'x3 group().by(k).by(values(n).max())',
    traversal(
      V(),
      hasLabel('P'),
      ...hops,
      group()
        .by('k')
        .by(traversal(values('n'), max())),
    ),
  ],
];

for (const [name, t] of shapes) {
  const f = () => [...run(t, g)];
  const ts: number[] = [];

  f();

  for (let r = 0; r < 3; r++) {
    const s = performance.now();

    f();
    ts.push(performance.now() - s);
  }

  ts.sort((x, y) => x - y);
  console.log(
    name.padEnd(42),
    ts[1].toFixed(1).padStart(9),
    'ms',
    JSON.stringify(f()).slice(0, 50),
  );
}
