/**
 * Item 2912 — `choose(has(k, pred), constant(a), constant(b))` as a hop-chain projection.
 *
 * Oracle: `identity()` before the `choose` declines the whole chain, so `chooseStep` answers. Rows compare
 * as a multiset over vertices with and without `k` (a predicate meeting an ABSENT key is false, so the
 * `else` constant applies), for several predicates and for constants that are `null`, `undefined` (the
 * generic step EMITS it, so the fusion must not drop it) and an object. The route declines a missing
 * `else`, a non-constant branch, and a test that is not one `has`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { hopChainValuesShortcut } from '../../executor/traverse/hop-chain-values.js';
import {
  V,
  choose,
  constant,
  count,
  gt,
  has,
  hasLabel,
  identity,
  lt,
  out,
  pipe,
  toArray,
  traversal,
  values,
  within,
} from '../../index.js';

const g = new Graph();
const M = 60;

/** Without `k`, with a stored `null` k, or a numeric k. */
const propsOf = (i: number): Record<string, unknown> => {
  if (i % 6 === 0) {
    return { n: i };
  }

  if (i % 6 === 1) {
    return { k: null };
  }

  return { k: i % 13 };
};

for (let i = 0; i < M; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: ['T'],
    properties: propsOf(i),
  });
}

for (let i = 0; i < M; i += 1) {
  for (const d of [1, 2]) {
    g.addEdge({
      id: `e${i}-${d}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 13 + d * 7) % M}`)!,
      labels: ['E'],
      properties: {},
    });
  }
}

const hops = (k: number) => Array.from({ length: k }, () => out('E'));
const bag = (rows: readonly unknown[]): string[] =>
  rows.map((r) => (r === undefined ? 'UNDEFINED' : JSON.stringify(r))).toSorted();

describe('choose(has, constant, constant) as a hop-chain projection (item 2912)', () => {
  const FORMS: [string, () => unknown][] = [
    ['has(k, gt(6)) ? 1 : 0', () => choose(has('k', gt(6)), constant(1), constant(0))],
    ['has(k, lt(3)) ? "a" : null', () => choose(has('k', lt(3)), constant('a'), constant(null))],
    [
      'has(k, within(1, 5)) ? {o} : undefined',
      () => choose(has('k', within(1, 5)), constant({ o: 1 }), constant(undefined)),
    ],
    ['has(k, 4) ? 1 : 2', () => choose(has('k', 4), constant(1), constant(2))],
  ];

  for (const depth of [2, 3]) {
    for (const [name, make] of FORMS) {
      test(`${depth} hops, ${name}: rows and count match the generic path`, () => {
        const fused = toArray(traversal(V(), ...hops(depth), make() as never), g);
        const generic = toArray(traversal(V(), ...hops(depth), identity(), make() as never), g);

        expect(fused.length).toBeGreaterThan(0);
        expect(bag(fused)).toStrictEqual(bag(generic));
        expect(toArray(traversal(V(), ...hops(depth), make() as never, count()), g)).toStrictEqual([
          generic.length,
        ]);
      });
    }
  }

  test('not vacuous: both branches are taken, and an undefined constant is emitted, not dropped', () => {
    const rows = toArray(
      traversal(
        V(),
        ...hops(2),
        choose(has('k', within(1, 5)), constant('y'), constant(undefined)),
      ),
      g,
    );

    expect(rows).toContain('y');
    expect(rows).toContain(undefined);
  });

  test('THE ROUTE: only a one-`has` test with two lone constants is fused', () => {
    const route = (step: unknown) =>
      hopChainValuesShortcut(traversal(V(), out('E'), out('E'), step as never), g);

    expect(route(choose(has('k', gt(6)), constant(1), constant(0)))).toBeDefined();
    expect(route(choose(has('k', gt(6)), constant(1)))).toBeUndefined();
    expect(route(choose(has('k', gt(6)), values('k'), constant(0)))).toBeUndefined();
    expect(route(choose(hasLabel('T'), constant(1), constant(0)))).toBeUndefined();
    expect(
      route(choose(pipe(has('k', gt(1)), has('k', lt(9))), constant(1), constant(0))),
    ).toBeUndefined();
  });
});
