// Item 3199 census (rows replaced; fixture and harness are 3130's): repeat / times, within / between / not / or filters,
// map / flatMap / filter / sideEffect / local, union / choose, an E() start, grouped and edge reductions. Item 3183
// census (rows replaced; fixture and harness are 3130's). One warm-up and the median of 3 timed runs per row;
// ONLY=<substring> selects rows.
import { Graph } from '@lenke/core';
import {
  E,
  eq,
  V,
  between,
  bothE,
  choose,
  count,
  dedupe,
  filter,
  flatMap,
  fold,
  group,
  gt,
  has,
  hasLabel,
  in_,
  inE,
  is,
  limit,
  local,
  lt,
  map,
  max,
  mean,
  min,
  neq,
  not,
  or,
  order,
  out,
  outE,
  outV,
  project,
  repeat,
  select,
  sideEffect,
  sum,
  traversal,
  union,
  values,
  where,
  within,
} from '@lenke/gremlin';
import { run } from '@lenke/gremlin';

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

g.addVertex({ id: 'off-label', labels: ['X'], properties: {} });

const t = traversal;
const rows: [string, () => unknown][] = [
  [
    'H2 out().where(out().has(k,1)).count()',
    () => t(V(), out('E'), where(t(out('E'), has('k', 1))), count()),
  ],
  ['H1 where(out().has(k,1)).count()', () => t(V(), where(t(out('E'), has('k', 1))), count())],
  ['G1 out().group().by(k).by(count())', () => t(V(), out('E'), group().by('k').by(t(count())))],
  [
    'G2 out().group().by(k).by(values(n).max())',
    () =>
      t(
        V(),
        out('E'),
        group()
          .by('k')
          .by(t(values('n'), max())),
      ),
  ],
  ['G3 out().group().by(k) (vertex lists)', () => t(V(), out('E'), group().by('k'))],
  [
    'D4 where(out().count().is(gt(8))).count()',
    () => t(V(), where(t(out('E'), count(), is(gt(8)))), count()),
  ],
  [
    'D5 in().where(in().count().is(gt(8))).count()',
    () => t(V(), in_('E'), where(t(in_('E'), count(), is(gt(8)))), count()),
  ],
  [
    'D1 where(in().count().is(gt(8))).count()',
    () => t(V(), where(t(in_('E'), count(), is(gt(8)))), count()),
  ],
  [
    'D2 out().where(out().count().is(gt(8))).count()',
    () => t(V(), out('E'), where(t(out('E'), count(), is(gt(8)))), count()),
  ],
  ['D3 out().where(in()).count()', () => t(V(), out('E'), where(t(in_('E'))), count())],
  ['O1 has(k,1).count()', () => t(V(), has('k', 1), count())],
  ['O2 has(n,lt(10)).count()', () => t(V(), has('n', lt(10)), count())],
  ['O3 or(has(k,1), has(k,2)).count()', () => t(V(), or(t(has('k', 1)), t(has('k', 2))), count())],
  [
    'O4 and(has(k,1), has(n,lt(1000))).count()',
    () => t(V(), has('k', 1), has('n', lt(1000)), count()),
  ],
  ['F1 out().count() (flatMap twin)', () => t(V(), out('E'), count())],
  [
    'F2 flatMap(out().has(k,1)).values(n).sum()',
    () => t(V(), flatMap(t(out('E'), has('k', 1))), values('n'), sum()),
  ],
  ['out().out().dedup().count()', () => t(V(), out('E'), out('E'), dedupe(), count())],
  ['repeat(out()).times(2).count()', () => t(V(), repeat(t(out('E'))).times(2), count())],
  [
    'repeat(out()).times(2).dedup().count()',
    () => t(V(), repeat(t(out('E'))).times(2), dedupe(), count()),
  ],
  ['hasLabel(Q).out().values(n).min()', () => t(V(), hasLabel('Q'), out('E'), values('n'), min())],
  ['values(k).min()', () => t(V(), values('k'), min())],
  [
    'has(k, within(1,2,3)).out().count()',
    () => t(V(), has('k', within(1, 2, 3)), out('E'), count()),
  ],
  ['has(k, between(10,20)).count()', () => t(V(), has('k', between(10, 20)), count())],
  ['not(has(k)).count()', () => t(V(), not(t(has('k'))), count())],
  [
    'or(has(k,1), has(n,lt(10))).count()',
    () => t(V(), or(t(has('k', 1)), t(has('n', lt(10)))), count()),
  ],
  ['out().has(k, neq(5)).count()', () => t(V(), out('E'), has('k', neq(5)), count())],
  ['outE().values(w).sum()', () => t(V(), outE('E'), values('w'), sum())],
  ['bothE().count()', () => t(V(), bothE('E'), count())],
  ['inE().outV().dedup().count()', () => t(V(), inE('E'), outV(), dedupe(), count())],
  ['out().limit(10).values(n)', () => t(V(), out('E'), limit(10), values('n'))],
  ['values(n).order().limit(5)', () => t(V(), values('n'), order(), limit(5))],
  [
    'out().group().by(k).by(values(n).sum())',
    () =>
      t(
        V(),
        out('E'),
        group()
          .by('k')
          .by(t(values('n'), sum())),
      ),
  ],
  ['local(out().limit(1)).count()', () => t(V(), local(t(out('E'), limit(1))), count())],
  [
    'where(out().count().is(0)).count()',
    () => t(V(), where(t(out('E'), count(), is(eq(0)))), count()),
  ],
  ['out().values(k).mean()', () => t(V(), out('E'), values('k'), mean())],
  ['map(out().count()).sum()', () => t(V(), map(t(out('E'), count())), sum())],
  ['flatMap(out()).count()', () => t(V(), flatMap(t(out('E'))), count())],
  ['filter(out().has(k,1)).count()', () => t(V(), filter(t(out('E'), has('k', 1))), count())],
  [
    'union(out(), in()).values(k).dedup().count()',
    () => t(V(), union(t(out('E')), t(in_('E'))), values('k'), dedupe(), count()),
  ],
  [
    'choose(has(k), out(), in()).count()',
    () => t(V(), choose(t(has('k')), t(out('E')), t(in_('E'))), count()),
  ],
  ['sideEffect(out()).count()', () => t(V(), sideEffect(t(out('E'))), count())],
  ['E().has(w, 0).outV().dedup().count()', () => t(E(), has('w', 0), outV(), dedupe(), count())],
  [
    'out().where(in().count().is(gt(8))).count()',
    () => t(V(), out('E'), where(t(in_('E'), count(), is(gt(8)))), count()),
  ],
  [
    'project(d).by(out().count()).select(d).max()',
    () => t(V(), project('d').by(t(out('E'), count())), select('d'), max()),
  ],
  ['out().values(k).fold() (ctl)', () => t(V(), out('E'), values('k'), fold())],
  ['out().values(n).sum() (ctl)', () => t(V(), out('E'), values('n'), sum())],
];
const only = process.env.ONLY;

for (const [name, mk] of rows) {
  if (only !== undefined && !name.includes(only)) {
    continue;
  }

  try {
    const tr = mk();
    const c0 = performance.now();
    const out0 = [...run(tr as never, g)];
    const cold = performance.now() - c0;
    const ts: number[] = [];

    for (let r = 0; r < 3; r++) {
      const s = performance.now();

      void [...run(tr as never, g)];
      ts.push(performance.now() - s);
    }

    ts.sort((x, y) => x - y);
    console.log(
      ts[1].toFixed(1).padStart(9),
      process.env.COLD === '1' ? `cold ${cold.toFixed(1).padStart(7)}` : '',
      String(out0.length).padStart(7),
      name,
    );
  } catch (error) {
    console.log('    ERROR', String(error).slice(0, 70), name);
  }
}
