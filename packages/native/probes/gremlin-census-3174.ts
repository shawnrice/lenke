// Item 3174 census (rows replaced; fixture and harness are 3130's). Item 3168 census (rows replaced; fixture and harness are 3130's). Item 3150 census (rows replaced; fixture and harness are 3130's). Item 3130 census (TS Gremlin, 200,000 vertices / fanout 8, MIXED: `P` is NOT vacuous): families the 3077 census never
// covered: project / select, repeat with emit, optional, has on two keys, edge reductions over inE / bothE, group with
// a count value, order by an aggregate, dedup by key, tail, filter / not, sideEffect. No `path()` / `simplePath()` (the
// owner declined those). One warm-up and the median of 3 timed runs per row; ONLY=<substring> selects rows.
import { Graph } from '@lenke/core';
import {
  E,
  eq,
  Order,
  Scope,
  T,
  V,
  aggregate,
  and,
  as_,
  between,
  cap,
  count,
  dedupe,
  filter,
  group,
  groupCount,
  gt,
  has,
  hasLabel,
  in_,
  inject,
  inside,
  is,
  limit,
  max,
  min,
  neq,
  not,
  optional,
  or,
  order,
  out,
  repeat,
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
    'A1 filter(out()).filter(in()).count()',
    () => t(V(), filter(t(out('E'))), filter(t(in_('E'))), count()),
  ],
  ['A2 where(out()).count()', () => t(V(), where(t(out('E'))), count())],
  ['A3 filter(out()).count()', () => t(V(), filter(t(out('E'))), count())],
  [
    'A4 where(out()).where(in()).count()',
    () => t(V(), where(t(out('E'))), where(t(in_('E'))), count()),
  ],
  ['B1 out().groupCount().by(label)', () => t(V(), out('E'), groupCount().by(T.label))],
  ['B2 out().group().by(k).by(count())', () => t(V(), out('E'), group().by('k').by(t(count())))],
  ['B3 out().groupCount().by(k)', () => t(V(), out('E'), groupCount().by('k'))],
  ['U1 union(out(), in()).count() (ctl)', () => t(V(), union(t(out('E')), t(in_('E'))), count())],
  ['out().values(n).sum() (ctl)', () => t(V(), out('E'), values('n'), sum())],
  ['as(a).out().where(neq(a)).count()', () => t(V(), as_('a'), out('E'), where(neq('a')), count())],
  [
    'out().has(n, between(1000, 50000)).count()',
    () => t(V(), out('E'), has('n', between(1000, 50000)), count()),
  ],
  [
    'out().has(n, inside(1000, 50000)).values(n).sum()',
    () => t(V(), out('E'), has('n', inside(1000, 50000)), values('n'), sum()),
  ],
  ['repeat(out()).times(2).count()', () => t(V(), repeat(t(out('E'))).times(2), count())],
  [
    'repeat(out()).times(2).dedup().count()',
    () => t(V(), repeat(t(out('E'))).times(2), dedupe(), count()),
  ],
  [
    'hasLabel(Q).repeat(out()).times(3).values(n).sum()',
    () => t(V(), hasLabel('Q'), repeat(t(out('E'))).times(3), values('n'), sum()),
  ],
  ['and(out(), in()).count()', () => t(V(), and(t(out('E')), t(in_('E'))), count())],
  ['or(has(k, 1), has(k, 2)).count()', () => t(V(), or(t(has('k', 1)), t(has('k', 2))), count())],
  ['filter(out().has(k, 5)).count()', () => t(V(), filter(t(out('E'), has('k', 5))), count())],
  ['not(out().has(k, 5)).count()', () => t(V(), not(t(out('E'), has('k', 5))), count())],
  ['optional(out().has(k, 5)).count()', () => t(V(), optional(t(out('E'), has('k', 5))), count())],
  [
    'union(out(), in()).values(n).sum()',
    () => t(V(), union(t(out('E')), t(in_('E'))), values('n'), sum()),
  ],
  ['E().has(w, gt(2)).count()', () => t(E(), has('w', gt(2)), count())],
  ['E().values(w).sum()', () => t(E(), values('w'), sum())],
  [
    'V().order().by(n, desc).limit(5).values(n)',
    () => t(V(), order().by('n', Order.desc), limit(5), values('n')),
  ],
  [
    'out().group().by(label).by(count())',
    () => t(V(), out('E'), group().by(T.label).by(t(count()))),
  ],
  [
    'out().aggregate(x).cap(x).count(local)',
    () => t(V(), out('E'), aggregate('x'), cap('x'), count(Scope.local)),
  ],
  [
    'out().out().where(out().count().is(0)).count()',
    () => t(V(), out('E'), out('E'), where(t(out('E'), count(), is(eq(0)))), count()),
  ],
  [
    'V().has(k, within(1, 2, 3)).out().values(n).max()',
    () => t(V(), has('k', within(1, 2, 3)), out('E'), values('n'), max()),
  ],
  ['out().values(n).min()', () => t(V(), out('E'), values('n'), min())],
  ['inject(1,2,3).sum()', () => t(inject(1, 2, 3), sum())],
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
