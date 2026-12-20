/**
 * Item 3228: `<pure prefix>.<reducer>().is(P)…` as the reducer's own route, then the `is` filters. ORACLE: an
 * `identity()` between the reducer and the first `is` (the split refuses it, so the generic pipeline runs).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor/index.js';
import { reducerIsSplit } from '../../executor/order/skip-count.js';
import {
  Scope,
  V,
  count,
  eq,
  gt,
  hasLabel,
  identity,
  is,
  lt,
  max,
  mean,
  min,
  neq,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['Q'] : ['P'],
      properties: { n: i * 2 - 25, s: `s${i % 7}` },
    });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j + 2) % 30}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  ['out().count().is(gt(0))', (o) => traversal(V(), out('E'), count(), ...id(o), is(gt(0)))],
  [
    'out().count().is(lt(0)) (filtered out)',
    (o) => traversal(V(), out('E'), count(), ...id(o), is(lt(0))),
  ],
  ['values(n).max().is(gt(0))', (o) => traversal(V(), values('n'), max(), ...id(o), is(gt(0)))],
  [
    'values(n).min().is(lt(0)).is(neq(-25))',
    (o) => traversal(V(), values('n'), min(), ...id(o), is(lt(0)), is(neq(-25))),
  ],
  ['values(s).max().is(eq(s6))', (o) => traversal(V(), values('s'), max(), ...id(o), is(eq('s6')))],
  [
    'out().values(n).mean().is(gt(-100))',
    (o) => traversal(V(), out('E'), values('n'), mean(), ...id(o), is(gt(-100))),
  ],
  [
    'hasLabel(Z).values(n).sum().is(gt(0)) (an empty sum is null)',
    (o) => traversal(V(), hasLabel('Z'), values('n'), sum(), ...id(o), is(gt(0))),
  ],
];

describe('a reducer then is filters (item 3228)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      expect(reducerIsSplit(plan, run, g)).toBeDefined();
      expect(reducerIsSplit(oracle, run, g)).toBeUndefined();
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('declines: a LOCAL reducer, no prefix, no trailing is', () => {
    for (const plan of [
      traversal(V(), values('n'), count(Scope.local), is(gt(0))),
      traversal(V(), out('E'), count()),
    ]) {
      expect(reducerIsSplit(plan, run, g)).toBeUndefined();
    }
  });
});
