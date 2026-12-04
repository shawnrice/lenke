// Item 3183 census (rows replaced; fixture and harness are 3130's). Item 3174 census (rows replaced; fixture and harness are 3130's). Item 3168 census (rows replaced; fixture and harness are 3130's). Item 3150 census (rows replaced; fixture and harness are 3130's). Item 3130 census (TS Gremlin, 200,000 vertices / fanout 8, MIXED: `P` is NOT vacuous): families the 3077 census never
// covered: project / select, repeat with emit, optional, has on two keys, edge reductions over inE / bothE, group with
// a count value, order by an aggregate, dedup by key, tail, filter / not, sideEffect. No `path()` / `simplePath()` (the
// owner declined those). One warm-up and the median of 3 timed runs per row; ONLY=<substring> selects rows.
import { Graph } from '@lenke/core';
import {
  Scope,
  E,
  V,
  both,
  choose,
  coalesce,
  constant,
  count,
  dedupe,
  fold,
  group,
  groupCount,
  gt,
  has,
  hasLabel,
  id,
  inE,
  in_,
  is,
  local,
  max,
  mean,
  optional,
  order,
  out,
  outE,
  outV,
  range,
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
  ['X8 out().out().groupCount().by(k)', () => t(V(), out('E'), out('E'), groupCount().by('k'))],
  ['X9 out().values(k).groupCount()', () => t(V(), out('E'), values('k'), groupCount())],
  ['X6 E().values(w).max()', () => t(E(), values('w'), max())],
  ['X7 E().hasLabel(E).values(w).max()', () => t(E(), hasLabel('E'), values('w'), max())],
  ['X3 out().values(k).dedup().count()', () => t(V(), out('E'), values('k'), dedupe(), count())],
  ['X4 out().has(n, gt(100000)).count()', () => t(V(), out('E'), has('n', gt(100000)), count())],
  [
    'X5 out().has(n, gt(100000)).values(k).count()',
    () => t(V(), out('E'), has('n', gt(100000)), values('k'), count()),
  ],
  [
    'X2 where(out().count().is(gt(5))).count()',
    () => t(V(), where(t(out('E'), count(), is(gt(5)))), count()),
  ],
  ['X1 where(outE().has(w, 0)).count()', () => t(V(), where(t(outE('E'), has('w', 0))), count())],
  ['out().values(n).sum() (ctl)', () => t(V(), out('E'), values('n'), sum())],
  ['groupCount().by(out().count())', () => t(V(), groupCount().by(t(out('E'), count())))],
  [
    'group().by(out().count()).by(count())',
    () =>
      t(
        V(),
        group()
          .by(t(out('E'), count()))
          .by(t(count())),
      ),
  ],
  ['out().in().count()', () => t(V(), out('E'), in_('E'), count())],
  ['both().both().count()', () => t(V(), both('E'), both('E'), count())],
  [
    'out().values(n).fold().count(local)',
    () => t(V(), out('E'), values('n'), fold(), count(Scope.local)),
  ],
  ['out().id().dedup().count()', () => t(V(), out('E'), id(), dedupe(), count())],
  [
    'out().order().by(n).range(10, 20).values(n)',
    () => t(V(), out('E'), order().by('n'), range(10, 20), values('n')),
  ],
  ['out().tail(5).values(n)', () => t(V(), out('E'), tail(5), values('n'))],
  [
    'choose(out().count().is(gt(5)), constant(1), constant(0)).sum()',
    () => t(V(), choose(t(out('E'), count(), is(gt(5))), t(constant(1)), t(constant(0))), sum()),
  ],
  ['coalesce(out(F), out(E)).count()', () => t(V(), coalesce(t(out('F')), t(out('E'))), count())],
  ['optional(out(F)).values(n).sum()', () => t(V(), optional(t(out('F'))), values('n'), sum())],
  [
    'out().has(n, gt(100000)).values(k).dedup().count()',
    () => t(V(), out('E'), has('n', gt(100000)), values('k'), dedupe(), count()),
  ],
  [
    'outE().has(w, 0).outV().dedup().count()',
    () => t(V(), outE('E'), has('w', 0), outV(), dedupe(), count()),
  ],
  ['both().hasLabel(Q).count()', () => t(V(), both('E'), hasLabel('Q'), count())],
  [
    'hasLabel(Q).out().out().dedup().values(n).max()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), dedupe(), values('n'), max()),
  ],
  ['out().values(n).mean()', () => t(V(), out('E'), values('n'), mean())],
  [
    'local(outE().values(w).fold()).count()',
    () => t(V(), local(t(outE('E'), values('w'), fold())), count()),
  ],
  [
    'out().out().values(k).groupCount()',
    () => t(V(), out('E'), out('E'), values('k'), groupCount()),
  ],
  ['inE().values(w).max()', () => t(V(), inE('E'), values('w'), max())],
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
