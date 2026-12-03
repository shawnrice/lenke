// Item 3028 census: a SCALE round of TS Gremlin — 200,000 vertices at fanout 8 (1.6M edges), the shapes items
// 2988-3021 took. ONLY=<substring> runs the matching rows alone, each in its own process.
import { Graph } from '@lenke/core';
import {
  V,
  as_,
  both,
  count,
  dedupe,
  group,
  groupCount,
  gt,
  has,
  hasLabel,
  in_,
  is,
  local,
  max,
  neq,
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

const shapes: [string, ReturnType<typeof traversal>][] = [
  ['out()x2.groupCount() element', traversal(V(), out('E'), out('E'), groupCount())],
  [
    'out().where(in().count().is(gt(9))).count()',
    traversal(V(), out('E'), where(traversal(in_('E'), count(), is(gt(9)))), count()),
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
    'out().where(out().has(k,1)).count()',
    traversal(V(), out('E'), where(traversal(out('E'), has('k', 1))), count()),
  ],
  [
    'local(outE().values(w).sum()).max()',
    traversal(V(), local(traversal(outE('E'), values('w'), sum())), max()),
  ],
  ['out()x2.groupCount().by(k)', traversal(V(), out('E'), out('E'), groupCount().by('k'))],
  [
    'as(a).out()x2.where(neq(a)).count()',
    traversal(V(), as_('a'), out('E'), out('E'), where(neq('a')), count()),
  ],
  [
    'Q both().both().dedup().count()',
    traversal(V(), hasLabel('Q'), both('E'), both('E'), dedupe(), count()),
  ],
  [
    'repeat(out()).times(3).count()',
    traversal(V(), hasLabel('Q'), repeat(traversal(out('E'))).times(3), count()),
  ],
  ['outE().groupCount().by(w)', traversal(V(), outE('E'), groupCount().by('w'))],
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
