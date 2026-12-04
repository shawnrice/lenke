// Item 3066 census (TS Gremlin, 200,000 vertices / fanout 8): composite steps — repeat, union, choose, project,
// coalesce, optional, local, as/select — and their neighbours. ONLY=<substring> selects rows.
import { Graph } from '@lenke/core';
import {
  V,
  as_,
  both,
  choose,
  coalesce,
  constant,
  count,
  dedupe,
  fold,
  gt,
  has,
  hasLabel,
  in_,
  limit,
  local,
  max,
  mean,
  optional,
  out,
  project,
  repeat,
  run,
  select,
  sum,
  traversal,
  union,
  unfold,
  values,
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

const t = traversal;
const shapes: [string, ReturnType<typeof traversal>][] = [
  [
    'repeat(out()).times(2).values(n).sum()',
    t(V(), repeat(t(out('E'))).times(2), values('n'), sum()),
  ],
  [
    'repeat(out()).times(2).dedup().count()',
    t(V(), repeat(t(out('E'))).times(2), dedupe(), count()),
  ],
  [
    'Q repeat(out()).times(3).values(k).dedup().count()',
    t(V(), hasLabel('Q'), repeat(t(out('E'))).times(3), values('k'), dedupe(), count()),
  ],
  [
    'union(out(), in()).values(n).sum()',
    t(V(), union(t(out('E')), t(in_('E'))), values('n'), sum()),
  ],
  [
    'union(out(), in()).dedup().count()',
    t(V(), union(t(out('E')), t(in_('E'))), dedupe(), count()),
  ],
  ['union(out().out(), in()).count()', t(V(), union(t(out('E'), out('E')), t(in_('E'))), count())],
  [
    'choose(has(k), values(k), constant(0)).sum()',
    t(V(), choose(t(has('k')), t(values('k')), t(constant(0))), sum()),
  ],
  [
    'coalesce(values(k), constant(-1)).sum()',
    t(V(), coalesce(t(values('k')), t(constant(-1))), sum()),
  ],
  [
    'out().coalesce(values(k), constant(0)).mean()',
    t(V(), out('E'), coalesce(t(values('k')), t(constant(0))), mean()),
  ],
  [
    'project(a,b).by(out().count()).by(in().count()) limit 5',
    t(
      V(),
      project('a', 'b')
        .by(t(out('E'), count()))
        .by(t(in_('E'), count())),
      limit(5),
    ),
  ],
  [
    'project(a).by(out().values(n).sum()) count',
    t(V(), project('a').by(t(out('E'), values('n'), sum())), count()),
  ],
  ['optional(out().has(k,1)).count()', t(V(), optional(t(out('E'), has('k', 1))), count())],
  [
    'local(out().limit(1)).values(n).sum()',
    t(V(), local(t(out('E'), limit(1))), values('n'), sum()),
  ],
  ['local(out().fold()).count()', t(V(), local(t(out('E'), fold())), count())],
  ['out().fold().unfold().count()', t(V(), out('E'), fold(), unfold(), count())],
  [
    'as(a).out().out().select(a).dedup().count()',
    t(V(), as_('a'), out('E'), out('E'), select('a'), dedupe(), count()),
  ],
  [
    'as(a).out().select(a).values(n).max()',
    t(V(), as_('a'), out('E'), select('a'), values('n'), max()),
  ],
  [
    'both().both().has(n, gt(199000)).count()',
    t(V(), both('E'), both('E'), has('n', gt(199000)), count()),
  ],
  [
    'out().local(out().values(n).max()).sum()',
    t(V(), out('E'), local(t(out('E'), values('n'), max())), sum()),
  ],
];
const only = process.env.ONLY;

for (const [name, tr] of shapes.filter(([n]) => only === undefined || n.includes(only))) {
  const f = () => [...run(tr, g)];
  const ts: number[] = [];

  try {
    void f();
  } catch (error) {
    console.log(name.padEnd(56), 'RAISES', String(error).slice(0, 60));
    continue;
  }

  for (let r = 0; r < 2; r++) {
    const s = performance.now();

    void f();
    ts.push(performance.now() - s);
  }

  console.log(
    name.padEnd(56),
    Math.min(...ts)
      .toFixed(1)
      .padStart(9),
    'ms',
    JSON.stringify(f()).slice(0, 40),
  );
}
