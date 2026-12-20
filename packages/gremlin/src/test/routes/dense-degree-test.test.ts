/**
 * Item 3203: a degree filter `where(<hop>.count().is(p))` reads the warm chain tables' slot lengths, both zero-hop and
 * after walk-weight hops. ORACLE: an `identity()` inside the sub-plan (no longer the degree shape, so the generic path
 * answers). Each query runs TWICE first so the second-ask policy has warmed the tables. The fixture has self loops,
 * two-label edges (an untyped hop over them must keep the sound route) and a labelled start.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  both,
  count,
  filter,
  gt,
  hasLabel,
  identity,
  in_,
  is,
  lt,
  out,
  toArray,
  traversal,
  where,
} from '../../index.js';

const LABELS: readonly string[][] = [['E'], ['E', 'F'], ['F'], ['E']];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 4 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  for (let i = 0; i < 60; i += 1) {
    for (let j = 0; j < i % 5; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 9 === 0 ? `v${i}` : `v${(i * 13 + j * 7 + 3) % 60}`)!,
        labels: LABELS[(i + j) % 4],
        properties: {},
      });
    }
  }

  return g;
};

type Plan = ReturnType<typeof traversal>;

const degree = (hop: unknown, pred: unknown, o: boolean): Plan =>
  traversal(
    ...((o
      ? [hop, identity(), count(), is(pred as never)]
      : [hop, count(), is(pred as never)]) as never[]),
  );

const CASES: [string, (o: boolean) => Plan][] = [
  [
    'where(in(E).count().is(gt(1))).count()',
    (o) => traversal(V(), where(degree(in_('E'), gt(1), o)), count()),
  ],
  [
    'hasLabel(Q).filter(out(E).count().is(lt(3))).count()',
    (o) => traversal(V(), hasLabel('Q'), filter(degree(out('E'), lt(3), o)), count()),
  ],
  [
    'where(both(E).count().is(gt(3))).count() (self loops)',
    (o) => traversal(V(), where(degree(both('E'), gt(3), o)), count()),
  ],
  [
    'out(E).where(in(E).count().is(gt(2))).count()',
    (o) => traversal(V(), out('E'), where(degree(in_('E'), gt(2), o)), count()),
  ],
  [
    'in(F).where(both(F).count().is(gt(1))).count()',
    (o) => traversal(V(), in_('F'), where(degree(both('F'), gt(1), o)), count()),
  ],
  [
    'where(out().count().is(gt(2))).count() (untyped over two-label edges)',
    (o) => traversal(V(), where(degree(out(), gt(2), o)), count()),
  ],
];

describe('a degree filter over the warm chain tables (item 3203)', () => {
  for (const [name, mk] of CASES) {
    test(name, () => {
      const g = build();

      toArray(mk(false), g);
      toArray(mk(false), g);

      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }
});
