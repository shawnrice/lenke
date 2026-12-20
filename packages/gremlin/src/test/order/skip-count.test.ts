/**
 * Item 3170: `<pure prefix>.skip(n).count()` (and `range(n, -1)`) answered as `max(0, prefix.count() - n)`. ORACLE: an
 * `identity()` between the skip and the count, so the split declines and the stream runs as written. Bounds: `n = 0`,
 * `n` equal to the count, and `n` past it (the floor at 0). Each admitted shape asserts the split ANSWERS.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { skipCountSplit } from '../../executor/order/skip-count.js';
import {
  V,
  count,
  hasLabel,
  identity,
  Scope,
  out,
  outE,
  range,
  run,
  skip,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 5 + 2) % 30}`)!,
        labels: ['E'],
        properties: { w: j },
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

describe('skip(n).count() is max(0, count - n) (item 3170)', () => {
  const g = build();
  const outs = toArray(traversal(V(), out('E'), count()), g)[0] as number;
  const SHAPES: [string, Mk][] = [];

  for (const n of [0, 1, 7, outs, outs + 5]) {
    SHAPES.push(
      [
        `out().skip(${n}).count()`,
        (o) => traversal(V(), out('E'), skip(n), ...(id(o) as never[]), count()),
      ],
      [
        `out().range(${n}, -1).count()`,
        (o) => traversal(V(), out('E'), range(n, -1), ...(id(o) as never[]), count()),
      ],
    );
  }

  SHAPES.push(
    [
      'hasLabel(Q).out().out().skip(3).count()',
      (o) =>
        traversal(V(), hasLabel('Q'), out('E'), out('E'), skip(3), ...(id(o) as never[]), count()),
    ],
    [
      'outE().skip(4).count()',
      (o) => traversal(V(), outE('E'), skip(4), ...(id(o) as never[]), count()),
    ],
    [
      'out().values(n).skip(2).count()',
      (o) => traversal(V(), out('E'), values('n'), skip(2), ...(id(o) as never[]), count()),
    ],
  );

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(skipCountSplit(mk(false), run, g)).toBeDefined();
      expect(skipCountSplit(mk(true), run, g)).toBeUndefined();
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }

  test('declined: a FINITE range (it already exits early) and a LOCAL skip, answers unchanged', () => {
    for (const plan of [
      traversal(V(), out('E'), range(2, 9), count()),
      // A PURE prefix, so only the scope test can refuse it: a local skip keeps every traverser (6 here, not 6 - 2).
      traversal(V(), out('E'), values('n'), skip(Scope.local, 2), count()),
    ]) {
      expect(skipCountSplit(plan, run, g)).toBeUndefined();
    }
  });
});
