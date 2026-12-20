/**
 * Item 3278: `<pure prefix>.coalesce(<pure X>, constant(0)).sum()` as `<prefix>.X.sum()`, a prefix whose X yields
 * nothing anywhere answering `[0]` and an empty prefix `[null]`. ORACLE: an `identity()` before the `sum` (the split
 * declines). The split's OWN value is compared (item 3258's rule), and the full run. The fixture mixes vertices with
 * and without out-neighbours carrying `n`, integer and float values, and a `-0` key.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor/index.js';
import { coalesceZeroSumSplit } from '../../executor/order/skip-count.js';
import {
  V,
  coalesce,
  constant,
  hasLabel,
  identity,
  mean,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const props: Record<string, unknown> = { z: -0 };

    if (i % 4 !== 0) {
      props.n = i;
    }

    if (i % 5 === 2) {
      props.f = i / 7;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 1) % 30}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const t = traversal;

const tail = (x: ReturnType<typeof traversal>, o: boolean): never[] =>
  (o
    ? [coalesce(x, t(constant(0))), identity(), sum()]
    : [coalesce(x, t(constant(0))), sum()]) as never[];

const SHAPES: [string, Mk][] = [
  ['integers', (o) => t(V(), out('E'), ...tail(t(out('E'), values('n')), o))],
  ['floats', (o) => t(V(), ...tail(t(out('E'), values('f')), o))],
  ['X never yields: 0', (o) => t(V(), out('E'), ...tail(t(out('E'), values('missing')), o))],
  ['empty prefix: null', (o) => t(V(), hasLabel('Z'), ...tail(t(out('E'), values('n')), o))],
];

describe('a sum over coalesce(X, constant(0)) as the sum of X (item 3278)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const want = toArray(mk(true), g);

      expect(coalesceZeroSumSplit(mk(false), run, g)).toEqual(want);
      expect(coalesceZeroSumSplit(mk(true), run, g)).toBeUndefined();
      expect(toArray(mk(false), g)).toEqual(want);
    });
  }

  test('the fallback-only and empty cases really differ from X alone', () => {
    // X alone over nothing is NO ROW (owner ruling Q1, item 3727); the coalesce's fallback makes it 0.
    expect(toArray(t(V(), out('E'), out('E'), values('missing'), sum()), g)).toEqual([]);
    expect(toArray(t(V(), out('E'), ...tail(t(out('E'), values('missing')), true)), g)).toEqual([
      0,
    ]);
  });

  test('-0 values: the split agrees with the generic answer (the sum starts at 0, so 0 + -0 is 0 either way)', () => {
    const plan = t(V(), hasLabel('Q'), ...tail(t(values('z')), false));
    const want = toArray(t(V(), hasLabel('Q'), ...tail(t(values('z')), true)), g);

    expect(Object.is((want as number[])[0], -0)).toBe(false);
    expect(coalesceZeroSumSplit(plan, run, g)).toEqual(want);
  });

  test('declines: a non-zero constant, mean, three plans', () => {
    for (const plan of [
      t(V(), out('E'), coalesce(t(out('E'), values('n')), t(constant(1))), sum()),
      t(V(), out('E'), coalesce(t(out('E'), values('n')), t(constant(0))), mean()),
      t(V(), coalesce(t(values('n')), t(values('f')), t(constant(0))), sum()),
    ]) {
      expect(coalesceZeroSumSplit(plan, run, g)).toBeUndefined();
    }
  });
});
