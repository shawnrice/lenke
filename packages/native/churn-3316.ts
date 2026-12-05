// Item 3316 probe: a topology write before EVERY query (the case a second-ask CSR policy protects). Fixture is the
// item 3214 census's. Prints each iteration's ms for the shapes named in ONLY (comma-separated row ids).
import { Graph } from '@lenke/core';
import {
  Order,
  V,
  as_,
  hasLabel,
  limit,
  order,
  out,
  select,
  toArray,
  traversal,
  values,
} from '@lenke/gremlin';

const g = new Graph();
const N = 200000;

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

const t = traversal;
const SHAPES: Record<string, () => unknown> = {
  AN17: () =>
    t(
      V(),
      hasLabel('Q'),
      as_('a'),
      out('E'),
      select('a').by('n'),
      order().by(Order.desc),
      limit(5),
    ),
  AN18: () => t(V(), out('E'), hasLabel('Q'), values('n'), order().by(Order.desc), limit(5)),
  AN14: () => t(V(), as_('a'), out('E'), select('a').by('n'), order().by(Order.desc), limit(5)),
};
let extra = 0;

for (const id of (process.env.ONLY ?? 'AN17').split(',')) {
  const ms: number[] = [];

  for (let r = 0; r < 6; r++) {
    // One topology write per query: the chain tables of the previous version are dropped.
    extra += 1;
    g.addEdge({
      id: `x${extra}`,
      from: g.getVertexById(`v${extra}`)!,
      to: g.getVertexById(`v${extra + 1}`)!,
      labels: ['E'],
      properties: {},
    });

    const t0 = performance.now();

    toArray(SHAPES[id]() as never, g);
    ms.push(performance.now() - t0);
  }

  console.log(id, ms.map((x) => x.toFixed(0)).join(' '));
}
