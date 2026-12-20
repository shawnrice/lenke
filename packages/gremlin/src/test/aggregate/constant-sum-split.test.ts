/**
 * Item 3214: `<pure prefix>.constant(c).sum()` as `c` times the prefix's count (`[null]` when it is empty). ORACLE: an
 * `identity()` between `constant` and `sum` (the split refuses it, so the generic path sums each traverser).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor/index.js';
import { constantSumSplit } from '../../executor/order/skip-count.js';
import { V, constant, has, hasLabel, identity, out, sum, toArray, traversal } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { k: i % 4 },
    });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j + 1) % 40}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Plan = ReturnType<typeof traversal>;

const shape = (prefix: unknown[], c: unknown, o: boolean): Plan =>
  traversal(
    V(),
    ...(prefix as never[]),
    constant(c),
    ...((o ? [identity()] : []) as never[]),
    sum(),
  );

const CASES: [string, unknown[], unknown][] = [
  ['out().constant(1).sum()', [out('E')], 1],
  ['hasLabel(Q).constant(3).sum()', [hasLabel('Q')], 3],
  ['out().has(k, 2).constant(-2).sum()', [out('E'), has('k', 2)], -2],
  ['constant(0).sum()', [], 0],
  ['an EMPTY prefix sums to null', [hasLabel('Z')], 5],
];

describe('constant(c).sum() as c times the count (item 3214)', () => {
  const g = build();

  for (const [name, prefix, c] of CASES) {
    test(name, () => {
      const fast = shape(prefix, c, false);
      const oracle = shape(prefix, c, true);

      expect(constantSumSplit(fast, run, g)).toBeDefined();
      expect(constantSumSplit(oracle, run, g)).toBeUndefined();
      expect(toArray(fast, g)).toEqual(toArray(oracle, g));
    });
  }

  test('declines: a fractional constant, a string, -0', () => {
    for (const c of [0.5, 'x', -0]) {
      expect(constantSumSplit(shape([out('E')], c, false), run, g)).toBeUndefined();
    }
  });

  test('a fractional constant declines even when the product is an integer (14 x 0.5): a float c is not exact in general', () => {
    expect(constantSumSplit(shape([hasLabel('Q')], 0.5, false), run, g)).toBeUndefined();
  });
});
