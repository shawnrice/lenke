/**
 * Item 3283: `<pure element prefix>.order().by(k[, dir]).values(k)` is normalized to `values(k).order()[.by(dir)]`.
 * ORACLE: an `identity()` between the `order` and the `values` (the pass declines). Compared POSITIONALLY: the order is
 * the answer here. The fixture has ties, `0` and `-0`, a missing and a null key, mixed numbers and strings, and edges.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeOrderByKeyThenValues } from '../../executor/order/order-by-key-values.js';
import {
  Order,
  V,
  identity,
  limit,
  order,
  out,
  outE,
  path,
  range,
  tail,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const N_OF = [5, 3, 5, 0, -0, 'b', 'a', 7, 5, 3];

  for (let i = 0; i < 30; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 9 === 4) {
      props.n = null;
    } else if (i % 7 !== 2) {
      props.n = N_OF[i % N_OF.length];
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties: props });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 1) % 30}`)!,
        labels: ['E'],
        properties: { w: (i * 3 + j) % 4 },
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const t = traversal;

const mid = (o: boolean, k: string, desc: boolean): never[] =>
  [
    desc ? order().by(k, Order.desc) : order().by(k),
    ...(o ? [identity()] : []),
    values(k),
  ] as never[];

const SHAPES: [string, Mk][] = [
  ['ascending, whole stream', (o) => t(V(), out('E'), out('E'), ...mid(o, 'n', false))],
  ['descending, limit 3', (o) => t(V(), out('E'), out('E'), ...mid(o, 'n', true), limit(3))],
  ['descending, range 2..9', (o) => t(V(), out('E'), ...mid(o, 'n', true), range(2, 9))],
  ['ascending, tail 4', (o) => t(V(), ...mid(o, 'n', false), tail(4))],
  ['edges by w', (o) => t(V(), outE('E'), ...mid(o, 'w', true), limit(5))],
];

describe('order().by(k).values(k) as values(k).order() (item 3283)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);
      const want = toArray(oracle, g);

      expect(normalizeOrderByKeyThenValues(plan)).not.toBe(plan);
      expect(normalizeOrderByKeyThenValues(oracle)).toBe(oracle);
      expect(want.length).toBeGreaterThan(0);
      // Object.is per position, so a 0 / -0 swap would show.
      expect(toArray(plan, g).map((x) => (Object.is(x, -0) ? '-0' : x))).toEqual(
        want.map((x) => (Object.is(x, -0) ? '-0' : x)),
      );
    });
  }

  test('declines: another key, two bys, two keys, a values prefix, a path reader', () => {
    for (const plan of [
      t(V(), order().by('n'), values('k')),
      t(V(), order().by('n').by('k'), values('n')),
      t(V(), order().by('n'), values('n', 'k')),
      t(V(), values('n'), order().by('n'), values('n')),
      t(V(), order().by('n'), values('n'), path()),
    ]) {
      expect(normalizeOrderByKeyThenValues(plan)).toBe(plan);
    }
  });
});
