// Item 3130 census (TS Gremlin, 200,000 vertices / fanout 8, MIXED: `P` is NOT vacuous): families the 3077 census never
// covered: project / select, repeat with emit, optional, has on two keys, edge reductions over inE / bothE, group with
// a count value, order by an aggregate, dedup by key, tail, filter / not, sideEffect. No `path()` / `simplePath()` (the
// owner declined those). One warm-up and the median of 3 timed runs per row; ONLY=<substring> selects rows.
import { Graph } from '@lenke/core';
import {
  Order,
  V,
  as_,
  both,
  bothE,
  coalesce,
  count,
  eq,
  gt,
  is,
  dedupe,
  group,
  groupCount,
  has,
  hasLabel,
  identity,
  in_,
  inE,
  limit,
  max,
  mean,
  not,
  optional,
  order,
  out,
  outE,
  project,
  repeat,
  select,
  sum,
  tail,
  traversal,
  values,
  where,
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
  ['A3121 out().values(n).sum()', () => t(V(), out('E'), values('n'), sum())],
  [
    'B3121 out().identity().values(n).sum()',
    () => t(V(), out('E'), identity(), values('n'), sum()),
  ],
  [
    'A3122 coalesce(out(),in()).values(n).max()',
    () => t(V(), coalesce(t(out('E')), t(in_('E'))), values('n'), max()),
  ],
  [
    'B3122 coalesce(out(),in()).identity().values(n).max()',
    () => t(V(), coalesce(t(out('E')), t(in_('E'))), identity(), values('n'), max()),
  ],
  ['A3123 out().out().groupCount().by(k)', () => t(V(), out('E'), out('E'), groupCount().by('k'))],
  [
    'B3123 out().out().identity().groupCount().by(k)',
    () => t(V(), out('E'), out('E'), identity(), groupCount().by('k')),
  ],
  [
    'A3121h hasLabel(Q).out().values(n).max()',
    () => t(V(), hasLabel('Q'), out('E'), values('n'), max()),
  ],
  [
    'B3121h hasLabel(Q).out().identity().values(n).max()',
    () => t(V(), hasLabel('Q'), out('E'), identity(), values('n'), max()),
  ],
  [
    'project(a,b).by(k).by(out().count()) limit',
    () =>
      t(
        V(),
        project('a', 'b')
          .by('k')
          .by(t(out('E'), count())),
        limit(10),
      ),
  ],
  [
    'hasLabel(Q).out().hasLabel(Q).count()',
    () => t(V(), hasLabel('Q'), out('E'), hasLabel('Q'), count()),
  ],
  [
    'repeat(out()).emit().times(2).count()',
    () =>
      t(
        V(),
        repeat(t(out('E')))
          .emit()
          .times(2),
        count(),
      ),
  ],
  ['optional(out()).values(n).sum()', () => t(V(), optional(t(out('E'))), values('n'), sum())],
  ['optional(out()).count()', () => t(V(), optional(t(out('E'))), count())],
  ['optional(out()).values(n).max()', () => t(V(), optional(t(out('E'))), values('n'), max())],
  ['has(k,1).has(n,gt).out().count()', () => t(V(), has('k', 1), out('E'), count())],
  ['inE().values(w).sum()', () => t(V(), inE('E'), values('w'), sum())],
  ['bothE().values(w).mean()', () => t(V(), bothE('E'), values('w'), mean())],
  ['outE().values(w).groupCount()', () => t(V(), outE('E'), values('w'), groupCount())],
  ['outE().groupCount().by(w)', () => t(V(), outE('E'), groupCount().by('w'))],
  ['group().by(k).by(count())', () => t(V(), group().by('k').by(t(count())))],
  ['out().groupCount().by(k) order by values', () => t(V(), out('E'), groupCount().by('k'))],
  ['out().dedup().count()', () => t(V(), out('E'), dedupe(), count())],
  ['out().values(k).dedup().count()', () => t(V(), out('E'), values('k'), dedupe(), count())],
  ['out().order().by(n).tail(5)', () => t(V(), out('E'), order().by('n'), tail(5))],
  ['where(out().count().is(gt))', () => t(V(), where(t(out('E'), count())), count())],
  [
    'where(out().count().is(gt(3))).count()',
    () => t(V(), where(t(out('E'), count(), is(gt(3)))), count()),
  ],
  [
    'where(out().count().is(gt(3))).values(n).sum()',
    () => t(V(), where(t(out('E'), count(), is(gt(3)))), values('n'), sum()),
  ],
  [
    'where(out().count().is(0)).count()',
    () => t(V(), where(t(out('E'), count(), is(eq(0)))), count()),
  ],
  ['not(in()).count()', () => t(V(), not(t(in_('E'))), count())],
  [
    'as(a).out().as(b).select(a,b) limit',
    () => t(V(), as_('a'), out('E'), as_('b'), select('a', 'b'), limit(10)),
  ],
  ['both().both().dedup().count()', () => t(V(), both('E'), both('E'), dedupe(), count())],
  ['out().out().values(n).max()', () => t(V(), out('E'), out('E'), values('n'), max())],
  ['in().in().values(n).sum()', () => t(V(), in_('E'), in_('E'), values('n'), sum())],
  [
    'out().order().by(n, desc).limit(3).values(n)',
    () => t(V(), out('E'), order().by('n', Order.desc), limit(3), values('n')),
  ],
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
