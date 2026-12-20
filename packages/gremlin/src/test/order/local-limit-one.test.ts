/**
 * Item 3259: `local(<pure steps>.limit(1)).count()` is normalized to `where(<pure steps>).count()`. ORACLE: an
 * `identity()` between the `local` and the `count`, which the pass does not fold. The fixture has vertices with no
 * out-edges, missing keys, a second label and parallel edges.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeLocalLimitOneBeforeCount } from '../../executor/order/local-limit-one.js';
import {
  E,
  V,
  count,
  gt,
  has,
  hasLabel,
  identity,
  in_,
  is,
  limit,
  local,
  order,
  out,
  outE,
  path,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 4 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 3 === 0 ? {} : { n: i },
    });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${j === 2 ? (i + 1) % 40 : (i * 7 + j * 11 + 1) % 40}`)!,
        labels: ['E'],
        properties: i % 2 === 0 ? { w: i } : {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const t = traversal;

const tail = (o: boolean): never[] => (o ? [identity(), count()] : [count()]) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().local(out().limit(1)).count()',
    (o) => t(V(), out('E'), local(t(out('E'), limit(1))), ...tail(o)),
  ],
  [
    'V().local(out().out().limit(1)).count()',
    (o) => t(V(), local(t(out('E'), out('E'), limit(1))), ...tail(o)),
  ],
  [
    'V().local(values(n).limit(1)).count() (missing n)',
    (o) => t(V(), local(t(values('n'), limit(1))), ...tail(o)),
  ],
  [
    'V().local(outE().has(w).limit(1)).count()',
    (o) => t(V(), local(t(outE('E'), has('w'), limit(1))), ...tail(o)),
  ],
  [
    'out().local(in().hasLabel(Q).limit(1)).count()',
    (o) => t(V(), out('E'), local(t(in_('E'), hasLabel('Q'), limit(1))), ...tail(o)),
  ],
  [
    'V().local(values(n).is(gt(20)).limit(1)).count()',
    (o) => t(V(), local(t(values('n'), is(gt(20)), limit(1))), ...tail(o)),
  ],
];

describe('local(P.limit(1)).count() as where(P).count() (item 3259)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);
      const folded = normalizeLocalLimitOneBeforeCount(plan);

      expect(folded.steps.at(-2)?.kind).toBe('where');
      expect(normalizeLocalLimitOneBeforeCount(oracle)).toBe(oracle);
      expect(toArray(folded, g)).toEqual(toArray(oracle, g));
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('declines: limit(2), an impure body, an empty body, a sum after, an edge start reading a path', () => {
    for (const plan of [
      t(V(), local(t(out('E'), limit(2))), count()),
      t(V(), local(t(out('E'), order(), limit(1))), count()),
      t(V(), local(t(limit(1))), count()),
      t(V(), local(t(values('n'), limit(1))), sum()),
      t(E(), local(t(limit(1))), path(), count()),
      t(V(), local(t(out('E'), limit(1))), path(), count()),
    ]) {
      expect(normalizeLocalLimitOneBeforeCount(plan)).toBe(plan);
    }
  });
});
