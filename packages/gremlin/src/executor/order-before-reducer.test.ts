/**
 * Item 3233: a global `order()` before a bare `count` / `min` / `max` is dropped (after `values`), and
 * `order().by(k).count()` is `hasKey(k).count()`. ORACLE: an `identity()` between the order and the reducer, which keeps
 * the sort. The fixture has missing keys, stored nulls, strings, and `-0` beside `0` (a tie whose WINNER `min` / `max`
 * must keep, compared with `Object.is`).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  Order,
  V,
  count,
  identity,
  max,
  min,
  normalizePlanForRun,
  order,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../index.js';
import { normalizeOrderBeforeReducer } from './index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 5 === 1) {
      props.n = null;
    } else if (i % 5 === 2) {
      props.n = `s${i % 4}`;
    } else if (i % 5 === 3) {
      props.n = i % 2 === 0 ? -0 : 0;
    } else if (i % 5 === 4) {
      props.n = i * 2 - 30;
    }

    props.z = i % 3 === 0 ? -0 : 0;
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: props });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 3 + 1) % 30}`)!,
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
  [
    'out().values(n).order().count()',
    (o) => traversal(V(), out('E'), values('n'), order(), ...id(o), count()),
  ],
  [
    'values(n).order().max() (strings beat numbers)',
    (o) => traversal(V(), values('n'), order(), ...id(o), max()),
  ],
  [
    'values(z).order().min() (a -0 / 0 tie)',
    (o) => traversal(V(), values('z'), order(), ...id(o), min()),
  ],
  [
    'values(z).order().max() (a -0 / 0 tie)',
    (o) => traversal(V(), values('z'), order(), ...id(o), max()),
  ],
  [
    'out().order().by(n).count() (missing dropped, null kept)',
    (o) => traversal(V(), out('E'), order().by('n'), ...id(o), count()),
  ],
  [
    'V().order().by(n, desc).count()',
    (o) => traversal(V(), order().by('n', Order.desc), ...id(o), count()),
  ],
];

// `toEqual` cannot tell -0 from 0; the tie cases are exactly where a dropped sort could pick the other one.
const sameValues = (a: unknown[], b: unknown[]): boolean =>
  a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

describe('a sort before count / min / max (item 3233)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'order')).toBe(false);
      expect(normalizeOrderBeforeReducer(oracle)).toBe(oracle);
      expect(sameValues(toArray(plan, g), toArray(oracle, g))).toBe(true);
    });
  }

  test('the tie fixture really has both zeros', () => {
    const zs = toArray(traversal(V(), values('z')), g);

    expect(zs.some((z) => Object.is(z, -0)) && zs.some((z) => Object.is(z, 0))).toBe(true);
  });

  test('NOT dropped: a sum, an inherited key, and a bare sort over ELEMENTS (which raises)', () => {
    const elements = traversal(V(), out('E'), order(), count());

    for (const plan of [
      traversal(V(), values('n'), order(), sum()),
      traversal(V(), order().by('toString'), count()),
      elements,
    ]) {
      expect(normalizeOrderBeforeReducer(plan)).toBe(plan);
    }

    expect(() => toArray(elements, g)).toThrow('no natural order');
  });
});
