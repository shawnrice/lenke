/**
 * Item 3186: `V()[.hasLabel(L)].choose(<per-vertex test>, constant(a), constant(b)).sum()` as `a·P + b·(N − P)`.
 * ORACLE: an `identity()` before the `then` constant, which `constantOf` refuses (the generic `choose`). Covers a degree
 * test, adjacency existence, an edge-filter test, negative constants, an EMPTY start set (`[null]`), and declines for
 * a non-integer constant and a missing `else`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { degreeWhereCount } from '../../executor/branch/degree-where-count.js';
import {
  V,
  choose,
  constant,
  count,
  gt,
  has,
  hasLabel,
  identity,
  is,
  out,
  outE,
  sum,
  toArray,
  traversal,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 5; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 3 + 1) % 30}`)!,
        labels: j % 2 === 0 ? ['E'] : ['F'],
        properties: { w: j },
      });
    }
  }

  return g;
};

type Plan = ReturnType<typeof traversal>;

const shape = (head: unknown[], cond: Plan, a: unknown, b: unknown, o: boolean): Plan =>
  traversal(
    ...(head as never[]),
    choose(
      cond,
      traversal(...((o ? [identity()] : []) as never[]), constant(a)),
      traversal(constant(b)),
    ),
    sum(),
  );

const CASES: [string, unknown[], () => Plan, unknown, unknown][] = [
  ['degree test, 1/0', [V()], () => traversal(out('E'), count(), is(gt(1))), 1, 0],
  ['existence, labelled start, 3/-2', [V(), hasLabel('Q')], () => traversal(out('F')), 3, -2],
  ['edge filter, 0/7', [V()], () => traversal(outE('E'), has('w', 2)), 0, 7],
  ['empty start set', [V(), hasLabel('Z')], () => traversal(out('E')), 1, 0],
];

describe('choose(test, constant, constant).sum() (item 3186)', () => {
  const g = build();

  for (const [name, head, cond, a, b] of CASES) {
    test(name, () => {
      const fast = shape(head, cond(), a, b, false);
      const oracle = shape(head, cond(), a, b, true);

      expect(degreeWhereCount(fast, g)).toBeDefined();
      expect(degreeWhereCount(oracle, g)).toBeUndefined();
      expect(toArray(fast, g)).toEqual(toArray(oracle, g));
    });
  }

  test('the empty start set sums to NO ROW (owner ruling Q1, item 3727)', () => {
    expect(toArray(shape([V(), hasLabel('Z')], traversal(out('E')), 1, 0, false), g)).toEqual([]);
  });

  test('declines: a non-integer constant, a missing else', () => {
    expect(degreeWhereCount(shape([V()], traversal(out('E')), 0.5, 0, false), g)).toBeUndefined();
    expect(
      degreeWhereCount(
        traversal(V(), choose(traversal(out('E')), traversal(constant(1))), sum()),
        g,
      ),
    ).toBeUndefined();
  });
});
