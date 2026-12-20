/**
 * Item 3077 census: composite Gremlin shapes adjacent to items 3066-3076, at 200,000 vertices / fanout 8.
 * ONLY=<substr> runs matching rows alone. Each row median of 3 warm reps.
 */
import { Graph } from '@lenke/core';
import {
  Order,
  V,
  both,
  choose,
  coalesce,
  constant,
  count,
  dedupe,
  group,
  groupCount,
  gt,
  has,
  in_,
  is,
  limit,
  local,
  max,
  order,
  out,
  outE,
  inV,
  range,
  repeat,
  sum,
  traversal,
  union,
  values,
  where,
  fold,
  mean,
} from '@lenke/gremlin';
import { run } from '@lenke/gremlin';

const g = new Graph();
const N = 200000;

for (let i = 0; i < N; i++) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties: { k: i % 97, n: i },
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

// MIXED=1 (item 3120): one ISOLATED vertex without `P` (no edges, so no answer moves) makes `P` non-vacuous, the arm a
// real schema takes (item 3101's census mode, `label-vacuity-gates-fast-paths`).
if (process.env.MIXED === '1') {
  g.addVertex({ id: 'off-label', labels: ['X'], properties: {} });
}

const t = traversal;
const rows: [string, () => unknown][] = [
  // Item 3121: the per-branch cost of item 3120's split, and its edge-step twin's pieces.
  ['out().values(n).sum()', () => t(V(), out('E'), values('n'), sum())],
  ['out().count()', () => t(V(), out('E'), count())],
  ['out().values(n).max()', () => t(V(), out('E'), values('n'), max())],
  ['outE().inV().count()', () => t(V(), outE('E'), inV(), count())],
  ['out().order().by(n).range(5,15)', () => t(V(), out('E'), order().by('n'), range(5, 15))],
  [
    'out().out().order().by(k).by(n).limit(10)',
    () => t(V(), out('E'), out('E'), order().by('k').by('n'), limit(10)),
  ],
  [
    'out().out().order().by(n,desc).limit(10).values(n)',
    () => t(V(), out('E'), out('E'), order().by('n', Order.desc), limit(10), values('n')),
  ],
  [
    'out().out().values(n).dedup().count()',
    () => t(V(), out('E'), out('E'), values('n'), dedupe(), count()),
  ],
  ['both().both().groupCount().by(k)', () => t(V(), both('E'), both('E'), groupCount().by('k'))],
  [
    'out().where(out().count().is(gt(5))).values(n).sum()',
    () => t(V(), out('E'), where(t(out('E'), count(), is(gt(5)))), values('n'), sum()),
  ],
  [
    'repeat(out()).times(3).values(n).max()',
    () => t(V(), repeat(t(out('E'))).times(3), values('n'), max()),
  ],
  ['outE().inV().values(n).sum()', () => t(V(), outE('E'), inV(), values('n'), sum())],
  [
    'coalesce(out(), in()).values(n).max()',
    () => t(V(), coalesce(t(out('E')), t(in_('E'))), values('n'), max()),
  ],
  [
    'out().choose(has(k,1), out(), in()).count()',
    () => t(V(), out('E'), choose(t(has('k', 1)), t(out('E')), t(in_('E'))), count()),
  ],
  [
    'out().union(values(n), values(k)).sum()',
    () => t(V(), out('E'), union(t(values('n')), t(values('k'))), sum()),
  ],
  [
    'group().by(k).by(out().out().count())',
    () =>
      t(
        V(),
        group()
          .by('k')
          .by(t(out('E'), out('E'), count())),
      ),
  ],
  [
    'out().local(out().values(n).fold()).count()',
    () => t(V(), out('E'), local(t(out('E'), values('n'), fold())), count()),
  ],
  [
    'out().group().by(k).by(values(n).mean())',
    () =>
      t(
        V(),
        out('E'),
        group()
          .by('k')
          .by(t(values('n'), mean())),
      ),
  ],
  ['out().out().groupCount().by(k)', () => t(V(), out('E'), out('E'), groupCount().by('k'))],
  [
    'out().has(k,1).out().values(n).sum()',
    () => t(V(), out('E'), has('k', 1), out('E'), values('n'), sum()),
  ],
  [
    'coalesce(out().has(k,1), constant(0)).count()',
    () => t(V(), coalesce(t(out('E'), has('k', 1)), t(constant(0))), count()),
  ],
];

for (const [name, mk] of rows) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) {
    continue;
  }

  const tr = mk();
  const ts: number[] = [];

  try {
    for (let r = 0; r < 3; r++) {
      const s = performance.now();

      void [...run(tr as never, g)];
      ts.push(performance.now() - s);
    }

    console.log(
      [...ts]
        .sort((x, y) => x - y)[1]
        .toFixed(1)
        .padStart(9),
      name,
    );
  } catch (error) {
    console.log('   RAISED', name, String(error).slice(0, 80));
  }
}
