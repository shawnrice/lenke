// Item 3168 census (rows replaced; fixture and harness are 3130's). Item 3150 census (rows replaced; fixture and harness are 3130's). Item 3130 census (TS Gremlin, 200,000 vertices / fanout 8, MIXED: `P` is NOT vacuous): families the 3077 census never
// covered: project / select, repeat with emit, optional, has on two keys, edge reductions over inE / bothE, group with
// a count value, order by an aggregate, dedup by key, tail, filter / not, sideEffect. No `path()` / `simplePath()` (the
// owner declined those). One warm-up and the median of 3 timed runs per row; ONLY=<substring> selects rows.
import { Graph } from '@lenke/core';
import {
  V,
  Order,
  both,
  choose,
  coalesce,
  constant,
  count,
  dedupe,
  elementMap,
  group,
  groupCount,
  gt,
  has,
  hasLabel,
  in_,
  inV,
  is,
  limit,
  local,
  lt,
  map,
  math,
  max,
  mean,
  order,
  out,
  outE,
  properties,
  range,
  skip,
  sum,
  traversal,
  value,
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
  [
    'S1 local(out().values(n).max()).mean() (ctl)',
    () => t(V(), local(t(out('E'), values('n'), max())), mean()),
  ],
  ['G1 outE().groupCount().by(w)', () => t(V(), outE('E'), groupCount().by('w'))],
  ['G2 out().values(k).groupCount()', () => t(V(), out('E'), values('k'), groupCount())],
  ['G3 out().groupCount().by(k)', () => t(V(), out('E'), groupCount().by('k'))],
  [
    'G4 V().outE().values(w).groupCount() hasLabel(Q)',
    () => t(V(), hasLabel('Q'), outE('E'), values('w'), groupCount()),
  ],
  ['L1 local(out().count()).sum()', () => t(V(), local(t(out('E'), count())), sum())],
  ['L2 map(out().count()).max()', () => t(V(), map(t(out('E'), count())), max())],
  ['out().values(n).sum() (ctl)', () => t(V(), out('E'), values('n'), sum())],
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
  [
    'out().group().by(k).by(values(n).max())',
    () =>
      t(
        V(),
        out('E'),
        group()
          .by('k')
          .by(t(values('n'), max())),
      ),
  ],
  [
    'hasLabel(Q).group().by(k).by(out().count())',
    () =>
      t(
        V(),
        hasLabel('Q'),
        group()
          .by('k')
          .by(t(out('E'), count())),
      ),
  ],
  ['out().values(n).math(_ * 2).sum()', () => t(V(), out('E'), values('n'), math('_ * 2'), sum())],
  ['out().range(5, 105).count()', () => t(V(), out('E'), range(5, 105), count())],
  ['out().skip(10).count()', () => t(V(), out('E'), skip(10), count())],
  ['out().properties(n).value().sum()', () => t(V(), out('E'), properties('n'), value(), sum())],
  ['local(out().count()).max()', () => t(V(), local(t(out('E'), count())), max())],
  ['map(out().count()).sum()', () => t(V(), map(t(out('E'), count())), sum())],
  [
    'local(out().values(n).sum()).mean()',
    () => t(V(), local(t(out('E'), values('n'), sum())), mean()),
  ],
  ['outE().inV().values(n).sum()', () => t(V(), outE('E'), inV(), values('n'), sum())],
  [
    'out().where(out().count().is(gt(8))).count()',
    () => t(V(), out('E'), where(t(out('E'), count(), is(gt(8)))), count()),
  ],
  ['hasLabel(Q).in().values(n).max()', () => t(V(), hasLabel('Q'), in_('E'), values('n'), max())],
  ['out().values(k).dedup().count()', () => t(V(), out('E'), values('k'), dedupe(), count())],
  ['out().both().dedup().count()', () => t(V(), out('E'), both('E'), dedupe(), count())],
  [
    'choose(has(k), out(), in()).count()',
    () => t(V(), choose(t(has('k')), t(out('E')), t(in_('E'))), count()),
  ],
  [
    'coalesce(values(k), constant(-1)).sum()',
    () => t(V(), coalesce(t(values('k')), t(constant(-1))), sum()),
  ],
  [
    'out().order().by(n, desc).limit(10).values(n)',
    () => t(V(), out('E'), order().by('n', Order.desc), limit(10), values('n')),
  ],
  ['out().elementMap().limit(5)', () => t(V(), out('E'), elementMap(), limit(5))],
  [
    'out().has(k, lt(10)).out().count()',
    () => t(V(), out('E'), has('k', lt(10)), out('E'), count()),
  ],
  ['outE().has(w, 3).count()', () => t(V(), outE('E'), has('w', 3), count())],
  ['outE().values(w).groupCount()', () => t(V(), outE('E'), values('w'), groupCount())],
  [
    'out().values(n).is(gt(100000)).count()',
    () => t(V(), out('E'), values('n'), is(gt(100000)), count()),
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
