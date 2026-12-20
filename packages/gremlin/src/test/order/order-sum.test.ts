/**
 * Item 3503: a global sort right before `sum` / `mean` runs WITHOUT the sort (`orderSumSplit`). ORACLE: `identity()`
 * between the sort and the reducer (or before the projection), so the split declines and the generic path sorts. An
 * INTEGER fixture must agree exactly; a FLOAT one to item 2401's precision contract (1e-9 relative, re-association
 * only). A stream holding a STRING and a BOOLEAN raises a different first error sorted and unsorted, so the split must
 * decline and the generic path's own error must surface. Vertices without the key, a stored null and `-0` are in the
 * fixture.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor/index.js';
import { orderSumSplit } from '../../executor/order/skip-count.js';
import {
  V,
  fold,
  identity,
  mean,
  order,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (value: (i: number) => unknown): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const v = value(i);

    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 2 ? {} : { n: v },
    });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 5 + 3) % 40}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const ints = build((i) => {
  if (i === 5) {
    return null;
  }

  return i === 11 ? -0 : ((i * 37) % 23) - 9;
});
const floats = build((i) => (i % 5 === 4 ? null : ((i * 0.37) % 2.3) - 0.9));
const mixed = build((i) => {
  if (i === 6) {
    return 'x';
  }

  return i === 9 ? true : i;
});

type Mk = (o: boolean) => ReturnType<typeof traversal>;
const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().values(n).order().sum()',
    (o) => traversal(V(), out('E'), values('n'), order(), ...gap(o), sum()),
  ],
  [
    'out().values(n).order({ desc: true }).mean()',
    (o) => traversal(V(), out('E'), values('n'), order({ desc: true }), ...gap(o), mean()),
  ],
  [
    'out().order().by(n).values(n).sum()',
    (o) => traversal(V(), out('E'), order().by('n'), ...gap(o), values('n'), sum()),
  ],
  [
    'V().order().by(n).values(n).mean()',
    (o) => traversal(V(), order().by('n'), ...gap(o), values('n'), mean()),
  ],
];

const caught = (f: () => unknown): string => {
  try {
    return JSON.stringify(f());
  } catch (error) {
    return `raised ${(error as Error).message}`;
  }
};

describe('a sort before sum / mean is dropped (item 3503)', () => {
  for (const [name, mk] of SHAPES) {
    test(`${name}: integers exactly`, () => {
      // The keyed spelling reaches the split NORMALIZED (`values(n).order().by(identity)`), so only the plain one is
      // pinned directly; both are pinned by their answers.
      if (!name.includes('by(n)')) {
        expect(orderSumSplit(mk(false), run, ints)).toBeDefined();
      }

      expect(orderSumSplit(mk(true), run, ints)).toBeUndefined();
      expect(toArray(mk(false), ints)).toEqual(toArray(mk(true), ints));
    });

    test(`${name}: floats within the precision contract`, () => {
      const [got] = toArray(mk(false), floats) as number[];
      const [want] = toArray(mk(true), floats) as number[];

      expect(typeof want).toBe('number');
      expect(Math.abs(got - want)).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(want)));
    });

    test(`${name}: a string and a boolean raise the SORTED path's error`, () => {
      expect(caught(() => toArray(mk(false), mixed))).toBe(caught(() => toArray(mk(true), mixed)));
      expect(caught(() => toArray(mk(false), mixed))).toStartWith('raised');
    });
  }

  test('the NORMALIZED keyed spelling, `values(n).order().by(identity)`, is taken directly', () => {
    expect(
      orderSumSplit(traversal(V(), out('E'), values('n'), order().by(), sum()), run, ints),
    ).toBeDefined();
  });

  test('declines: a by key that is not the projected key, an inherited key, a local order, a non-reducer tail', () => {
    for (const plan of [
      traversal(V(), out('E'), order().by('k'), values('n'), sum()),
      // An ELEMENT (not identity) by over values: not a plain sort.
      traversal(V(), out('E'), values('n'), order().by('k'), sum()),
      traversal(V(), out('E'), order().by('toString'), values('toString'), sum()),
      // A `fold` tail: the sort IS observable there (the list's order), and dropping it would not raise.
      traversal(V(), out('E'), values('n'), order(), fold()),
    ]) {
      expect(orderSumSplit(plan, run, ints)).toBeUndefined();
    }
  });
});
