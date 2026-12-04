// Item 3150 census (rows replaced; fixture and harness are 3130's). Item 3130 census (TS Gremlin, 200,000 vertices / fanout 8, MIXED: `P` is NOT vacuous): families the 3077 census never
// covered: project / select, repeat with emit, optional, has on two keys, edge reductions over inE / bothE, group with
// a count value, order by an aggregate, dedup by key, tail, filter / not, sideEffect. No `path()` / `simplePath()` (the
// owner declined those). One warm-up and the median of 3 timed runs per row; ONLY=<substring> selects rows.
import { Graph } from '@lenke/core';
import {
  T,
  V,
  between,
  both,
  bothE,
  choose,
  count,
  dedupe,
  fold,
  groupCount,
  gt,
  gte,
  has,
  hasLabel,
  hasNot,
  id,
  in_,
  is,
  label,
  limit,
  local,
  max,
  mean,
  not,
  otherV,
  out,
  outE,
  repeat,
  sum,
  traversal,
  union,
  unfold,
  values,
  valueMap,
  where,
  within,
  without,
  aggregate,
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
  ['out().values(n).sum() (ctl)', () => t(V(), out('E'), values('n'), sum())],
  [
    'out().has(k, gte(0)).values(n).sum()',
    () => t(V(), out('E'), has('k', gte(0)), values('n'), sum()),
  ],
  [
    'out().has(k, within(..)).values(n).sum()',
    () => t(V(), out('E'), has('k', within(1, 2, 3)), values('n'), sum()),
  ],
  ['SUB out().values(n).count()', () => t(V(), out('E'), values('n'), count())],
  ['SUB out().hasKey(k).values(n).count()', () => t(V(), out('E'), has('k'), values('n'), count())],
  ['SUB out().values(n).sum()', () => t(V(), out('E'), values('n'), sum())],
  ['SUB out().hasKey(k).values(n).sum()', () => t(V(), out('E'), has('k'), values('n'), sum())],
  ['out().hasNot(k).values(n).mean()', () => t(V(), out('E'), hasNot('k'), values('n'), mean())],
  [
    'hasLabel(Q).both().dedup().count() (twin)',
    () => t(V(), hasLabel('Q'), both('E'), dedupe(), count()),
  ],
  ['out().dedup().count() (ctl)', () => t(V(), out('E'), dedupe(), count())],
  [
    'out().union(values(n), values(k)).sum() (ctl)',
    () => t(V(), out('E'), union(t(values('n')), t(values('k'))), sum()),
  ],
  [
    'hasLabel(Q).union(out().out().count(), in().count()).sum()',
    () => t(V(), hasLabel('Q'), union(t(out('E'), out('E'), count()), t(in_('E'), count())), sum()),
  ],
  ['out().groupCount().by(k) (ctl)', () => t(V(), out('E'), groupCount().by('k'))],
  ['out().groupCount().by(T.label)', () => t(V(), out('E'), groupCount().by(T.label))],
  ['out().groupCount().by(label())', () => t(V(), out('E'), groupCount().by(t(label())))],
  [
    'has(k, within(1,2,3)).out().count()',
    () => t(V(), has('k', within(1, 2, 3)), out('E'), count()),
  ],
  ['hasNot(k).out().values(n).sum()', () => t(V(), hasNot('k'), out('E'), values('n'), sum())],
  ['out().hasNot(k).count()', () => t(V(), out('E'), hasNot('k'), count())],
  [
    'repeat(out()).until(has(k,1)).count()',
    () => t(V(), hasLabel('Q'), repeat(t(out('E'))).until(t(has('k', 1))), limit(20000), count()),
  ],
  ['local(out().count()).sum()', () => t(V(), local(t(out('E'), count())), sum())],
  ['local(out().count()).max()', () => t(V(), local(t(out('E'), count())), max())],
  [
    'out().values(n).fold().unfold().sum()',
    () => t(V(), out('E'), values('n'), fold(), unfold(), sum()),
  ],
  [
    'choose(has(k), out(), in()).count()',
    () => t(V(), choose(t(has('k')), t(out('E')), t(in_('E'))), count()),
  ],
  ['out().label().groupCount()', () => t(V(), out('E'), label(), groupCount())],
  ['out().id().dedup().count()', () => t(V(), out('E'), id(), dedupe(), count())],
  ['out().dedup().by(k).count()', () => t(V(), out('E'), dedupe().by('k'), count())],
  ['outE().otherV().values(n).max()', () => t(V(), outE('E'), otherV(), values('n'), max())],
  [
    'bothE().otherV().dedup().count()',
    () => t(V(), hasLabel('Q'), bothE('E'), otherV(), dedupe(), count()),
  ],
  [
    'union(out().count(), in().count()).sum()',
    () => t(V(), union(t(out('E'), count()), t(in_('E'), count())), sum()),
  ],
  [
    'aggregate(x).out().count() via cap',
    () => t(V(), hasLabel('Q'), aggregate('x'), out('E'), count()),
  ],
  [
    'out().where(values(n).is(gt(100000))).count()',
    () => t(V(), out('E'), where(t(values('n'), is(gt(100000)))), count()),
  ],
  [
    'out().has(n, between(1000, 50000)).count()',
    () => t(V(), out('E'), has('n', between(1000, 50000)), count()),
  ],
  [
    'out().not(has(k)).values(n).mean()',
    () => t(V(), out('E'), not(t(has('k'))), values('n'), mean()),
  ],
  ['out().valueMap(k).limit(100)', () => t(V(), out('E'), valueMap('k'), limit(100))],
  [
    'out().out().has(k, without(1,2)).count()',
    () => t(V(), out('E'), out('E'), has('k', without(1, 2)), count()),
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
