// Item 2994 census: a ninth round of TS Gremlin shapes, after items 2988-2993. ONLY=<substring> runs the matching
// rows alone, each in its own process (an in-sweep row is perturbed by the ones before it, item 2949).
import { Graph } from '@lenke/core';
import {
  E,
  V,
  as_,
  choose,
  count,
  dedupe,
  groupCount,
  has,
  hasLabel,
  in_,
  limit,
  local,
  max,
  mean,
  optional,
  out,
  outE,
  repeat,
  run,
  select,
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
  ['E().values(w).sum()', traversal(E(), values('w'), sum())],
  ['E().hasLabel(E).values(w).mean()', traversal(E(), hasLabel('E'), values('w'), mean())],
  ['outE().groupCount().by(w)', traversal(V(), outE('E'), groupCount().by('w'))],
  [
    'hasLabel(Q).outE().values(w).max()',
    traversal(V(), hasLabel('Q'), outE('E'), values('w'), max()),
  ],
  ['out().dedup().by(k).count()', traversal(V(), out('E'), dedupe().by('k'), count())],
  [
    'repeat(out).emit().times(2).count()',
    traversal(
      V(),
      hasLabel('Q'),
      repeat(traversal(out('E')))
        .times(2)
        .emit(),
      count(),
    ),
  ],
  ['optional(out).count()', traversal(V(), hasLabel('Q'), optional(traversal(out('E'))), count())],
  [
    'choose(has(k), out, in).count()',
    traversal(V(), choose(traversal(has('k')), traversal(out('E')), traversal(in_('E'))), count()),
  ],
  ['local(out.limit(2)).count()', traversal(V(), local(traversal(out('E'), limit(2))), count())],
  ['has(k, within).out().count()', traversal(V(), has('k', within(1, 2, 3)), out('E'), count())],
  [
    'as(a).out.as(b) select(a,b).by(n) limit 5',
    traversal(V(), as_('a'), out('E'), as_('b'), select('a', 'b').by('n'), limit(5)),
  ],
  ['x2 groupCount().by(k) (ctl-ish)', traversal(V(), out('E'), out('E'), groupCount().by('k'))],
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
