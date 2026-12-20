/**
 * Item 3199: item 3088's distinct-values set rung takes a `union` of single vertex hops as one segment's alternatives.
 * ORACLE: an `identity()` inside the first branch (a two-step branch, refused), so the generic union runs. The fixture
 * has two-label and F-only edges, self loops, null / missing / list / `-0` / `0` / string values of `k`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { countShortcut } from '../../executor/routes/count-shortcut.js';
import {
  V,
  both,
  count,
  dedupe,
  gt,
  has,
  identity,
  in_,
  out,
  toArray,
  traversal,
  union,
  values,
} from '../../index.js';

const K: readonly unknown[] = [0, -0, 1, '1', null, [1, 2], 2, 3, 1];
const LABELS: readonly string[][] = [['E'], ['E', 'F'], ['F'], ['E']];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 50; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 7 !== 3) {
      properties.k = K[i % K.length];
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties });
  }

  for (let i = 0; i < 50; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 8 === 0 ? `v${i}` : `v${(i * 11 + j * 7 + 4) % 50}`)!,
        labels: LABELS[(i + j) % 4],
        properties: {},
      });
    }
  }

  return g;
};

type Plan = ReturnType<typeof traversal>;
type Branches = () => unknown[][];

const shape = (pre: unknown[], branches: Branches, post: unknown[], o: boolean): Plan => {
  const plans = branches().map((b, i) =>
    traversal(...((o && i === 0 ? [...b, identity()] : b) as never[])),
  );

  return traversal(
    V(),
    ...(pre as never[]),
    union(...(plans as never[])),
    ...(post as never[]),
    values('k'),
    dedupe(),
    count(),
  );
};

const CASES: [string, unknown[], Branches, unknown[]][] = [
  ['union(out(E), in(E))', [], () => [[out('E')], [in_('E')]], []],
  ['union(out(E), out(F)) over two-label edges', [], () => [[out('E')], [out('F')]], []],
  ['union(both(), out(F))', [], () => [[both()], [out('F')]], []],
  ['out(E).union(out(E), in(F))', [out('E')], () => [[out('E')], [in_('F')]], []],
  ['union(out(E), in(E)).out(F)', [], () => [[out('E')], [in_('E')]], [out('F')]],
  ['union(out(E), in(E)).has(n, gt(10))', [], () => [[out('E')], [in_('E')]], [has('n', gt(10))]],
];

describe('a union of single hops in the distinct-values rung (item 3199)', () => {
  const g = build();

  for (const [name, pre, branches, post] of CASES) {
    test(name, () => {
      const fast = shape(pre, branches, post, false);
      const oracle = shape(pre, branches, post, true);

      expect(countShortcut(fast, g)).toBeDefined();
      expect(countShortcut(oracle, g)).toBeUndefined();
      expect(toArray(fast, g)).toEqual(toArray(oracle, g));
    });
  }

  test('a has BEFORE the union filters the middle vertex, not the end (targeted)', () => {
    const h = new Graph();
    const props: Record<string, Record<string, unknown>> = {
      a: {},
      b: { n: 50 },
      c: { k: 'x' },
      d: { n: 1 },
      e: { k: 'y' },
    };

    for (const [id, properties] of Object.entries(props)) {
      h.addVertex({ id, labels: ['P'], properties });
    }

    for (const [from, to] of [
      ['a', 'b'],
      ['a', 'd'],
      ['b', 'c'],
      ['d', 'e'],
    ]) {
      h.addEdge({
        id: `${from}${to}`,
        from: h.getVertexById(from)!,
        to: h.getVertexById(to)!,
        labels: ['E'],
        properties: {},
      });
    }

    const plan = traversal(
      V(),
      out('E'),
      has('n', gt(10)),
      union(traversal(out('E'))),
      values('k'),
      dedupe(),
      count(),
    );

    expect(toArray(plan, h)).toEqual([1]);
  });
});
