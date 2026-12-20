// Item 2949 census: a fourth round of TS Gremlin chain shapes, after items 2939-2948.
import { Graph } from '@lenke/core';
import {
  V,
  as_,
  both,
  count,
  dedupe,
  fold,
  group,
  groupCount,
  hasLabel,
  max,
  mean,
  min,
  out,
  repeat,
  run,
  select,
  sum,
  traversal,
  unfold,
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
    properties: { w: e % 5 },
  });
}

const x3 = () => [out('E'), out('E'), out('E')];
const shapes: [string, ReturnType<typeof traversal>][] = [
  [
    'as(a) x3 select(a).values(n).max()',
    traversal(V(), hasLabel('P'), as_('a'), ...x3(), select('a'), values('n'), max()),
  ],
  [
    'as(a) x3 select(a).values(n).min()',
    traversal(V(), hasLabel('P'), as_('a'), ...x3(), select('a'), values('n'), min()),
  ],
  [
    'as(a) x3 select(a).dedup().count()',
    traversal(V(), hasLabel('P'), as_('a'), ...x3(), select('a'), dedupe(), count()),
  ],
  [
    'as(a) x3 select(a).group().by(k).by(values(n).sum())',
    traversal(
      V(),
      hasLabel('P'),
      as_('a'),
      ...x3(),
      select('a'),
      group()
        .by('k')
        .by(traversal(values('n'), sum())),
    ),
  ],
  [
    'x1 as(b) x2 select(b).values(n).mean()',
    traversal(
      V(),
      hasLabel('P'),
      out('E'),
      as_('b'),
      out('E'),
      out('E'),
      select('b'),
      values('n'),
      mean(),
    ),
  ],
  ['x3 dedup().count()', traversal(V(), hasLabel('P'), ...x3(), dedupe(), count())],
  ['x3 groupCount().by(k)', traversal(V(), hasLabel('P'), ...x3(), groupCount().by('k'))],
  [
    'x3 values(n).dedup().count()',
    traversal(V(), hasLabel('P'), ...x3(), values('n'), dedupe(), count()),
  ],
  [
    'repeat(out).times(3).dedup().count()',
    traversal(V(), hasLabel('P'), repeat(traversal(out('E'))).times(3), dedupe(), count()),
  ],
  [
    'repeat(out).emit().times(3).count()',
    traversal(
      V(),
      hasLabel('P'),
      repeat(traversal(out('E')))
        .emit()
        .times(3),
      count(),
    ),
  ],
  ['both x2 count()', traversal(V(), hasLabel('P'), both('E'), both('E'), count())],
  [
    'both x2 values(n).sum()',
    traversal(V(), hasLabel('P'), both('E'), both('E'), values('n'), sum()),
  ],
  ['x3 fold().count(local)', traversal(V(), hasLabel('P'), ...x3(), fold(), unfold(), count())],
  ['x3 values(n).max() (ctl)', traversal(V(), hasLabel('P'), ...x3(), values('n'), max())],
];

// ONLY=<substring> runs the matching rows alone (a control measured in its own process).
for (const [name, t] of shapes.filter(([n]) => n.includes(process.env.ONLY ?? ''))) {
  const f = () => [...run(t, g)];
  const ts: number[] = [];

  try {
    f();
  } catch (error) {
    console.log(name.padEnd(56), 'RAISES', String(error).slice(0, 60));
    continue;
  }

  for (let r = 0; r < 3; r++) {
    const s = performance.now();

    f();
    ts.push(performance.now() - s);
  }

  ts.sort((x, y) => x - y);
  console.log(
    name.padEnd(56),
    ts[1].toFixed(1).padStart(9),
    'ms',
    JSON.stringify(f(), (_k, v: unknown) => (v instanceof Map ? v.size : v)).slice(0, 30),
  );
}
