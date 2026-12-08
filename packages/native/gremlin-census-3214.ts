// Item 3214 census (rows replaced; fixture and harness are 3130's): properties / label / id projections, hasNot and
// values().is() filters, three-hop and repeat-3 counts, constant().sum(), per-vertex local sums, grouped counts by
// label and by a sub-traversal, E() starts. Item 3199 census (rows replaced; fixture and harness are 3130's). One
// warm-up and the median of 3 timed runs per row; ONLY=<substring> selects rows.
import { heapStats } from 'bun:jsc';

import { Graph } from '@lenke/core';
import {
  eq,
  identity,
  T,
  cyclicPath,
  outV,
  match,
  skip,
  bothV,
  E,
  within,
  lt,
  neq,
  path,
  store,
  sideEffect,
  aggregate,
  cap,
  select,
  Column,
  bothE,
  otherV,
  barrier,
  tail,
  range,
  mean,
  min,
  both,
  inE,
  Scope,
  and,
  or,
  choose,
  coalesce,
  filter,
  flatMap,
  fold,
  not,
  optional,
  simplePath,
  unfold,
  union,
  as_,
  dedupe,
  elementMap,
  hasValue,
  map,
  math,
  project,
  valueMap,
  Order,
  V,
  constant,
  count,
  gt,
  group,
  groupCount,
  has,
  hasLabel,
  hasNot,
  id,
  inV,
  in_,
  is,
  label,
  limit,
  local,
  max,
  order,
  out,
  outE,
  properties,
  repeat,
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
  // Item 3622: AQ12's twins (an edge top-k by property, then the far end).
  [
    'BJ1 outE().order().by(w, desc).limit(5).inV().values(n)',
    () => t(V(), outE('E'), order().by('w', Order.desc), limit(5), inV(), values('n')),
  ],
  [
    'BJ2 E().order().by(w, desc).limit(5).inV().values(n)',
    () => t(E(), order().by('w', Order.desc), limit(5), inV(), values('n')),
  ],
  [
    'BJ3 hasLabel(Q).outE().order().by(w, desc).limit(5).values(w)',
    () => t(V(), hasLabel('Q'), outE('E'), order().by('w', Order.desc), limit(5), values('w')),
  ],
  // Item 3613: census batch BI (emit repeats, path counts, project rows, order by count pages, label groups after a hop,
  // inE sums, aggregate/cap, two-hop value dedups, choose over a hop, optional, mid-pipeline limit, order+range,
  // where(neq) with as).
  [
    'BI1 hasLabel(Q).repeat(out()).emit().times(2).count()',
    () =>
      t(
        V(),
        hasLabel('Q'),
        repeat(t(out('E')))
          .emit()
          .times(2),
        count(),
      ),
  ],
  ['BI2 hasLabel(Q).out().path().count()', () => t(V(), hasLabel('Q'), out('E'), path(), count())],
  [
    'BI3 hasLabel(Q).project(a,b).by(n).by(k).limit(5)',
    () => t(V(), hasLabel('Q'), project('a', 'b').by('n').by('k'), limit(5)),
  ],
  [
    'BI4 hasLabel(Q).order().by(out().count(), desc).limit(3).values(n)',
    () =>
      t(V(), hasLabel('Q'), order().by(t(out('E'), count()), Order.desc), limit(3), values('n')),
  ],
  ['BI5 out().label().groupCount()', () => t(V(), out('E'), label(), groupCount())],
  [
    'BI6 hasLabel(Q).inE().values(w).sum()',
    () => t(V(), hasLabel('Q'), inE('E'), values('w'), sum()),
  ],
  [
    'BI7 hasLabel(Q).aggregate(x).cap(x).count(local)',
    () => t(V(), hasLabel('Q'), aggregate('x'), cap('x'), count(Scope.local)),
  ],
  [
    'BI8 hasLabel(Q).out().out().values(k).dedup().count()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), values('k'), dedupe(), count()),
  ],
  [
    'BI9 choose(out().has(k,1), constant(1), constant(0)).sum()',
    () => t(V(), choose(t(out('E'), has('k', 1)), t(constant(1)), t(constant(0))), sum()),
  ],
  [
    'BI10 hasLabel(Q).optional(out()).count()',
    () => t(V(), hasLabel('Q'), optional(t(out('E'))), count()),
  ],
  [
    'BI11 out().limit(1000).values(n).sum()',
    () => t(V(), out('E'), limit(1000), values('n'), sum()),
  ],
  [
    'BI12 hasLabel(Q).values(n).order().range(10,20).sum()',
    () => t(V(), hasLabel('Q'), values('n'), order(), range(10, 20), sum()),
  ],
  [
    'BI13 hasLabel(Q).as(a).out().where(neq(a)).count()',
    () => t(V(), hasLabel('Q'), as_('a'), out('E'), where(neq('a')), count()),
  ],
  ['BI14 has(k,1).out().out().count()', () => t(V(), has('k', 1), out('E'), out('E'), count())],
  [
    'BI15 hasLabel(Q).out().values(k).max()',
    () => t(V(), hasLabel('Q'), out('E'), values('k'), max()),
  ],
  [
    'BI16 hasLabel(Q).group().by(k).by(out().count())',
    () =>
      t(
        V(),
        hasLabel('Q'),
        group()
          .by('k')
          .by(t(out('E'), count())),
      ),
  ],
  [
    'BI17 E().has(w,1).outV().dedup().count()',
    () => t(E(), has('w', 1), outV(), dedupe(), count()),
  ],
  [
    'BI18 hasLabel(Q).both().hasLabel(Q).count()',
    () => t(V(), hasLabel('Q'), both('E'), hasLabel('Q'), count()),
  ],
  // Item 3600: per-vertex every/some closures in degree-where-count.ts (each row reaches one site).
  [
    'BH1 where(out()).where(in()).count()',
    () => t(V(), where(t(out('E'))), where(t(in_('E'))), count()),
  ],
  ['BH2 and(out(), in()).count()', () => t(V(), and(t(out('E')), t(in_('E'))), count())],
  [
    'BH3 or(has(k,1), has(k,2), out()).count()',
    () => t(V(), or(t(has('k', 1)), t(has('k', 2)), t(out('E'))), count()),
  ],
  [
    'BH4 or(has(k,1).has(n,gt(5)), out()).count()',
    () => t(V(), or(t(has('k', 1), has('n', gt(5))), t(out('E'))), count()),
  ],
  [
    'BH5 and(out(), in()).out().count()',
    () => t(V(), and(t(out('E')), t(in_('E'))), out('E'), count()),
  ],
  [
    'BHx1 where(out()).where(in()).out().count()',
    () => t(V(), where(t(out('E'))), where(t(in_('E'))), out('E'), count()),
  ],
  [
    'BHx2 and(out(), in()).values(n).sum()',
    () => t(V(), and(t(out('E')), t(in_('E'))), values('n'), sum()),
  ],
  [
    'BHc1 out().and(out(), has(k)).count()',
    () => t(V(), out('E'), and(t(out('E')), t(has('k'))), count()),
  ],
  ['BHc2 and(out(), has(k,1)).count()', () => t(V(), and(t(out('E')), t(has('k', 1))), count())],
  [
    'BHc3 out().and(out(), in()).count()',
    () => t(V(), out('E'), and(t(out('E')), t(in_('E'))), count()),
  ],
  [
    'BHy1 where(out()).where(in()).values(n).sum()',
    () => t(V(), where(t(out('E'))), where(t(in_('E'))), values('n'), sum()),
  ],
  ['BHy2 where(out()).values(n).sum()', () => t(V(), where(t(out('E'))), values('n'), sum())],
  ['BHy3 where(in()).values(n).sum()', () => t(V(), where(t(in_('E'))), values('n'), sum())],
  ['BH6 not(out()).not(in()).count()', () => t(V(), not(t(out('E'))), not(t(in_('E'))), count())],
  // Item 3597: hasNot sibling audit (each row paired with its has(k) twin).
  ['BG1a has(k).out().out().count()', () => t(V(), has('k'), out('E'), out('E'), count())],
  ['BG1b hasNot(k).out().out().count()', () => t(V(), hasNot('k'), out('E'), out('E'), count())],
  ['BG2a has(k).out().values(n).sum()', () => t(V(), has('k'), out('E'), values('n'), sum())],
  ['BG2b hasNot(k).out().values(n).sum()', () => t(V(), hasNot('k'), out('E'), values('n'), sum())],
  ['BG3a has(k).outE().count()', () => t(V(), has('k'), outE('E'), count())],
  ['BG3b hasNot(k).outE().count()', () => t(V(), hasNot('k'), outE('E'), count())],
  ['BG4a out().has(k).count()', () => t(V(), out('E'), has('k'), count())],
  ['BG4b out().hasNot(k).count()', () => t(V(), out('E'), hasNot('k'), count())],
  ['BG5a has(k).values(n).sum()', () => t(V(), has('k'), values('n'), sum())],
  ['BG5b hasNot(k).values(n).sum()', () => t(V(), hasNot('k'), values('n'), sum())],
  [
    'BG6a hasLabel(Q).has(k).out().count()',
    () => t(V(), hasLabel('Q'), has('k'), out('E'), count()),
  ],
  [
    'BG6b hasLabel(Q).hasNot(k).out().count()',
    () => t(V(), hasLabel('Q'), hasNot('k'), out('E'), count()),
  ],
  ['BG7a has(k).out().groupCount().by(k)', () => t(V(), has('k'), out('E'), groupCount().by('k'))],
  [
    'BG7b hasNot(k).out().groupCount().by(k)',
    () => t(V(), hasNot('k'), out('E'), groupCount().by('k')),
  ],
  ['BG8a has(k).out().dedup().count()', () => t(V(), has('k'), out('E'), dedupe(), count())],
  ['BG8b hasNot(k).out().dedup().count()', () => t(V(), hasNot('k'), out('E'), dedupe(), count())],
  // Item 3594: census batch BF (edge-filtered hops, hasNot starts, where-gated counts, coalesce groups, project counts,
  // fold/unfold, in-hops from value filters, local reducers).
  [
    'BF1 outE().has(w,2).inV().dedup().count()',
    () => t(V(), outE('E'), has('w', 2), inV(), dedupe(), count()),
  ],
  ['BFz1 has(k).out().count()', () => t(V(), has('k'), out('E'), count())],
  ['BFz2 hasNot(k).count()', () => t(V(), hasNot('k'), count())],
  ['BFz3 has(k,lt(10)).out().count()', () => t(V(), has('k', lt(10)), out('E'), count())],
  ['BF2 hasNot(k).out().count()', () => t(V(), hasNot('k'), out('E'), count())],
  ['BF3 where(out().has(k,1)).count()', () => t(V(), where(t(out('E'), has('k', 1))), count())],
  ['BF4 has(k,lt(10)).in().count()', () => t(V(), has('k', lt(10)), in_('E'), count())],
  [
    'BFy1 coalesce(values(k), constant(-1)).sum()',
    () => t(V(), coalesce(t(values('k')), t(constant(-1))), sum()),
  ],
  [
    'BFy2 out().coalesce(values(k), constant(-1)).groupCount()',
    () => t(V(), out('E'), coalesce(t(values('k')), t(constant(-1))), groupCount()),
  ],
  ['BFy3 values(k).groupCount()', () => t(V(), values('k'), groupCount())],
  [
    'BF5 coalesce(values(k), constant(-1)).groupCount()',
    () => t(V(), coalesce(t(values('k')), t(constant(-1))), groupCount()),
  ],
  [
    'BF6 hasLabel(Q).project(a,b).by(n).by(out().count()).count()',
    () =>
      t(
        V(),
        hasLabel('Q'),
        project('a', 'b')
          .by('n')
          .by(t(out('E'), count())),
        count(),
      ),
  ],
  [
    'BF7 hasLabel(Q).values(n).fold().unfold().count()',
    () => t(V(), hasLabel('Q'), values('n'), fold(), unfold(), count()),
  ],
  ['BF8 out().has(k,5).count()', () => t(V(), out('E'), has('k', 5), count())],
  [
    'BFw1 where(out().hasLabel(Q)).count()',
    () => t(V(), where(t(out('E'), hasLabel('Q'))), count()),
  ],
  ['BFw2 not(out()).count()', () => t(V(), not(t(out('E'))), count())],
  ['BFw3 not(out().has(k,1)).count()', () => t(V(), not(t(out('E'), has('k', 1))), count())],
  ['BF9 not(out().hasLabel(Q)).count()', () => t(V(), not(t(out('E'), hasLabel('Q'))), count())],
  ['BFx1 E().has(w,within(1,2)).count()', () => t(E(), has('w', within(1, 2)), count())],
  ['BFx2 E().inV().count()', () => t(E(), inV(), count())],
  ['BFx3 E().has(w,2).inV().count()', () => t(E(), has('w', 2), inV(), count())],
  [
    'BF10 E().has(w,within(1,2)).inV().count()',
    () => t(E(), has('w', within(1, 2)), inV(), count()),
  ],
  [
    'BFv1 local(out().values(n).sum()).max()',
    () => t(V(), local(t(out('E'), values('n'), sum())), max()),
  ],
  [
    'BFv2 hasLabel(Q).local(out().count()).max()',
    () => t(V(), hasLabel('Q'), local(t(out('E'), count())), max()),
  ],
  [
    'BF11 hasLabel(Q).local(out().values(n).sum()).max()',
    () => t(V(), hasLabel('Q'), local(t(out('E'), values('n'), sum())), max()),
  ],
  [
    'BF12 has(k,3).out().out().values(n).max()',
    () => t(V(), has('k', 3), out('E'), out('E'), values('n'), max()),
  ],
  ['BF13 outE().has(w,gt(2)).count()', () => t(V(), outE('E'), has('w', gt(2)), count())],
  [
    'BF14 hasLabel(Q).out().values(k).groupCount()',
    () => t(V(), hasLabel('Q'), out('E'), values('k'), groupCount()),
  ],
  [
    'BF15 has(k,within(1,2)).both().dedup().count()',
    () => t(V(), has('k', within(1, 2)), both('E'), dedupe(), count()),
  ],
  [
    'BF16 hasLabel(Q).values(n).order().by(desc).range(100,105)',
    () => t(V(), hasLabel('Q'), values('n'), order().by(Order.desc), range(100, 105)),
  ],
  ['BF17 out().id().dedup().count()', () => t(V(), out('E'), id(), dedupe(), count())],
  [
    'BF18 has(k,gt(90)).outE().values(w).mean()',
    () => t(V(), has('k', gt(90)), outE('E'), values('w'), mean()),
  ],
  // Item 3583: census batch BE (dedup over hops, union / local / coalesce / not / where, grouped reducers, both sums).
  [
    'BE1 hasLabel(Q).values(n).order().by(desc).limit(10)',
    () => t(V(), hasLabel('Q'), values('n'), order().by(Order.desc), limit(10)),
  ],
  ['BE2 out().dedup().count()', () => t(V(), out('E'), dedupe(), count())],
  ['BE3 both().count()', () => t(V(), both('E'), count())],
  ['BE4 union(out(), in()).count()', () => t(V(), union(t(out('E')), t(in_('E'))), count())],
  [
    'BE5 hasLabel(Q).out().groupCount().by(k)',
    () => t(V(), hasLabel('Q'), out('E'), groupCount().by('k')),
  ],
  ['BE6 local(out().limit(2)).count()', () => t(V(), local(t(out('E'), limit(2))), count())],
  [
    'BE7 hasLabel(Q).values(k).dedup().count()',
    () => t(V(), hasLabel('Q'), values('k'), dedupe(), count()),
  ],
  [
    'BE8 out().hasLabel(Q).values(n).mean()',
    () => t(V(), out('E'), hasLabel('Q'), values('n'), mean()),
  ],
  [
    'BE9 hasLabel(Q).group().by(k).by(values(n).max())',
    () =>
      t(
        V(),
        hasLabel('Q'),
        group()
          .by('k')
          .by(t(values('n'), max())),
      ),
  ],
  [
    'BE10 hasLabel(Q).out().out().dedup().count()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), dedupe(), count()),
  ],
  ['BE11 where(out().has(k,1)).count()', () => t(V(), where(t(out('E'), has('k', 1))), count())],
  [
    'BE12 hasLabel(Q).inE().values(w).groupCount()',
    () => t(V(), hasLabel('Q'), inE('E'), values('w'), groupCount()),
  ],
  [
    'BE13 coalesce(out().has(k,1), in()).count()',
    () => t(V(), coalesce(t(out('E'), has('k', 1)), t(in_('E'))), count()),
  ],
  [
    'BE14 hasLabel(Q).outE().inV().dedup().count()',
    () => t(V(), hasLabel('Q'), outE('E'), inV(), dedupe(), count()),
  ],
  ['BE15 out().values(k).groupCount()', () => t(V(), out('E'), values('k'), groupCount())],
  ['BE16 not(out().has(k,1)).count()', () => t(V(), not(t(out('E'), has('k', 1))), count())],
  [
    'BE17 hasLabel(Q).both().values(k).sum()',
    () => t(V(), hasLabel('Q'), both('E'), values('k'), sum()),
  ],
  [
    'BEo18 oracle identity',
    () => t(V(), hasLabel('Q'), out('E'), identity(), order().by('n'), limit(3), values('k')),
  ],
  ['BEo18b ids', () => t(V(), hasLabel('Q'), out('E'), order().by('n'), limit(3), id())],
  [
    'BEx1 group().by(k).by(values(n).max())',
    () =>
      t(
        V(),
        group()
          .by('k')
          .by(t(values('n'), max())),
      ),
  ],
  [
    'BEx2 hasLabel(Q).group().by(k).by(values(n).sum())',
    () =>
      t(
        V(),
        hasLabel('Q'),
        group()
          .by('k')
          .by(t(values('n'), sum())),
      ),
  ],
  [
    'BEx3 out().group().by(k).by(values(n).max())',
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
    'BEx4 group().by(k).by(values(n).sum())',
    () =>
      t(
        V(),
        group()
          .by('k')
          .by(t(values('n'), sum())),
      ),
  ],
  [
    'BEy1 choose(has(k,1), values(n), constant(0)).sum()',
    () => t(V(), choose(t(has('k', 1)), t(values('n')), t(constant(0))), sum()),
  ],
  [
    'BEy2 hasLabel(Q).choose(has(k,1), values(n), constant(0)).sum()',
    () => t(V(), hasLabel('Q'), choose(t(has('k', 1)), t(values('n')), t(constant(0))), sum()),
  ],
  [
    'BEy3 out().choose(has(k,1), values(n), constant(0)).sum()',
    () => t(V(), out('E'), choose(t(has('k', 1)), t(values('n')), t(constant(0))), sum()),
  ],
  [
    'BEz1 hasLabel(Q).outE().values(w).groupCount()',
    () => t(V(), hasLabel('Q'), outE('E'), values('w'), groupCount()),
  ],
  ['BEz2 inE().values(w).groupCount()', () => t(V(), inE('E'), values('w'), groupCount())],
  ['BEz3 outE().values(w).groupCount()', () => t(V(), outE('E'), values('w'), groupCount())],
  [
    'BE18 hasLabel(Q).out().order().by(n).limit(3).values(k)',
    () => t(V(), hasLabel('Q'), out('E'), order().by('n'), limit(3), values('k')),
  ],
  // Item 3567: census batch BD (the edge family after items 3564-3566: start-filtered, reducers, groups, pages, both).
  [
    'BD1 hasLabel(Q).outE().values(w).sum()',
    () => t(V(), hasLabel('Q'), outE('E'), values('w'), sum()),
  ],
  [
    'BD2 hasLabel(Q).outE().has(w, 3).count()',
    () => t(V(), hasLabel('Q'), outE('E'), has('w', 3), count()),
  ],
  [
    'BD3 hasLabel(Q).outE().values(w).groupCount()',
    () => t(V(), hasLabel('Q'), outE('E'), values('w'), groupCount()),
  ],
  ['BD4 outE().values(w).dedup()', () => t(V(), outE('E'), values('w'), dedupe())],
  ['BD5 outE().values(w).mean()', () => t(V(), outE('E'), values('w'), mean())],
  [
    'BD6 hasLabel(Q).outE().inV().values(n).max()',
    () => t(V(), hasLabel('Q'), outE('E'), inV(), values('n'), max()),
  ],
  [
    'BD7 inE().order().by(w).limit(5).id()',
    () => t(V(), inE('E'), order().by('w'), limit(5), id()),
  ],
  ['BD8 bothE().values(w).sum()', () => t(V(), bothE('E'), values('w'), sum())],
  ['BD9 hasLabel(Q).bothE().count()', () => t(V(), hasLabel('Q'), bothE('E'), count())],
  [
    'BD10 outE().has(w, 4).outV().dedup().count()',
    () => t(V(), outE('E'), has('w', 4), outV(), dedupe(), count()),
  ],
  [
    'BD11 hasLabel(Q).outE().values(w).fold()',
    () => t(V(), hasLabel('Q'), outE('E'), values('w'), fold()),
  ],
  [
    'BD12 outE().group().by(w).by(count())',
    () => t(V(), outE('E'), group().by('w').by(t(count()))),
  ],
  [
    'BD13 hasLabel(Q).outE().has(w, within(1,2)).inV().id()',
    () => t(V(), hasLabel('Q'), outE('E'), has('w', within(1, 2)), inV(), id()),
  ],
  ['BD14 outE().values(w).min()', () => t(V(), outE('E'), values('w'), min())],
  ['BD15 E().values(w).groupCount()', () => t(E(), values('w'), groupCount())],
  [
    'BD16 hasLabel(Q).outE().values(w).tail(3)',
    () => t(V(), hasLabel('Q'), outE('E'), values('w'), tail(3)),
  ],
  [
    'BD17 hasLabel(Q).outE().values(w).is(gt(2)).count()',
    () => t(V(), hasLabel('Q'), outE('E'), values('w'), is(gt(2)), count()),
  ],
  ['BDx1 outE().has(w, 3).count()', () => t(V(), outE('E'), has('w', 3), count())],
  [
    'BDx2 hasLabel(Q).outE().has(w, 3).values(w).sum()',
    () => t(V(), hasLabel('Q'), outE('E'), has('w', 3), values('w'), sum()),
  ],
  [
    'BDx3 hasLabel(Q).out().has(n, 3).count()',
    () => t(V(), hasLabel('Q'), out('E'), has('n', 3), count()),
  ],
  [
    'BDx4 choose(has(k,1).has(n,gt(5)), out(), in()).count()',
    () => t(V(), choose(t(has('k', 1), has('n', gt(5))), t(out('E')), t(in_('E'))), count()),
  ],
  [
    'BDx5 out().outE().has(w, 3).inV().count()',
    () => t(V(), out('E'), outE('E'), has('w', 3), inV(), count()),
  ],
  [
    'BDy1 outE().order().by(w, desc).limit(5).id()',
    () => t(V(), outE('E'), order().by('w', Order.desc), limit(5), id()),
  ],
  [
    'BDy2 hasLabel(Q).inE().order().by(w).limit(3).values(w)',
    () => t(V(), hasLabel('Q'), inE('E'), order().by('w'), limit(3), values('w')),
  ],
  [
    'BDy3 outE().has(w, 2).inV().order().by(n).limit(4).id()',
    () => t(V(), outE('E'), has('w', 2), inV(), order().by('n'), limit(4), id()),
  ],
  ['BDz1 V().values(n).groupCount()', () => t(V(), values('n'), groupCount())],
  ['BDz2 E().values(w).sum()', () => t(E(), values('w'), sum())],
  ['BDz3 E().values(w)', () => t(E(), values('w'))],
  ['BDz4 E().values(w).dedup()', () => t(E(), values('w'), dedupe())],
  ['BDz5 E().values(w).order().limit(5)', () => t(E(), values('w'), order(), limit(5))],
  ['BDz6 E().values(w).mean()', () => t(E(), values('w'), mean())],
  ['BDz7 E().values(w).max()', () => t(E(), values('w'), max())],
  ['BDz8 E().values(w).count()', () => t(E(), values('w'), count())],
  ['BDz9 E().values(w).fold()', () => t(E(), values('w'), fold())],
  [
    'BDx6 hasLabel(Q).choose(has(k,1), out(), in()).count()',
    () => t(V(), hasLabel('Q'), choose(t(has('k', 1)), t(out('E')), t(in_('E'))), count()),
  ],
  [
    'BDx7 out().choose(has(k,1), out(), in()).count()',
    () => t(V(), out('E'), choose(t(has('k', 1)), t(out('E')), t(in_('E'))), count()),
  ],
  ['BD18 hasLabel(Q).outE().count()', () => t(V(), hasLabel('Q'), outE('E'), count())],
  // Item 3553: census batch BC (pages in BOTH directions, project / group / local shapes, degree-gated filters).
  [
    'BC1 hasLabel(Q).order().by(n, desc).limit(5).values(n)',
    () => t(V(), hasLabel('Q'), order().by('n', Order.desc), limit(5), values('n')),
  ],
  [
    'BC2 hasLabel(Q).order().by(n).limit(5).values(n)',
    () => t(V(), hasLabel('Q'), order().by('n'), limit(5), values('n')),
  ],
  [
    'BC3 out().order().by(n, desc).limit(5).values(n)',
    () => t(V(), out('E'), order().by('n', Order.desc), limit(5), values('n')),
  ],
  [
    'BC4 hasLabel(Q).project(n,d).by(n).by(out().count())',
    () =>
      t(
        V(),
        hasLabel('Q'),
        project('n', 'd')
          .by('n')
          .by(t(out('E'), count())),
      ),
  ],
  [
    'BC5 project(n,d) ordered by d desc limit 5',
    () =>
      t(
        V(),
        hasLabel('Q'),
        project('n', 'd')
          .by('n')
          .by(t(out('E'), count())),
        order().by(t(select('d')), Order.desc),
        limit(5),
      ),
  ],
  [
    'BC6 group().by(k).by(values(n).sum())',
    () =>
      t(
        V(),
        group()
          .by('k')
          .by(t(values('n'), sum())),
      ),
  ],
  ['BC7 group().by(k).by(count())', () => t(V(), group().by('k').by(t(count())))],
  [
    'BC8 hasLabel(Q).out().dedup().count()',
    () => t(V(), hasLabel('Q'), out('E'), dedupe(), count()),
  ],
  [
    'BC9 hasLabel(Q).outE().order().by(w, desc).limit(5).values(w)',
    () => t(V(), hasLabel('Q'), outE('E'), order().by('w', Order.desc), limit(5), values('w')),
  ],
  ['BC10 hasLabel(Q).elementMap().limit(10)', () => t(V(), hasLabel('Q'), elementMap(), limit(10))],
  [
    'BC11 where(outE().count().is(gt(8))).count()',
    () => t(V(), where(t(outE('E'), count(), is(gt(8)))), count()),
  ],
  [
    'BC12 hasLabel(Q).out().values(k).dedup().count()',
    () => t(V(), hasLabel('Q'), out('E'), values('k'), dedupe(), count()),
  ],
  [
    'BC13 has(k, within(1,2,3)).out().values(n).sum()',
    () => t(V(), has('k', within(1, 2, 3)), out('E'), values('n'), sum()),
  ],
  [
    'BC14 hasLabel(Q).map(out().values(n).max()).sum()',
    () => t(V(), hasLabel('Q'), map(t(out('E'), values('n'), max())), sum()),
  ],
  [
    'BC15 hasLabel(Q).out().has(k, lt(10)).values(n).mean()',
    () => t(V(), hasLabel('Q'), out('E'), has('k', lt(10)), values('n'), mean()),
  ],
  [
    'BC16 hasLabel(Q).order().by(out().count(), desc).limit(5).values(n)',
    () =>
      t(V(), hasLabel('Q'), order().by(t(out('E'), count()), Order.desc), limit(5), values('n')),
  ],
  [
    'BC17 values(n).order().by(desc).limit(5)',
    () => t(V(), values('n'), order().by(Order.desc), limit(5)),
  ],
  [
    'BC18 hasLabel(Q).out().groupCount().by(k).unfold().order().by(values, desc).limit(5)',
    () =>
      t(
        V(),
        hasLabel('Q'),
        out('E'),
        groupCount().by('k'),
        unfold(),
        order().by(Column.values, Order.desc),
        limit(5),
      ),
  ],
  [
    'BC19 hasLabel(Q).local(out().values(n).fold()).limit(5)',
    () => t(V(), hasLabel('Q'), local(t(out('E'), values('n'), fold())), limit(5)),
  ],
  [
    'BC20 outE().has(w, 4).inV().values(k).groupCount()',
    () => t(V(), outE('E'), has('w', 4), inV(), values('k'), groupCount()),
  ],
  // Item 3508: census batch AZ (group by count / max, out-in dedups, value filters, degree-gated sums, local max sums,
  // edge filters into values, ordered pages, three-hop dedups, both-both counts, within seeds, repeat-both dedups).
  ['AZ1 out().out().groupCount().by(k)', () => t(V(), out('E'), out('E'), groupCount().by('k'))],
  [
    'AZ2 hasLabel(Q).out().in().dedup().count()',
    () => t(V(), hasLabel('Q'), out('E'), in_('E'), dedupe(), count()),
  ],
  [
    'AZ3 out().values(n).is(gt(100000)).count()',
    () => t(V(), out('E'), values('n'), is(gt(100000)), count()),
  ],
  [
    'AZ4 where(out().count().is(gt(5))).values(n).sum()',
    () => t(V(), where(t(out('E'), count(), is(gt(5)))), values('n'), sum()),
  ],
  [
    'AZ5 hasLabel(Q).out().group().by(k).by(count())',
    () => t(V(), hasLabel('Q'), out('E'), group().by('k').by(t(count()))),
  ],
  ['AZ6 both().has(k, lt(10)).count()', () => t(V(), both('E'), has('k', lt(10)), count())],
  [
    'AZ7 out().has(k, lt(10)).out().values(n).mean()',
    () => t(V(), out('E'), has('k', lt(10)), out('E'), values('n'), mean()),
  ],
  [
    'AZ8 hasLabel(Q).local(out().values(n).max()).sum()',
    () => t(V(), hasLabel('Q'), local(t(out('E'), values('n'), max())), sum()),
  ],
  [
    'AZ9 outE().has(w, gt(2)).inV().values(n).sum()',
    () => t(V(), outE('E'), has('w', gt(2)), inV(), values('n'), sum()),
  ],
  [
    'AZ10 out().order().by(n, desc).limit(10).values(n)',
    () => t(V(), out('E'), order({ desc: true }).by('n'), limit(10), values('n')),
  ],
  [
    'AZ11 out().out().out().dedup().count()',
    () => t(V(), out('E'), out('E'), out('E'), dedupe(), count()),
  ],
  [
    'AZ12 hasLabel(Q).out().values(k).groupCount()',
    () => t(V(), hasLabel('Q'), out('E'), values('k'), groupCount()),
  ],
  ['AZ13 inE().values(w).sum()', () => t(V(), inE('E'), values('w'), sum())],
  [
    'AZ14 hasLabel(Q).both().both().count()',
    () => t(V(), hasLabel('Q'), both('E'), both('E'), count()),
  ],
  [
    'AZ15 out().where(out().has(k, 1)).count()',
    () => t(V(), out('E'), where(t(out('E'), has('k', 1))), count()),
  ],
  [
    'AZ16 hasLabel(Q).out().values(n).min()',
    () => t(V(), hasLabel('Q'), out('E'), values('n'), min()),
  ],
  [
    'AZ17 has(k, within(1,2,3)).out().out().count()',
    () => t(V(), has('k', within(1, 2, 3)), out('E'), out('E'), count()),
  ],
  [
    'AZ18 hasLabel(Q).repeat(both()).times(2).dedup().count()',
    () => t(V(), hasLabel('Q'), repeat(t(both('E'))).times(2), dedupe(), count()),
  ],
  [
    'AZ19 out().not(has(k)).out().count()',
    () => t(V(), out('E'), not(t(has('k'))), out('E'), count()),
  ],
  [
    'AZ20 hasLabel(Q).out().group().by(k).by(values(n).max())',
    () =>
      t(
        V(),
        hasLabel('Q'),
        out('E'),
        group()
          .by('k')
          .by(t(values('n'), max())),
      ),
  ],
  // Batch BB (item 3530).
  [
    'BB1 hasLabel(Q).out().values(n).mean()',
    () => t(V(), hasLabel('Q'), out('E'), values('n'), mean()),
  ],
  ['BB2 out().in().count()', () => t(V(), out('E'), in_('E'), count())],
  [
    'BB3 hasLabel(Q).out().dedup().values(n).sum()',
    () => t(V(), hasLabel('Q'), out('E'), dedupe(), values('n'), sum()),
  ],
  ['BB4 outE().has(w, gt(1)).count()', () => t(V(), outE('E'), has('w', gt(1)), count())],
  ['BB5 out().groupCount().by(label)', () => t(V(), out('E'), groupCount().by(T.label))],
  [
    'BB6 has(n, lt(1000)).out().out().count()',
    () => t(V(), has('n', lt(1000)), out('E'), out('E'), count()),
  ],
  ['BB7 out().values(k).max()', () => t(V(), out('E'), values('k'), max())],
  [
    'BB8 hasLabel(Q).values(n).order().limit(5)',
    () => t(V(), hasLabel('Q'), values('n'), order(), limit(5)),
  ],
  [
    'BB9 out().out().dedup().values(n).max()',
    () => t(V(), out('E'), out('E'), dedupe(), values('n'), max()),
  ],
  ['BB10 where(out().has(k, 2)).count()', () => t(V(), where(t(out('E'), has('k', 2))), count())],
  [
    'BB11 hasLabel(Q).inE().values(w).sum()',
    () => t(V(), hasLabel('Q'), inE('E'), values('w'), sum()),
  ],
  [
    'BB12 out().has(n, gt(100000)).values(k).sum()',
    () => t(V(), out('E'), has('n', gt(100000)), values('k'), sum()),
  ],
  ['BB13 values(k).groupCount()', () => t(V(), values('k'), groupCount())],
  [
    'BB14 hasLabel(Q).out().out().values(k).groupCount()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), values('k'), groupCount()),
  ],
  ['BB15 both().values(n).min()', () => t(V(), both('E'), values('n'), min())],
  [
    'BB16 hasLabel(Q).order().by(n, desc).limit(3).values(n)',
    () => t(V(), hasLabel('Q'), order().by('n', Order.desc), limit(3), values('n')),
  ],
  ['BB17 out().has(k).count()', () => t(V(), out('E'), has('k'), count())],
  [
    'BB18 hasLabel(Q).outE().inV().values(n).max()',
    () => t(V(), hasLabel('Q'), outE('E'), inV(), values('n'), max()),
  ],
  [
    'BB19 out().out().has(k, within(1,2)).count()',
    () => t(V(), out('E'), out('E'), has('k', within(1, 2)), count()),
  ],
  [
    'BB20 hasLabel(Q).group().by(k).by(out().count())',
    () =>
      t(
        V(),
        hasLabel('Q'),
        group()
          .by('k')
          .by(t(out('E'), count())),
      ),
  ],
  // Batch BA (item 3514).
  ['BA1 out().values(k).dedup().count()', () => t(V(), out('E'), values('k'), dedupe(), count())],
  [
    'BA2 hasLabel(Q).out().out().values(n).sum()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), values('n'), sum()),
  ],
  ['BA3 out().label().groupCount()', () => t(V(), out('E'), label(), groupCount())],
  [
    'BA4 has(k, 5).out().out().dedup().values(n).max()',
    () => t(V(), has('k', 5), out('E'), out('E'), dedupe(), values('n'), max()),
  ],
  ['BA5 outE().values(w).groupCount()', () => t(V(), outE('E'), values('w'), groupCount())],
  [
    'BA6 hasLabel(Q).in().values(k).mean()',
    () => t(V(), hasLabel('Q'), in_('E'), values('k'), mean()),
  ],
  [
    'BA7 out().out().has(k, lt(5)).count()',
    () => t(V(), out('E'), out('E'), has('k', lt(5)), count()),
  ],
  [
    'BA8 order().by(k).by(n, desc).limit(5).values(n)',
    () => t(V(), order().by('k').by('n', Order.desc), limit(5), values('n')),
  ],
  ['BA9 both().dedup().count()', () => t(V(), both('E'), dedupe(), count())],
  [
    'BA10 hasLabel(Q).outE().inV().dedup().count()',
    () => t(V(), hasLabel('Q'), outE('E'), inV(), dedupe(), count()),
  ],
  [
    'BA11 out().values(n).math(_ * 2).sum()',
    () => t(V(), out('E'), values('n'), math('_ * 2'), sum()),
  ],
  [
    'BA12 where(in().count().is(0)).count()',
    () => t(V(), where(t(in_('E'), count(), is(eq(0)))), count()),
  ],
  ['BA13 has(k).out().values(k).min()', () => t(V(), has('k'), out('E'), values('k'), min())],
  [
    'BA14 hasLabel(Q).out().out().groupCount().by(k)',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), groupCount().by('k')),
  ],
  [
    'BA15 out().values(k).order(desc).limit(5)',
    () => t(V(), out('E'), values('k'), order().by(Order.desc), limit(5)),
  ],
  ['BA16 inE().has(w, 0).count()', () => t(V(), inE('E'), has('w', eq(0)), count())],
  [
    'BA17 hasLabel(Q).out().fold().unfold().count()',
    () => t(V(), hasLabel('Q'), out('E'), fold(), unfold(), count()),
  ],
  [
    'BA18 hasLabel(Q).both().dedup().values(n).sum()',
    () => t(V(), hasLabel('Q'), both('E'), dedupe(), values('n'), sum()),
  ],
  [
    'BA19 out().has(k, gt(90)).in().count()',
    () => t(V(), out('E'), has('k', gt(90)), in_('E'), count()),
  ],
  [
    'BA20 out().values(n).is(lt(1000)).values-sum',
    () => t(V(), out('E'), values('n'), is(lt(1000)), sum()),
  ],
  // Item 3488: census batch AY (paths and selects, projections, tag compares, coalesce over chains, pages, otherV walks,
  // aggregate / cap, fold / unfold round trips).
  [
    'AY1 hasLabel(Q).out().out().path().by(n).count(local).sum()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), path().by('n'), count(Scope.local), sum()),
  ],
  [
    'AY2 hasLabel(Q).as(a).out().as(b).select(a, b).by(n).count()',
    () => t(V(), hasLabel('Q'), as_('a'), out('E'), as_('b'), select('a', 'b').by('n'), count()),
  ],
  ['AY3 hasLabel(Q).valueMap(n).count()', () => t(V(), hasLabel('Q'), valueMap('n'), count())],
  [
    'AY4 hasLabel(Q).out().elementMap().count()',
    () => t(V(), hasLabel('Q'), out('E'), elementMap(), count()),
  ],
  [
    'AY5 hasLabel(Q).project(a, b).by(n).by(out().count()).count()',
    () =>
      t(
        V(),
        hasLabel('Q'),
        project('a', 'b')
          .by('n')
          .by(t(out('E'), count())),
        count(),
      ),
  ],
  [
    'AY6 hasLabel(Q).as(a).out().out().where(eq(a)).count()',
    () => t(V(), hasLabel('Q'), as_('a'), out('E'), out('E'), where(eq('a')), count()),
  ],
  [
    'AY7 hasLabel(Q).coalesce(out().out(), out()).count()',
    () => t(V(), hasLabel('Q'), coalesce(t(out('E'), out('E')), t(out('E'))), count()),
  ],
  [
    'AY8 hasLabel(Q).out().limit(1000).values(n).sum()',
    () => t(V(), hasLabel('Q'), out('E'), limit(1000), values('n'), sum()),
  ],
  [
    'AY9 hasLabel(Q).out().out().range(100, 200).count()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), range(100, 200), count()),
  ],
  [
    'AY10 hasLabel(Q).out().values(k).dedup().count()',
    () => t(V(), hasLabel('Q'), out('E'), values('k'), dedupe(), count()),
  ],
  [
    'AY11 hasLabel(Q).outE().otherV().values(n).sum()',
    () => t(V(), hasLabel('Q'), outE('E'), otherV(), values('n'), sum()),
  ],
  [
    'AY12 hasLabel(Q).bothE().otherV().dedup().count()',
    () => t(V(), hasLabel('Q'), bothE('E'), otherV(), dedupe(), count()),
  ],
  [
    'AY13 hasLabel(Q).aggregate(x).out().where(without(x))... as within count',
    () => t(V(), hasLabel('Q'), aggregate('x'), out('E'), out('E'), where(within('x')), count()),
  ],
  [
    'AY14 hasLabel(Q).out().fold().unfold().values(n).sum()',
    () => t(V(), hasLabel('Q'), out('E'), fold(), unfold(), values('n'), sum()),
  ],
  [
    'AY15 hasLabel(Q).out().out().values(n).fold().count(local)',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), values('n'), fold(), count(Scope.local)),
  ],
  [
    'AY16 hasLabel(Q).out().order().by(n).range(10, 20).values(n)',
    () => t(V(), hasLabel('Q'), out('E'), order().by('n'), range(10, 20), values('n')),
  ],
  [
    'AY17 hasLabel(Q).out().properties(n).count()',
    () => t(V(), hasLabel('Q'), out('E'), properties('n'), count()),
  ],
  [
    'AY18 hasLabel(Q).out().out().id().dedup().count()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), id(), dedupe(), count()),
  ],
  // Item 3485: census batch AX (repeat sums, unions of chains, paths, dedups, local limits, projections, choose over
  // hops, simple paths, edge-label groups, ordered pages, local sums, side effects).
  [
    'AX1 hasLabel(Q).repeat(out()).times(2).values(n).sum()',
    () => t(V(), hasLabel('Q'), repeat(t(out('E'))).times(2), values('n'), sum()),
  ],
  [
    'AX2 hasLabel(Q).has(k, lt(10)).repeat(out()).times(3).count()',
    () => t(V(), hasLabel('Q'), has('k', lt(10)), repeat(t(out('E'))).times(3), count()),
  ],
  [
    'AX3 hasLabel(Q).union(out(), out().out()).values(n).sum()',
    () => t(V(), hasLabel('Q'), union(t(out('E')), t(out('E'), out('E'))), values('n'), sum()),
  ],
  [
    'AX4 hasLabel(Q).out().out().path().count()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), path(), count()),
  ],
  [
    'AX5 hasLabel(Q).out().out().dedup().values(n).sum()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), dedupe(), values('n'), sum()),
  ],
  [
    'AX6 hasLabel(Q).local(out().limit(2)).count()',
    () => t(V(), hasLabel('Q'), local(t(out('E'), limit(2))), count()),
  ],
  [
    'AX7 hasLabel(Q).project(d).by(out().count()).select(d).sum()',
    () => t(V(), hasLabel('Q'), project('d').by(t(out('E'), count())), select('d'), sum()),
  ],
  [
    'AX8 hasLabel(Q).choose(has(k, lt(50)), out(), in()).values(n).sum()',
    () =>
      t(
        V(),
        hasLabel('Q'),
        choose(t(has('k', lt(50))), t(out('E')), t(in_('E'))),
        values('n'),
        sum(),
      ),
  ],
  [
    'AX9 hasLabel(Q).out().out().simplePath().count()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), simplePath(), count()),
  ],
  [
    'AX10 hasLabel(Q).bothE().groupCount().by(T.label)',
    () => t(V(), hasLabel('Q'), bothE('E'), groupCount().by(T.label)),
  ],
  [
    'AX11 hasLabel(Q).out().out().order().by(n, desc).limit(5).values(n)',
    () =>
      t(V(), hasLabel('Q'), out('E'), out('E'), order().by('n', Order.desc), limit(5), values('n')),
  ],
  [
    'AX12 hasLabel(Q).values(k).dedup().count()',
    () => t(V(), hasLabel('Q'), values('k'), dedupe(), count()),
  ],
  [
    'AX13 hasLabel(Q).out().out().has(k, within(1, 2, 3)).count()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), has('k', within(1, 2, 3)), count()),
  ],
  [
    'AX14 hasLabel(Q).out().both().dedup().count()',
    () => t(V(), hasLabel('Q'), out('E'), both('E'), dedupe(), count()),
  ],
  [
    'AX15 hasLabel(Q).out().local(out().values(n).sum()).sum()',
    () => t(V(), hasLabel('Q'), out('E'), local(t(out('E'), values('n'), sum())), sum()),
  ],
  [
    'AX16 hasLabel(Q).sideEffect(out()).out().count()',
    () => t(V(), hasLabel('Q'), sideEffect(t(out('E'))), out('E'), count()),
  ],
  [
    'AX17 has(k, 3).in().in().values(n).mean()',
    () => t(V(), has('k', 3), in_('E'), in_('E'), values('n'), mean()),
  ],
  [
    'AX18 hasLabel(Q).out().out().values(n).max()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), values('n'), max()),
  ],
  [
    'AX19 hasLabel(Q).out().count(local) sum (degree)',
    () => t(V(), hasLabel('Q'), local(t(out('E'), count())), sum()),
  ],
  [
    'AX20 hasLabel(Q).out().out().groupCount().by(k).select(values).unfold().max()',
    () =>
      t(
        V(),
        hasLabel('Q'),
        out('E'),
        out('E'),
        groupCount().by('k'),
        select(Column.values),
        unfold(),
        max(),
      ),
  ],
  // Item 3476: census batch AW (GQL batches W / X shapes in Gremlin: gated range sums, start- and middle-keyed groups,
  // undirected groups, optional chains, edge-value pairs, arithmetic filters).
  [
    'AW1 hasLabel(Q).has(k, lt(5)).repeat(out()).emit().times(3).values(n).sum()',
    () =>
      t(
        V(),
        hasLabel('Q'),
        has('k', lt(5)),
        repeat(t(out('E')))
          .emit()
          .times(3),
        values('n'),
        sum(),
      ),
  ],
  [
    'AW2 hasLabel(Q).repeat(out()).emit().times(2).values(k).mean()',
    () =>
      t(
        V(),
        hasLabel('Q'),
        repeat(t(out('E')))
          .emit()
          .times(2),
        values('k'),
        mean(),
      ),
  ],
  [
    'AW3 hasLabel(Q).group().by(k).by(out().values(n).sum())',
    () =>
      t(
        V(),
        hasLabel('Q'),
        group()
          .by('k')
          .by(t(out('E'), values('n'), sum())),
      ),
  ],
  [
    'AW4 hasLabel(Q).out().group().by(k).by(out().values(n).mean())',
    () =>
      t(
        V(),
        hasLabel('Q'),
        out('E'),
        group()
          .by('k')
          .by(t(out('E'), values('n'), mean())),
      ),
  ],
  [
    'AW5 hasLabel(Q).has(k, lt(10)).both().groupCount().by(k)',
    () => t(V(), hasLabel('Q'), has('k', lt(10)), both('E'), groupCount().by('k')),
  ],
  [
    'AW6 hasLabel(Q).both().groupCount().by(k)',
    () => t(V(), hasLabel('Q'), both('E'), groupCount().by('k')),
  ],
  [
    'AW7 hasLabel(Q).has(k, lt(20)).optional(out().out()).values(n).sum()',
    () =>
      t(V(), hasLabel('Q'), has('k', lt(20)), optional(t(out('E'), out('E'))), values('n'), sum()),
  ],
  [
    'AW10 hasLabel(Q).out().out().groupCount().by(k).order(local).by(values, desc).limit(local, 10)',
    () =>
      t(
        V(),
        hasLabel('Q'),
        out('E'),
        out('E'),
        groupCount().by('k'),
        order(Scope.local).by(Column.values, Order.desc),
        limit(Scope.local, 10),
      ),
  ],
  [
    'AW11 hasLabel(Q).in().in().dedup().count()',
    () => t(V(), hasLabel('Q'), in_('E'), in_('E'), dedupe(), count()),
  ],
  [
    'AW12 hasLabel(Q).out().out().hasLabel(Q).values(n).sum()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), hasLabel('Q'), values('n'), sum()),
  ],
  [
    'AW13 hasLabel(Q).where(out().has(k, 3)).out().out().count()',
    () => t(V(), hasLabel('Q'), where(t(out('E'), has('k', 3))), out('E'), out('E'), count()),
  ],
  [
    'AW14 hasLabel(Q).out().where(out().count().is(gt(8))).values(n).sum()',
    () =>
      t(V(), hasLabel('Q'), out('E'), where(t(out('E'), count(), is(gt(8)))), values('n'), sum()),
  ],
  [
    'AW15 hasLabel(Q).outE().values(w).sum()',
    () => t(V(), hasLabel('Q'), outE('E'), values('w'), sum()),
  ],
  [
    'AW16 hasLabel(Q).group().by(k).by(outE().values(w).sum())',
    () =>
      t(
        V(),
        hasLabel('Q'),
        group()
          .by('k')
          .by(t(outE('E'), values('w'), sum())),
      ),
  ],
  [
    'AW17 hasLabel(Q).out().out().dedup().values(n).max()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), dedupe(), values('n'), max()),
  ],
  [
    'AW18 hasLabel(Q).has(k, 1).repeat(out()).times(3).values(n).sum()',
    () => t(V(), hasLabel('Q'), has('k', 1), repeat(t(out('E'))).times(3), values('n'), sum()),
  ],
  // Item 3378: census batch AV (ordering, unions, edge filters, projections, paths, side effects).
  [
    'AV1 hasLabel(Q).order().by(n, desc).limit(10).values(n)',
    () => t(V(), hasLabel('Q'), order().by('n', Order.desc), limit(10), values('n')),
  ],
  [
    'AV2 hasLabel(Q).out().order().by(k).limit(5).id()',
    () => t(V(), hasLabel('Q'), out('E'), order().by('k'), limit(5), id()),
  ],
  [
    'AV3 hasLabel(Q).union(out(), in()).dedup().count()',
    () => t(V(), hasLabel('Q'), union(t(out('E')), t(in_('E'))), dedupe(), count()),
  ],
  [
    'AV4 hasLabel(Q).has(k, lt(50)).outE().has(w, 3).inV().count()',
    () => t(V(), hasLabel('Q'), has('k', lt(50)), outE('E'), has('w', 3), inV(), count()),
  ],
  [
    'AV5 E().has(w, lt(2)).outV().dedup().count()',
    () => t(E(), has('w', lt(2)), outV(), dedupe(), count()),
  ],
  [
    'AV6 hasLabel(Q).out().has(k, within(1, 2, 3)).values(n).sum()',
    () => t(V(), hasLabel('Q'), out('E'), has('k', within(1, 2, 3)), values('n'), sum()),
  ],
  [
    'AV7 hasLabel(Q).coalesce(out().has(k, 3), in()).count()',
    () => t(V(), hasLabel('Q'), coalesce(t(out('E'), has('k', 3)), t(in_('E'))), count()),
  ],
  [
    'AV8 hasLabel(Q).project(a, b).by(out().count()).by(in().count()).select(a).sum()',
    () =>
      t(
        V(),
        hasLabel('Q'),
        project('a', 'b')
          .by(t(out('E'), count()))
          .by(t(in_('E'), count())),
        select('a'),
        sum(),
      ),
  ],
  ['AV9 hasLabel(Q).out().path().count()', () => t(V(), hasLabel('Q'), out('E'), path(), count())],
  [
    'AV10 hasLabel(Q).as(a).out().as(b).select(a, b).count()',
    () => t(V(), hasLabel('Q'), as_('a'), out('E'), as_('b'), select('a', 'b'), count()),
  ],
  [
    'AV11 hasLabel(Q).local(out().values(n).sum()).max()',
    () => t(V(), hasLabel('Q'), local(t(out('E'), values('n'), sum())), max()),
  ],
  [
    'AV12 hasLabel(Q).out().values(k).groupCount().unfold().count()',
    () => t(V(), hasLabel('Q'), out('E'), values('k'), groupCount(), unfold(), count()),
  ],
  [
    'AV13 hasLabel(Q).out().tail(10).values(n)',
    () => t(V(), hasLabel('Q'), out('E'), tail(10), values('n')),
  ],
  [
    'AV14 hasLabel(Q).has(k, neq(3)).out().out().dedup().count()',
    () => t(V(), hasLabel('Q'), has('k', neq(3)), out('E'), out('E'), dedupe(), count()),
  ],
  [
    'AV15 V().has(n, lt(1000)).both().both().count()',
    () => t(V(), has('n', lt(1000)), both('E'), both('E'), count()),
  ],
  [
    'AV16 hasLabel(Q).out().valueMap(k, n).count()',
    () => t(V(), hasLabel('Q'), out('E'), valueMap('k', 'n'), count()),
  ],
  // Item 3370: census batch AU (loops and branches).
  [
    'AU1 hasLabel(Q).repeat(out().has(k, lt(50))).times(2).count()',
    () => t(V(), hasLabel('Q'), repeat(t(out('E'), has('k', lt(50)))).times(2), count()),
  ],
  [
    'AU2 hasLabel(Q).repeat(out()).until(has(k, 3)).count() (capped walk)',
    () =>
      t(V(), hasLabel('Q'), has('n', lt(3000)), repeat(t(out('E'))).until(t(has('k', 3))), count()),
  ],
  [
    'AU3 hasLabel(Q).repeat(out()).emit().times(2).values(n).sum()',
    () =>
      t(
        V(),
        hasLabel('Q'),
        repeat(t(out('E')))
          .emit()
          .times(2),
        values('n'),
        sum(),
      ),
  ],
  [
    'AU4 hasLabel(Q).repeat(out()).times(2).dedup().values(n).max()',
    () => t(V(), hasLabel('Q'), repeat(t(out('E'))).times(2), dedupe(), values('n'), max()),
  ],
  [
    'AU5 hasLabel(Q).repeat(both()).times(2).dedup().count()',
    () => t(V(), hasLabel('Q'), repeat(t(both('E'))).times(2), dedupe(), count()),
  ],
  [
    'AU6 hasLabel(Q).repeat(out()).times(3).count()',
    () => t(V(), hasLabel('Q'), repeat(t(out('E'))).times(3), count()),
  ],
  [
    'AU7 hasLabel(Q).choose(has(k), out(), in()).values(n).sum()',
    () => t(V(), hasLabel('Q'), choose(t(has('k')), t(out('E')), t(in_('E'))), values('n'), sum()),
  ],
  [
    'AU8 hasLabel(Q).repeat(out()).times(2).groupCount().by(k).unfold().count()',
    () =>
      t(V(), hasLabel('Q'), repeat(t(out('E'))).times(2), groupCount().by('k'), unfold(), count()),
  ],
  [
    'AU9 hasLabel(Q).repeat(out().simplePath()).times(2).count()',
    () => t(V(), hasLabel('Q'), repeat(t(out('E'), simplePath())).times(2), count()),
  ],
  [
    'AU10 hasLabel(Q).repeat(out()).emit(has(k, 3)).times(2).count()',
    () =>
      t(
        V(),
        hasLabel('Q'),
        repeat(t(out('E')))
          .emit(t(has('k', 3)))
          .times(2),
        count(),
      ),
  ],
  [
    'AU11 hasLabel(Q).repeat(in()).times(2).values(n).mean()',
    () => t(V(), hasLabel('Q'), repeat(t(in_('E'))).times(2), values('n'), mean()),
  ],
  [
    'AU12 hasLabel(Q).repeat(out().hasLabel(Q)).times(2).count()',
    () => t(V(), hasLabel('Q'), repeat(t(out('E'), hasLabel('Q'))).times(2), count()),
  ],
  // Item 3359: census batch AT.
  [
    'AT1 hasLabel(Q).local(out().values(n).sum()).sum()',
    () => t(V(), hasLabel('Q'), local(t(out('E'), values('n'), sum())), sum()),
  ],
  [
    'AT2 hasLabel(Q).flatMap(out().out()).count()',
    () => t(V(), hasLabel('Q'), flatMap(t(out('E'), out('E'))), count()),
  ],
  [
    'AT3 hasLabel(Q).coalesce(out().has(k, 3), constant(0)).count()',
    () => t(V(), hasLabel('Q'), coalesce(t(out('E'), has('k', 3)), t(constant(0))), count()),
  ],
  [
    'AT4 hasLabel(Q).union(out().values(n), in().values(n)).sum()',
    () => t(V(), hasLabel('Q'), union(t(out('E'), values('n')), t(in_('E'), values('n'))), sum()),
  ],
  [
    'AT5 hasLabel(Q).values(n).math(_ * 2).sum()',
    () => t(V(), hasLabel('Q'), values('n'), math('_ * 2'), sum()),
  ],
  [
    'AT6 hasLabel(Q).out().values(n).fold().unfold().count()',
    () => t(V(), hasLabel('Q'), out('E'), values('n'), fold(), unfold(), count()),
  ],
  [
    'AT7 hasLabel(Q).aggregate(x).out().where(within(x)).count()',
    () => t(V(), hasLabel('Q'), aggregate('x'), out('E'), where(within('x')), count()),
  ],
  [
    'AT8 hasLabel(Q).out().values(n).order().tail(5)',
    () => t(V(), hasLabel('Q'), out('E'), values('n'), order(), tail(5)),
  ],
  [
    'AT9 hasLabel(Q).out().skip(1000).limit(10).values(n)',
    () => t(V(), hasLabel('Q'), out('E'), skip(1000), limit(10), values('n')),
  ],
  [
    'AT10 hasLabel(Q).choose(out().count().is(gt(5)), constant(1), constant(0)).sum()',
    () =>
      t(
        V(),
        hasLabel('Q'),
        choose(t(out('E'), count(), is(gt(5))), t(constant(1)), t(constant(0))),
        sum(),
      ),
  ],
  [
    'AT11 hasLabel(Q).project(a, b).by(n).by(out().values(n).sum()).select(b).sum()',
    () =>
      t(
        V(),
        hasLabel('Q'),
        project('a', 'b')
          .by('n')
          .by(t(out('E'), values('n'), sum())),
        select('b'),
        sum(),
      ),
  ],
  [
    'AT12 hasLabel(Q).out().groupCount().by(k).select(values).unfold().max()',
    () =>
      t(V(), hasLabel('Q'), out('E'), groupCount().by('k'), select(Column.values), unfold(), max()),
  ],
  [
    'AT13 hasLabel(Q).local(out().limit(1)).values(n).sum()',
    () => t(V(), hasLabel('Q'), local(t(out('E'), limit(1))), values('n'), sum()),
  ],
  [
    'AT14 hasLabel(Q).out().range(0, 50000).dedup().count()',
    () => t(V(), hasLabel('Q'), out('E'), range(0, 50000), dedupe(), count()),
  ],
  [
    'AT15 hasLabel(Q).where(out().out().has(k, 3)).count()',
    () => t(V(), hasLabel('Q'), where(t(out('E'), out('E'), has('k', 3))), count()),
  ],
  [
    'AT16 hasLabel(Q).out().values(n).mean()',
    () => t(V(), hasLabel('Q'), out('E'), values('n'), mean()),
  ],
  // Item 3344: census batch AQ.
  [
    'AQ1 hasLabel(Q).out().values(n).order().limit(10)',
    () => t(V(), hasLabel('Q'), out('E'), values('n'), order(), limit(10)),
  ],
  [
    'AQ2 hasLabel(Q).local(out().limit(2)).count()',
    () => t(V(), hasLabel('Q'), local(t(out('E'), limit(2))), count()),
  ],
  [
    'AQ3 hasLabel(Q).out().hasLabel(Q).out().values(k).dedup().count()',
    () => t(V(), hasLabel('Q'), out('E'), hasLabel('Q'), out('E'), values('k'), dedupe(), count()),
  ],
  [
    'AQ4 hasLabel(Q).inE().outV().values(n).sum()',
    () => t(V(), hasLabel('Q'), inE('E'), outV(), values('n'), sum()),
  ],
  [
    'AQ5 hasLabel(Q).values(n).is(gt(1000)).count()',
    () => t(V(), hasLabel('Q'), values('n'), is(gt(1000)), count()),
  ],
  [
    'AQ6 hasLabel(Q).where(out().has(k, 3)).count()',
    () => t(V(), hasLabel('Q'), where(t(out('E'), has('k', 3))), count()),
  ],
  [
    'AQ7 hasLabel(Q).not(out().hasLabel(Q)).count()',
    () => t(V(), hasLabel('Q'), not(t(out('E'), hasLabel('Q'))), count()),
  ],
  [
    'AQ8 hasLabel(Q).out().out().values(n).mean()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), values('n'), mean()),
  ],
  [
    'AQ9 hasLabel(Q).out().range(100, 200).values(n).fold()',
    () => t(V(), hasLabel('Q'), out('E'), range(100, 200), values('n'), fold()),
  ],
  [
    'AQ10 hasLabel(Q).coalesce(values(k), constant(-1)).sum()',
    () => t(V(), hasLabel('Q'), coalesce(t(values('k')), t(constant(-1))), sum()),
  ],
  ['AQ11 E().has(w, gt(2)).count()', () => t(E(), has('w', gt(2)), count())],
  [
    'AQ12 hasLabel(Q).outE().order().by(w, desc).limit(5).inV().values(n)',
    () =>
      t(V(), hasLabel('Q'), outE('E'), order().by('w', Order.desc), limit(5), inV(), values('n')),
  ],
  [
    'AQ13 hasLabel(Q).union(out(), in()).dedup().count()',
    () => t(V(), hasLabel('Q'), union(t(out('E')), t(in_('E'))), dedupe(), count()),
  ],
  [
    'AQ14 hasLabel(Q).out().groupCount().by(k).unfold().count()',
    () => t(V(), hasLabel('Q'), out('E'), groupCount().by('k'), unfold(), count()),
  ],
  [
    'AQ15 hasLabel(Q).optional(out().hasLabel(Q)).values(n).sum()',
    () => t(V(), hasLabel('Q'), optional(t(out('E'), hasLabel('Q'))), values('n'), sum()),
  ],
  [
    'AQ16 hasLabel(Q).out().choose(has(k), values(k), constant(0)).sum()',
    () =>
      t(V(), hasLabel('Q'), out('E'), choose(t(has('k')), t(values('k')), t(constant(0))), sum()),
  ],
  [
    'AP1 hasLabel(Q).out().out().where(neq(a))-style: as(a).out().out().where(P.neq(a)).count()',
    () => t(V(), hasLabel('Q'), as_('a'), out('E'), out('E'), where(neq('a')), count()),
  ],
  [
    'AP2 hasLabel(Q).project(d,m).by(out().count()).by(out().values(n).max()).count()',
    () =>
      t(
        V(),
        hasLabel('Q'),
        project('d', 'm')
          .by(t(out('E'), count()))
          .by(t(out('E'), values('n'), max())),
        count(),
      ),
  ],
  [
    'AP3 hasLabel(Q).out().order().by(n, desc).limit(5).values(n)',
    () => t(V(), hasLabel('Q'), out('E'), order().by('n', Order.desc), limit(5), values('n')),
  ],
  [
    'AP4 hasLabel(Q).out().groupCount().by(label)',
    () => t(V(), hasLabel('Q'), out('E'), groupCount().by(T.label)),
  ],
  [
    'AP5 hasLabel(Q).out().values(n).is(gt(100000)).count()',
    () => t(V(), hasLabel('Q'), out('E'), values('n'), is(gt(100000)), count()),
  ],
  [
    'AP6 hasLabel(Q).both().dedup().count()',
    () => t(V(), hasLabel('Q'), both('E'), dedupe(), count()),
  ],
  [
    'AP7 hasLabel(Q).out().out().simplePath().count()',
    () => t(V(), hasLabel('Q'), out('E'), out('E'), simplePath(), count()),
  ],
  [
    'AP8 hasLabel(Q).out().values(n).fold().count(local)',
    () => t(V(), hasLabel('Q'), out('E'), values('n'), fold(), count(Scope.local)),
  ],
  [
    'AP9 hasLabel(Q).out().has(n, lt(1000)).in().dedup().count()',
    () => t(V(), hasLabel('Q'), out('E'), has('n', lt(1000)), in_('E'), dedupe(), count()),
  ],
  [
    'AP10 hasLabel(Q).outE().values(w).sum()',
    () => t(V(), hasLabel('Q'), outE('E'), values('w'), sum()),
  ],
  [
    'AP11 hasLabel(Q).out().values(n).min()',
    () => t(V(), hasLabel('Q'), out('E'), values('n'), min()),
  ],
  [
    'AP12 hasLabel(Q).out().where(out().count().is(gt(8))).count()',
    () => t(V(), hasLabel('Q'), out('E'), where(t(out('E'), count(), is(gt(8)))), count()),
  ],
  [
    'AO17 hasLabel(Q).where(out().has(n, gt(100000))).count() (ctl)',
    () => t(V(), hasLabel('Q'), where(t(out('E'), has('n', gt(100000)))), count()),
  ],
  [
    'AO15 hasLabel(Q).outE().has(w, gt(2)).inV().count()',
    () => t(V(), hasLabel('Q'), outE('E'), has('w', gt(2)), inV(), count()),
  ],
  [
    'AO16 outE().has(w, gt(2)).inV().count() (ctl)',
    () => t(V(), outE('E'), has('w', gt(2)), inV(), count()),
  ],
  [
    'AO1 hasLabel(Q).group().by(k).by(out().count())',
    () =>
      t(
        V(),
        hasLabel('Q'),
        group()
          .by('k')
          .by(t(out('E'), count())),
      ),
  ],
  [
    'AO2 hasLabel(Q).where(out().hasLabel(Q)).count()',
    () => t(V(), hasLabel('Q'), where(t(out('E'), hasLabel('Q'))), count()),
  ],
  ['AO3 hasLabel(Q).not(out()).count()', () => t(V(), hasLabel('Q'), not(t(out('E'))), count())],
  [
    'AO4 hasLabel(Q).out().dedup().values(n).sum()',
    () => t(V(), hasLabel('Q'), out('E'), dedupe(), values('n'), sum()),
  ],
  [
    'AO5 hasLabel(Q).union(out(), in()).count()',
    () => t(V(), hasLabel('Q'), union(t(out('E')), t(in_('E'))), count()),
  ],
  [
    'AO6 hasLabel(Q).local(out().values(n).max()).sum()',
    () => t(V(), hasLabel('Q'), local(t(out('E'), values('n'), max())), sum()),
  ],
  [
    'AO7 hasLabel(Q).out().groupCount().by(k)',
    () => t(V(), hasLabel('Q'), out('E'), groupCount().by('k')),
  ],
  [
    'AO8 hasLabel(Q).order().by(k).by(n, desc).limit(5).values(n)',
    () => t(V(), hasLabel('Q'), order().by('k').by('n', Order.desc), limit(5), values('n')),
  ],
  [
    'AO9 hasLabel(Q).repeat(out()).times(2).dedup().count()',
    () => t(V(), hasLabel('Q'), repeat(t(out('E'))).times(2), dedupe(), count()),
  ],
  [
    'AO10 hasLabel(Q).out().has(k, within(1,2,3)).count()',
    () => t(V(), hasLabel('Q'), out('E'), has('k', within(1, 2, 3)), count()),
  ],
  [
    'AO11 hasLabel(Q).outE().has(w, gt(2)).inV().dedup().count()',
    () => t(V(), hasLabel('Q'), outE('E'), has('w', gt(2)), inV(), dedupe(), count()),
  ],
  [
    'AO12 hasLabel(Q).filter(out().count().is(gt(8))).count()',
    () => t(V(), hasLabel('Q'), filter(t(out('E'), count(), is(gt(8)))), count()),
  ],
  [
    'AO13 hasLabel(Q).out().in().dedup().count()',
    () => t(V(), hasLabel('Q'), out('E'), in_('E'), dedupe(), count()),
  ],
  ['AO14 hasLabel(Q).values(n).mean()', () => t(V(), hasLabel('Q'), values('n'), mean())],
  [
    'AN17 hasLabel(Q).as(a).out().select(a).by(n).order().by(desc).limit(5)',
    () =>
      t(
        V(),
        hasLabel('Q'),
        as_('a'),
        out('E'),
        select('a').by('n'),
        order().by(Order.desc),
        limit(5),
      ),
  ],
  [
    'AN18 out().hasLabel(Q).values(n).order().by(desc).limit(5)',
    () => t(V(), out('E'), hasLabel('Q'), values('n'), order().by(Order.desc), limit(5)),
  ],
  [
    'AN13 hasLabel(Q).order().by(n, desc).limit(5).out().values(n)',
    () => t(V(), hasLabel('Q'), order().by('n', Order.desc), limit(5), out('E'), values('n')),
  ],
  [
    'AN14 as(a).out().select(a).by(n).order().by(desc).limit(5)',
    () => t(V(), as_('a'), out('E'), select('a').by('n'), order().by(Order.desc), limit(5)),
  ],
  [
    'AN15 out().order().by(n, desc).limit(5).values(n)',
    () => t(V(), out('E'), order().by('n', Order.desc), limit(5), values('n')),
  ],
  [
    'AN16 group().by(n).by(out().count()).order(local) page',
    () => t(V(), hasLabel('Q'), values('n'), order().by(Order.desc), limit(5)),
  ],
  [
    'AN1 out().math(_ * 2).sum() over values',
    () => t(V(), out('E'), values('n'), math('_ * 2'), sum()),
  ],
  [
    'AN2 repeat(out()).times(2).values(n).sum()',
    () => t(V(), repeat(t(out('E'))).times(2), values('n'), sum()),
  ],
  [
    'AN3 repeat(out()).emit().times(2).count()',
    () =>
      t(
        V(),
        repeat(t(out('E')))
          .emit()
          .times(2),
        count(),
      ),
  ],
  [
    'AN4 out().coalesce(values(k), constant(0)).sum()',
    () => t(V(), out('E'), coalesce(t(values('k')), t(constant(0))), sum()),
  ],
  ['AN5 out().optional(out()).count()', () => t(V(), out('E'), optional(t(out('E'))), count())],
  ['AN6 out().sideEffect(out()).count()', () => t(V(), out('E'), sideEffect(t(out('E'))), count())],
  ['AN7 out().aggregate(x).count()', () => t(V(), out('E'), aggregate('x'), count())],
  [
    'AN8 out().store(x).cap(x).count(local)',
    () => t(V(), out('E'), store('x'), cap('x'), count(Scope.local)),
  ],
  [
    'AN9 out().where(out().count().is(0)).count()',
    () => t(V(), out('E'), where(t(out('E'), count(), is(eq(0)))), count()),
  ],
  [
    'AN10 out().values(n).is(gt(100000)).count()',
    () => t(V(), out('E'), values('n'), is(gt(100000)), count()),
  ],
  [
    'AN11 out().out().math(_ + 1).max() over n',
    () => t(V(), out('E'), out('E'), values('n'), math('_ + 1'), max()),
  ],
  [
    'AN12 out().choose(values(k).is(lt(50)), values(n), constant(0)).sum()',
    () =>
      t(V(), out('E'), choose(t(values('k'), is(lt(50))), t(values('n')), t(constant(0))), sum()),
  ],
  ['AM1 out().path().count()', () => t(V(), out('E'), path(), count())],
  ['AM2 out().out().path().limit(5)', () => t(V(), out('E'), out('E'), path(), limit(5))],
  ['AM3 out().valueMap().count()', () => t(V(), out('E'), valueMap(), count())],
  ['AM4 out().elementMap().limit(5)', () => t(V(), out('E'), elementMap(), limit(5))],
  [
    'AM5 out().project(a, b).by(n).by(k).count()',
    () => t(V(), out('E'), project('a', 'b').by('n').by('k'), count()),
  ],
  [
    'AM6 out().values(n).fold().unfold().count()',
    () => t(V(), out('E'), values('n'), fold(), unfold(), count()),
  ],
  [
    'AM7 out().local(out().values(n).fold()).count()',
    () => t(V(), out('E'), local(t(out('E'), values('n'), fold())), count()),
  ],
  [
    'AM8 out().out().path().by(n).limit(3)',
    () => t(V(), out('E'), out('E'), path().by('n'), limit(3)),
  ],
  [
    'AM9 out().as(a).out().select(a).count()',
    () => t(V(), out('E'), as_('a'), out('E'), select('a'), count()),
  ],
  [
    'AM10 out().valueMap(n).dedup().count()',
    () => t(V(), out('E'), valueMap('n'), dedupe(), count()),
  ],
  ['AM11 out().elementMap().count()', () => t(V(), out('E'), elementMap(), count())],
  ['AM12 out().path().by(n).count()', () => t(V(), out('E'), path().by('n'), count())],
  [
    'Z15 out().groupCount().by(label).select(values)',
    () => t(V(), out('E'), groupCount().by(T.label)),
  ],
  [
    'Z16 out().values(n).fold().count(local)',
    () => t(V(), out('E'), values('n'), fold(), count(Scope.local)),
  ],
  [
    'Z17 out().out().has(n, gt(100000)).values(n).max()',
    () => t(V(), out('E'), out('E'), has('n', gt(100000)), values('n'), max()),
  ],
  [
    'Z18 out().order().by(n, desc).limit(3).values(n)',
    () => t(V(), out('E'), order().by('n', Order.desc), limit(3), values('n')),
  ],
  ['Z19 out().both().dedup().count()', () => t(V(), out('E'), both('E'), dedupe(), count())],
  ['Z20 out().outE().values(w).mean()', () => t(V(), out('E'), outE('E'), values('w'), mean())],
  [
    'Z21 out().where(in().count().is(gt(8))).count()',
    () => t(V(), out('E'), where(t(in_('E'), count(), is(gt(8)))), count()),
  ],
  [
    'Z22 out().project(a, b).by(n).by(out().count()).count()',
    () =>
      t(
        V(),
        out('E'),
        project('a', 'b')
          .by('n')
          .by(t(out('E'), count())),
        count(),
      ),
  ],
  [
    'Z23 out().group().by(k).by(count()).unfold().count()',
    () => t(V(), out('E'), group().by('k').by(t(count())), unfold(), count()),
  ],
  [
    'Z24 out().out().values(k).dedup().count()',
    () => t(V(), out('E'), out('E'), values('k'), dedupe(), count()),
  ],
  ['Z25 out().inE().values(w).sum()', () => t(V(), out('E'), inE('E'), values('w'), sum())],
  [
    'Z26 out().not(out().has(n, gt(100000))).count()',
    () => t(V(), out('E'), not(t(out('E'), has('n', gt(100000)))), count()),
  ],
  ['Z1 out().skip(5).count()', () => t(V(), out('E'), skip(5), count())],
  ['Z2 out().out().cyclicPath().count()', () => t(V(), out('E'), out('E'), cyclicPath(), count())],
  [
    'Z3 out().as(a).out().as(b).select(a,b).by(n).count()',
    () => t(V(), out('E'), as_('a'), out('E'), as_('b'), select('a', 'b').by('n'), count()),
  ],
  [
    'Z4 out().choose(values(n).is(gt(100000)), out(), in()).count()',
    () =>
      t(V(), out('E'), choose(t(values('n'), is(gt(100000))), t(out('E')), t(in_('E'))), count()),
  ],
  [
    'Z5 out().out().dedup().by(k).count()',
    () => t(V(), out('E'), out('E'), dedupe().by('k'), count()),
  ],
  ['Z6 out().values(n).mean()', () => t(V(), out('E'), values('n'), mean())],
  ['Z7 out().out().values(n).max()', () => t(V(), out('E'), out('E'), values('n'), max())],
  [
    'Z8 out().local(out().limit(2)).count()',
    () => t(V(), out('E'), local(t(out('E'), limit(2))), count()),
  ],
  ['Z9 out().out().tail(5).values(n)', () => t(V(), out('E'), out('E'), tail(5), values('n'))],
  [
    'Z10 out().where(out().count().is(gt(8))).count()',
    () => t(V(), out('E'), where(t(out('E'), count(), is(gt(8)))), count()),
  ],
  [
    'Z11 out().group().by(k).by(values(n).sum())',
    () =>
      t(
        V(),
        out('E'),
        group()
          .by('k')
          .by(t(values('n'), sum())),
      ),
  ],
  ['Z12 out().inE().outV().count()', () => t(V(), out('E'), inE('E'), outV(), count())],
  [
    'Z13 out().out().dedup().values(n).sum()',
    () => t(V(), out('E'), out('E'), dedupe(), values('n'), sum()),
  ],
  [
    'Z14 out().has(n, gt(100000)).in().count()',
    () => t(V(), out('E'), has('n', gt(100000)), in_('E'), count()),
  ],
  ['Y1 out().flatMap(out()).count()', () => t(V(), out('E'), flatMap(t(out('E'))), count())],
  ['Y2 out().map(out().count()).sum()', () => t(V(), out('E'), map(t(out('E'), count())), sum())],
  [
    'Y3 out().flatMap(out().values(n)).sum()',
    () => t(V(), out('E'), flatMap(t(out('E'), values('n'))), sum()),
  ],
  [
    'Y4 match(as(a).out().as(b)).count()',
    () => t(V(), match(t(as_('a'), out('E'), as_('b'))), count()),
  ],
  [
    'Y5 out().where(values(n).is(gt(100000))).count()',
    () => t(V(), out('E'), where(t(values('n'), is(gt(100000)))), count()),
  ],
  [
    'Y6 out().union(out(), out()).count()',
    () => t(V(), out('E'), union(t(out('E')), t(out('E'))), count()),
  ],
  ['Y7 out().properties().count()', () => t(V(), out('E'), properties(), count())],
  ['Y8 out().properties(n).value().sum()', () => t(V(), out('E'), properties('n'), value(), sum())],
  [
    'Y9 out().out().order().by(n, desc).values(n).limit(3)',
    () => t(V(), out('E'), out('E'), order().by('n', Order.desc), values('n'), limit(3)),
  ],
  [
    'Y10 out().flatMap(out().out()).count()',
    () => t(V(), out('E'), flatMap(t(out('E'), out('E'))), count()),
  ],
  [
    'Y11 out().map(values(n)).fold().count(local)',
    () => t(V(), out('E'), map(t(values('n'))), fold(), count(Scope.local)),
  ],
  [
    'Y12 out().filter(values(n).is(gt(100000))).values(n).sum()',
    () => t(V(), out('E'), filter(t(values('n'), is(gt(100000)))), values('n'), sum()),
  ],
  [
    'X17 union(where(outE()), out()).dedup().count()',
    () => t(V(), union(t(where(t(outE('E')))), t(out('E'))), dedupe(), count()),
  ],
  ['X18 out().dedup().count()', () => t(V(), out('E'), dedupe(), count())],
  ['X16 outE().count() (ctl)', () => t(V(), outE('E'), count())],
  ['X15 out().out().values(n).sum() (ctl)', () => t(V(), out('E'), out('E'), values('n'), sum())],
  [
    'X1 repeat(out()).times(3).values(n).sum()',
    () => t(V(), repeat(t(out('E'))).times(3), values('n'), sum()),
  ],
  [
    'X2 repeat(out()).emit().times(3).count()',
    () =>
      t(
        V(),
        repeat(t(out('E')))
          .emit()
          .times(3),
        count(),
      ),
  ],
  ['X3 out().skip(5).count()', () => t(V(), out('E'), skip(5), count())],
  ['X4 outE().bothV().count()', () => t(V(), outE('E'), bothV(), count())],
  ['X5 outE().bothV().dedup().count()', () => t(V(), outE('E'), bothV(), dedupe(), count())],
  [
    'X6 out().order().by(n).range(10, 20).values(n)',
    () => t(V(), out('E'), order().by('n'), range(10, 20), values('n')),
  ],
  [
    'X7 out().group().by(label).by(values(n).sum())',
    () =>
      t(
        V(),
        out('E'),
        group()
          .by(t(label()))
          .by(t(values('n'), sum())),
      ),
  ],
  [
    'X8 out().values(k).dedup().fold().count(local)',
    () => t(V(), out('E'), values('k'), dedupe(), fold(), count(Scope.local)),
  ],
  [
    'X9 out().local(out().values(n).sum()).sum()',
    () => t(V(), out('E'), local(t(out('E'), values('n'), sum())), sum()),
  ],
  [
    'X10 out().coalesce(out().values(n), constant(0)).sum()',
    () => t(V(), out('E'), coalesce(t(out('E'), values('n')), t(constant(0))), sum()),
  ],
  [
    'X11 out().optional(out()).values(n).sum()',
    () => t(V(), out('E'), optional(t(out('E'))), values('n'), sum()),
  ],
  [
    'X12 out().union(values(n), out().values(n)).sum()',
    () => t(V(), out('E'), union(t(values('n')), t(out('E'), values('n'))), sum()),
  ],
  [
    'X13 out().as(a).out().select(a).values(n).sum()',
    () => t(V(), out('E'), as_('a'), out('E'), select('a'), values('n'), sum()),
  ],
  ['X14 out().out().count().is(gt(5))', () => t(V(), out('E'), out('E'), count(), is(gt(5)))],
  ['W1 E().has(w, gt(3)).count()', () => t(E(), has('w', gt(3)), count())],
  ['W2 E().values(w).sum()', () => t(E(), values('w'), sum())],
  ['W3 bothE().otherV().values(n).sum()', () => t(V(), bothE('E'), otherV(), values('n'), sum())],
  [
    'W4 out().inV()-free outE().has(w, gt(3)).inV().count()',
    () => t(V(), outE('E'), has('w', gt(3)), inV(), count()),
  ],
  ['W5 out().inE().count()', () => t(V(), out('E'), inE('E'), count())],
  [
    'W6 out().has(k, within(1, 2)).count()',
    () => t(V(), out('E'), has('k', within(1, 2)), count()),
  ],
  ['W7 out().hasLabel(P, Q).count()', () => t(V(), out('E'), hasLabel('P', 'Q'), count())],
  [
    'W8 out().coalesce(values(k), values(n)).sum()',
    () => t(V(), out('E'), coalesce(t(values('k')), t(values('n'))), sum()),
  ],
  [
    'W9 out().optional(values(k)).count()',
    () => t(V(), out('E'), optional(t(values('k'))), count()),
  ],
  [
    'W10 out().local(out().count()).sum()',
    () => t(V(), out('E'), local(t(out('E'), count())), sum()),
  ],
  [
    'W11 out().union(out(), in()).count()',
    () => t(V(), out('E'), union(t(out('E')), t(in_('E'))), count()),
  ],
  [
    'W12 out().inV-free out().out().has(k, lt(2)).values(n).mean()',
    () => t(V(), out('E'), out('E'), has('k', lt(2)), values('n'), mean()),
  ],
  ['W13 out().dedup().values(n).sum()', () => t(V(), out('E'), dedupe(), values('n'), sum())],
  [
    'W14 out().out().dedup().values(n).max()',
    () => t(V(), out('E'), out('E'), dedupe(), values('n'), max()),
  ],
  ['W15 outE().values(w).max()', () => t(V(), outE('E'), values('w'), max())],
  [
    'W16 out().outE().has(w, gt(3)).count()',
    () => t(V(), out('E'), outE('E'), has('w', gt(3)), count()),
  ],
  [
    'W17 out().where(out().count().is(gt(3))).values(n).sum()',
    () => t(V(), out('E'), where(t(out('E'), count(), is(gt(3)))), values('n'), sum()),
  ],
  ['W18 out().both().dedup().count()', () => t(V(), out('E'), both('E'), dedupe(), count())],
  [
    'V1 out().group().by(k).by(values(n).fold())',
    () =>
      t(
        V(),
        out('E'),
        group()
          .by('k')
          .by(t(values('n'), fold())),
      ),
  ],
  [
    'V2 out().group().by(k).by(values(n).max())',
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
    'V3 out().group().by(label).by(count())',
    () => t(V(), out('E'), group().by(t(label())).by(t(count()))),
  ],
  ['V4 out().out().path().count()', () => t(V(), out('E'), out('E'), path(), count())],
  ['V5 out().out().simplePath().count()', () => t(V(), out('E'), out('E'), simplePath(), count())],
  [
    'V6 out().project(a).by(n).select(a).sum()',
    () => t(V(), out('E'), project('a').by('n'), select('a'), sum()),
  ],
  [
    'V7 out().order().by(n, desc).limit(5).values(n)',
    () => t(V(), out('E'), order().by('n', Order.desc), limit(5), values('n')),
  ],
  ['V8 both().both().dedup().count()', () => t(V(), both('E'), both('E'), dedupe(), count())],
  ['V9 outE().values(w).mean()', () => t(V(), outE('E'), values('w'), mean())],
  ['V10 outE().has(w, gt(3)).count()', () => t(V(), outE('E'), has('w', gt(3)), count())],
  ['V11 outE().inV().values(n).sum()', () => t(V(), outE('E'), inV(), values('n'), sum())],
  ['V12 out().values(n).dedup().count()', () => t(V(), out('E'), values('n'), dedupe(), count())],
  ['V13 out().out().values(n).max()', () => t(V(), out('E'), out('E'), values('n'), max())],
  ['V14 out().id().dedup().count()', () => t(V(), out('E'), id(), dedupe(), count())],
  ['V15 out().label().groupCount()', () => t(V(), out('E'), label(), groupCount())],
  ['V16 out().values(n).order().tail(3)', () => t(V(), out('E'), values('n'), order(), tail(3))],
  ['V17 out().out().groupCount().by(k)', () => t(V(), out('E'), out('E'), groupCount().by('k'))],
  [
    'V18 out().as(a).in().where(neq(a)).count()',
    () => t(V(), out('E'), as_('a'), in_('E'), where(neq('a')), count()),
  ],
  ['U19 V().not(out()).count()', () => t(V(), not(t(out('E'))), count())],
  ['U20 out().where(out()).count()', () => t(V(), out('E'), where(t(out('E'))), count())],
  ['U21 out().filter(has(k)).count()', () => t(V(), out('E'), filter(t(has('k'))), count())],
  [
    'U22 out().not(out()).values(n).sum()',
    () => t(V(), out('E'), not(t(out('E'))), values('n'), sum()),
  ],
  ['U1 repeat(out()).times(2).count()', () => t(V(), repeat(t(out('E'))).times(2), count())],
  [
    'U2 repeat(out()).times(2).dedup().count()',
    () => t(V(), repeat(t(out('E'))).times(2), dedupe(), count()),
  ],
  [
    'U3 repeat(out()).times(2).values(n).sum()',
    () => t(V(), repeat(t(out('E'))).times(2), values('n'), sum()),
  ],
  [
    'U4 repeat(out()).emit().times(2).count()',
    () =>
      t(
        V(),
        repeat(t(out('E')))
          .emit()
          .times(2),
        count(),
      ),
  ],
  ['U5 as(a).out().select(a).count()', () => t(V(), as_('a'), out('E'), select('a'), count())],
  [
    'U6 as(a).out().as(b).select(a, b).count()',
    () => t(V(), as_('a'), out('E'), as_('b'), select('a', 'b'), count()),
  ],
  [
    'U7 out().store(x).cap(x).unfold().count()',
    () => t(V(), out('E'), store('x'), cap('x'), unfold(), count()),
  ],
  ['U8 out().fold().unfold().count()', () => t(V(), out('E'), fold(), unfold(), count())],
  ['U9 out().tail(5).count()', () => t(V(), out('E'), tail(5), count())],
  [
    'U10 out().range(10, 20).values(n).sum()',
    () => t(V(), out('E'), range(10, 20), values('n'), sum()),
  ],
  [
    'U11 out().union(values(n), values(k)).count()',
    () => t(V(), out('E'), union(t(values('n')), t(values('k'))), count()),
  ],
  ['U12 out().not(out()).count()', () => t(V(), out('E'), not(t(out('E'))), count())],
  [
    'U13 out().and(out(), has(k)).count()',
    () => t(V(), out('E'), and(t(out('E')), t(has('k'))), count()),
  ],
  [
    'U14 out().local(out().limit(1)).count()',
    () => t(V(), out('E'), local(t(out('E'), limit(1))), count()),
  ],
  [
    'U15 out().choose(has(k), out(), constant(0)).count()',
    () => t(V(), out('E'), choose(t(has('k')), t(out('E')), t(constant(0))), count()),
  ],
  [
    'U16 out().coalesce(out(), constant(0)).count()',
    () => t(V(), out('E'), coalesce(t(out('E')), t(constant(0))), count()),
  ],
  [
    'U17 out().values(n).fold().unfold().sum()',
    () => t(V(), out('E'), values('n'), fold(), unfold(), sum()),
  ],
  [
    'U18 out().as(a).out().select(a).dedup().count()',
    () => t(V(), out('E'), as_('a'), out('E'), select('a'), dedupe(), count()),
  ],
  [
    'T1 out().group().by(k).by(values(n).sum())',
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
    'T2 out().groupCount().by(k).select(values).unfold().sum()',
    () => t(V(), out('E'), groupCount().by('k'), select(Column.values), unfold(), sum()),
  ],
  [
    'T3 out().groupCount().by(k).unfold().count()',
    () => t(V(), out('E'), groupCount().by('k'), unfold(), count()),
  ],
  [
    'T4 out().order().by(n).limit(5).values(n)',
    () => t(V(), out('E'), order().by('n'), limit(5), values('n')),
  ],
  ['T5 out().values(n).order().limit(5)', () => t(V(), out('E'), values('n'), order(), limit(5))],
  [
    'T6 out().project(a, b).by(n).by(k).count()',
    () => t(V(), out('E'), project('a', 'b').by('n').by('k'), count()),
  ],
  [
    'T7 out().project(d).by(out().count()).count()',
    () => t(V(), out('E'), project('d').by(t(out('E'), count())), count()),
  ],
  ['T8 out().sideEffect(out()).count()', () => t(V(), out('E'), sideEffect(t(out('E'))), count())],
  [
    'T9 out().aggregate(x).cap(x).unfold().count()',
    () => t(V(), out('E'), aggregate('x'), cap('x'), unfold(), count()),
  ],
  [
    'T10 out().values(n).math(_ * 2).max()',
    () => t(V(), out('E'), values('n'), math('_ * 2'), max()),
  ],
  ['T11 out().group().by(k).by(count())', () => t(V(), out('E'), group().by('k').by(t(count())))],
  ['T12 out().out().dedup().count()', () => t(V(), out('E'), out('E'), dedupe(), count())],
  [
    'T13 out().out().values(k).dedup().count()',
    () => t(V(), out('E'), out('E'), values('k'), dedupe(), count()),
  ],
  [
    'T14 out().values(n).is(gt(100)).sum()',
    () => t(V(), out('E'), values('n'), is(gt(100)), sum()),
  ],
  [
    'T15 out().groupCount().by(k).select(keys).unfold().count()',
    () => t(V(), out('E'), groupCount().by('k'), select(Column.keys), unfold(), count()),
  ],
  [
    'T16 out().values(k).groupCount().unfold().count()',
    () => t(V(), out('E'), values('k'), groupCount(), unfold(), count()),
  ],
  [
    'B1 hasLabel(Q).bothE().otherV().dedup().count() (item 3153)',
    () => t(V(), hasLabel('Q'), bothE('E'), otherV(), dedupe(), count()),
  ],
  ['Q1 out().order().by(n).count()', () => t(V(), out('E'), order().by('n'), count())],
  ['Q2 out().values(n).order().count()', () => t(V(), out('E'), values('n'), order(), count())],
  ['Q3 out().values(n).order().max()', () => t(V(), out('E'), values('n'), order(), max())],
  ['Q4 out().barrier().count()', () => t(V(), out('E'), barrier(), count())],
  ['Q5 out().tail(5).count()', () => t(V(), out('E'), tail(5), count())],
  ['Q6 out().range(10, 20).count()', () => t(V(), out('E'), range(10, 20), count())],
  ['Q7 out().limit(10).values(n).sum()', () => t(V(), out('E'), limit(10), values('n'), sum())],
  [
    'Q8 out().values(n).fold().count(local)',
    () => t(V(), out('E'), values('n'), fold(), count(Scope.local)),
  ],
  [
    'Q9 out().values(n).fold().sum(local)',
    () => t(V(), out('E'), values('n'), fold(), sum(Scope.local)),
  ],
  ['Q10 out().label().dedup().count()', () => t(V(), out('E'), label(), dedupe(), count())],
  ['Q11 out().values(n).max().is(gt(0))', () => t(V(), out('E'), values('n'), max(), is(gt(0)))],
  ['Q12 out().values(n).mean()', () => t(V(), out('E'), values('n'), mean())],
  ['Q13 out().values(n).min()', () => t(V(), out('E'), values('n'), min())],
  ['Q14 out().both().count()', () => t(V(), out('E'), both('E'), count())],
  ['Q15 out().inE().count()', () => t(V(), out('E'), inE('E'), count())],
  ['Q16 out().outE().inV().count()', () => t(V(), out('E'), outE('E'), inV(), count())],
  ['Q17 out().count().is(gt(0))', () => t(V(), out('E'), count(), is(gt(0)))],
  ['Q18 out().values(n).dedup().count()', () => t(V(), out('E'), values('n'), dedupe(), count())],
  [
    'Q19 out().values(n).fold().unfold().count()',
    () => t(V(), out('E'), values('n'), fold(), unfold(), count()),
  ],
  [
    'Q20 out().order().by(n).values(n).sum()',
    () => t(V(), out('E'), order().by('n'), values('n'), sum()),
  ],
  ['R1 E().elementMap().count()', () => t(E(), elementMap(), count())],
  ['R2 E().project(a).by(w).count()', () => t(E(), project('a').by('w'), count())],
  ['R3 E().properties(w).count()', () => t(E(), properties('w'), count())],
  ['R4 outE().map(values(w)).sum()', () => t(V(), outE('E'), map(t(values('w'))), sum())],
  [
    'R5 out().out().map(values(n)).sum()',
    () => t(V(), out('E'), out('E'), map(t(values('n'))), sum()),
  ],
  [
    'R6 outE().properties(w).value().sum()',
    () => t(V(), outE('E'), properties('w'), value(), sum()),
  ],
  [
    'R7 out().coalesce(values(n), constant(0)).sum()',
    () => t(V(), out('E'), coalesce(t(values('n')), t(constant(0))), sum()),
  ],
  [
    'R8 out().choose(has(k), values(n), constant(0)).sum()',
    () => t(V(), out('E'), choose(t(has('k')), t(values('n')), t(constant(0))), sum()),
  ],
  [
    'R9 out().values(n).fold().unfold().sum()',
    () => t(V(), out('E'), values('n'), fold(), unfold(), sum()),
  ],
  ['R10 out().values(n).order().sum()', () => t(V(), out('E'), values('n'), order(), sum())],
  ['R11 out().where(has(k, 1)).count()', () => t(V(), out('E'), where(t(has('k', 1))), count())],
  ['R12 out().filter(has(k, 1)).count()', () => t(V(), out('E'), filter(t(has('k', 1))), count())],
  ['R13 out().not(hasNot(k)).count()', () => t(V(), out('E'), not(t(hasNot('k'))), count())],
  [
    'R14 out().and(has(k, 1), has(n)).count()',
    () => t(V(), out('E'), and(t(has('k', 1)), t(has('n'))), count()),
  ],
  ['R15 out().optional(out()).count()', () => t(V(), out('E'), optional(t(out('E'))), count())],
  ['R16 out().simplePath().count()', () => t(V(), out('E'), simplePath(), count())],
  ['R17 out().flatMap(values(n)).sum()', () => t(V(), out('E'), flatMap(t(values('n'))), sum())],
  ['R18 out().union(values(n)).sum()', () => t(V(), out('E'), union(t(values('n'))), sum())],
  ['S1 out().valueMap(n).count()', () => t(V(), out('E'), valueMap('n'), count())],
  ['S2 out().elementMap().count()', () => t(V(), out('E'), elementMap(), count())],
  ['S3 out().id().count()', () => t(V(), out('E'), id(), count())],
  ['S4 out().label().count()', () => t(V(), out('E'), label(), count())],
  [
    'S5 out().properties(k).hasValue(1).count()',
    () => t(V(), out('E'), properties('k'), hasValue(1), count()),
  ],
  ['S6 out().map(values(n)).sum()', () => t(V(), out('E'), map(t(values('n'))), sum())],
  [
    'S7 out().values(n).math(_ + 1).sum()',
    () => t(V(), out('E'), values('n'), math('_ + 1'), sum()),
  ],
  ['S8 out().project(a).by(n).count()', () => t(V(), out('E'), project('a').by('n'), count())],
  ['S9 out().as(a).values(n).sum()', () => t(V(), out('E'), as_('a'), values('n'), sum())],
  ['S10 out().values(k).dedup().count()', () => t(V(), out('E'), values('k'), dedupe(), count())],
  [
    'S11 out().properties(n).value().is(gt).count()',
    () => t(V(), out('E'), properties('n'), value(), is(gt(100000)), count()),
  ],
  [
    'S12 out().has(k).properties(k).count()',
    () => t(V(), out('E'), has('k'), properties('k'), count()),
  ],
  ['S13 out().valueMap(n).fold().count(local)', () => t(V(), out('E'), valueMap('n'), count())],
  ['S14 out().local(values(n)).sum()', () => t(V(), out('E'), local(t(values('n'))), sum())],
  ['P1 has(k).count()', () => t(V(), has('k'), count())],
  ['P2 values(k).count()', () => t(V(), values('k'), count())],
  ['P3 out().properties(k).count()', () => t(V(), out('E'), properties('k'), count())],
  ['G1 out().label().groupCount()', () => t(V(), out('E'), label(), groupCount())],
  ['G2 groupCount().by(label)', () => t(V(), groupCount().by(t(label())))],
  ['G3 out().groupCount().by(k)', () => t(V(), out('E'), groupCount().by('k'))],
  ['G4 out().count()', () => t(V(), out('E'), count())],
  [
    'M1 local(out().values(n).sum())',
    () => t(V(), local(t(out('E'), values('n'), sum())), count()),
  ],
  [
    'M2 local(out().values(n).max()).max()',
    () => t(V(), local(t(out('E'), values('n'), max())), max()),
  ],
  ['M3 local(out().count()).max()', () => t(V(), local(t(out('E'), count())), max())],
  ['F1 E().values(w).max() (edge-read floor)', () => t(E(), values('w'), max())],
  [
    'L1 hasLabel(Q).out().values(n).sum()',
    () => t(V(), hasLabel('Q'), out('E'), values('n'), sum()),
  ],
  [
    'L2 out().hasLabel(Q).values(n).sum()',
    () => t(V(), out('E'), hasLabel('Q'), values('n'), sum()),
  ],
  ['L3 out().has(k, 1).values(n).sum()', () => t(V(), out('E'), has('k', 1), values('n'), sum())],
  ['out().out().out().count()', () => t(V(), out('E'), out('E'), out('E'), count())],
  ['repeat(out()).times(3).count()', () => t(V(), repeat(t(out('E'))).times(3), count())],
  ['properties(k).count()', () => t(V(), properties('k'), count())],
  ['label().groupCount()', () => t(V(), label(), groupCount())],
  ['out().groupCount().by(label)', () => t(V(), out('E'), groupCount().by(t(label())))],
  ['hasNot(k).count()', () => t(V(), hasNot('k'), count())],
  ['values(n).is(gt(100000)).count()', () => t(V(), values('n'), is(gt(100000)), count())],
  [
    'out().values(n).is(gt(100000)).count()',
    () => t(V(), out('E'), values('n'), is(gt(100000)), count()),
  ],
  ['constant(1).sum()', () => t(V(), constant(1), sum())],
  ['out().constant(1).sum()', () => t(V(), out('E'), constant(1), sum())],
  [
    'local(out().values(n).sum()).max()',
    () => t(V(), local(t(out('E'), values('n'), sum())), max()),
  ],
  [
    'group().by(k).by(out().count())',
    () =>
      t(
        V(),
        group()
          .by('k')
          .by(t(out('E'), count())),
      ),
  ],
  [
    'where(out().count().is(gt(8))).values(n).sum()',
    () => t(V(), where(t(out('E'), count(), is(gt(8)))), values('n'), sum()),
  ],
  ['outE().has(w, gt(2)).count()', () => t(V(), outE('E'), has('w', gt(2)), count())],
  ['outE().inV().values(n).max()', () => t(V(), outE('E'), inV(), values('n'), max())],
  ['E().count()', () => t(E(), count())],
  ['E().has(w, 3).count()', () => t(E(), has('w', 3), count())],
  ['id().count()', () => t(V(), id(), count())],
  [
    'order().by(n, desc).limit(3).values(n)',
    () => t(V(), order().by('n', Order.desc), limit(3), values('n')),
  ],
  [
    'hasLabel(Q).out().hasLabel(Q).values(n).sum()',
    () => t(V(), hasLabel('Q'), out('E'), hasLabel('Q'), values('n'), sum()),
  ],
  ['in().in().count()', () => t(V(), in_('E'), in_('E'), count())],
  ['out().values(n).sum() (ctl)', () => t(V(), out('E'), values('n'), sum())],
];
const only = process.env.ONLY;
// Item 3494: OBJS=1 adds the objects one WARM run creates (a forced GC before, none after; item 3040's method, item 3489's
// census) and the largest object type. A heap-SIZE delta reads 0: a minor GC runs inside the query.
const objectsOf = (f: () => void): string => {
  Bun.gc(true);
  const before = heapStats().objectTypeCounts;

  f();

  const after = heapStats().objectTypeCounts;
  let total = 0;
  let top = '';
  let topN = 0;

  for (const [k, v] of Object.entries(after)) {
    const d = v - (before[k] ?? 0);

    if (d > 0) {
      total += d;
    }

    if (d > topN) {
      topN = d;
      top = k;
    }
  }

  return `${String(total).padStart(9)} ${`${top}:${topN}`.padEnd(32)}`;
};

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
      process.env.OBJS === '1'
        ? objectsOf(() => {
            void [...run(tr as never, g)];
          })
        : '',
      name,
    );
  } catch (error) {
    console.log('    ERROR', String(error).slice(0, 70), name);
  }
}
