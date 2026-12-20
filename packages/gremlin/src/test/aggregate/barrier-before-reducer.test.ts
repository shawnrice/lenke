/**
 * Item 3231: a bare `barrier()` right before a bare global reducer is removed (`normalizeBarrierBeforeReducer`). ORACLE:
 * an `identity()` between the barrier and the reducer, which keeps the barrier.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeBarrierBeforeReducer } from '../../executor/index.js';
import {
  Scope,
  V,
  barrier,
  count,
  fold,
  identity,
  max,
  mean,
  min,
  normalizePlanForRun,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 25; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: ['P'],
      properties: i % 4 === 0 ? {} : { n: i % 5 === 0 ? null : i * 3 - 20 },
    });
  }

  for (let i = 0; i < 25; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j + 1) % 25}`)!,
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
  ['out().barrier().count()', (o) => traversal(V(), out('E'), barrier(), ...id(o), count())],
  [
    'out().values(n).barrier().sum()',
    (o) => traversal(V(), out('E'), values('n'), barrier(), ...id(o), sum()),
  ],
  ['values(n).barrier().max()', (o) => traversal(V(), values('n'), barrier(), ...id(o), max())],
  ['values(n).barrier().min()', (o) => traversal(V(), values('n'), barrier(), ...id(o), min())],
  [
    'out().values(n).barrier().mean()',
    (o) => traversal(V(), out('E'), values('n'), barrier(), ...id(o), mean()),
  ],
  [
    'out().values(n).barrier().fold()',
    (o) => traversal(V(), out('E'), values('n'), barrier(), ...id(o), fold()),
  ],
];

describe('barrier() before a global reducer is removed (item 3231)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'barrier')).toBe(false);
      expect(normalizeBarrierBeforeReducer(oracle)).toBe(oracle);
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('NOT removed: before a LOCAL count, or before a non-reducer', () => {
    for (const plan of [
      traversal(V(), values('n'), fold(), barrier(), count(Scope.local)),
      traversal(V(), out('E'), barrier(), values('n')),
    ]) {
      expect(normalizeBarrierBeforeReducer(plan)).toBe(plan);
    }
  });
});
