/**
 * Item 3381: `edgeFilterWalkCount` (items 3265 / 3333) takes vertex GATES on the starts, between the head and the first
 * hop (or the edge step itself), and declines when an index can seek one. ORACLE: an `identity()` between the head and
 * the gates, which ends the gate parse so the rung declines and the generic per-traverser path runs.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { degreeWhereCount } from '../../executor/branch/degree-where-count.js';
import { denseWeights } from '../../executor/routes/dense-weights.js';
import { edgeFilterWalkCount } from '../../executor/traverse/edge-filter-walk-count.js';
import {
  V,
  bothE,
  count,
  dedupe,
  eq,
  gt,
  has,
  hasKey,
  hasLabel,
  hasNot,
  identity,
  in_,
  inE,
  inV,
  lt,
  not,
  otherV,
  out,
  outE,
  toArray,
  traversal,
} from '../../index.js';

const LABELS: readonly string[][] = [['P', 'Q'], ['P', 'R'], ['P']];

const build = (): Graph => {
  const g = new Graph();
  const n = 45;

  for (let i = 0; i < n; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 7;
    }

    g.addVertex({ id: `v${i}`, labels: LABELS[i % 3], properties });
  }

  for (let i = 0; i < n; i += 1) {
    if (i % 9 === 8) {
      continue;
    }

    for (let j = 0; j <= i % 3; j += 1) {
      const properties: Record<string, unknown> = {};

      if (j !== 1 || i % 2 === 0) {
        properties.w = (i + j) % 4;
      }

      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${j === 2 && i % 4 === 0 ? i : (i * 7 + j * 11 + 3) % n}`)!,
        labels: ['E'],
        properties,
      });
    }
  }

  return g;
};

const t = traversal;
const g = build();
const route = (plan: ReturnType<typeof traversal>): unknown[] | undefined =>
  edgeFilterWalkCount(plan, g, denseWeights);

const GATES: [string, () => unknown[]][] = [
  ['has(k, lt(3))', () => [has('k', lt(3))]],
  ['hasNot(k)', () => [hasNot('k')]],
  ['hasLabel(R)', () => [hasLabel('R')]],
  ['hasKey(k).has(n, lt(30))', () => [hasKey('k'), has('n', lt(30))]],
  ['not(has(k, lt(3)))', () => [not(t(has('k', lt(3))))]],
];

const TAILS: [string, () => unknown[]][] = [
  ['outE(E).has(w, 3).inV().count()', () => [outE('E'), has('w', 3), inV(), count()]],
  [
    'outE(E).has(w, gt(0)).inV().dedup().count()',
    () => [outE('E'), has('w', gt(0)), inV(), dedupe(), count()],
  ],
  ['bothE(E).has(w, 1).otherV().count()', () => [bothE('E'), has('w', 1), otherV(), count()]],
  ['out(E).outE(E).has(w, 3).count()', () => [out('E'), outE('E'), has('w', 3), count()]],
  ['in(E).inE(E).hasNot(w).count()', () => [in_('E'), inE('E'), hasNot('w'), count()]],
  [
    'out(E).out(E).bothE(E).has(w, lt(2)).count()',
    () => [out('E'), out('E'), bothE('E'), has('w', lt(2)), count()],
  ],
];

describe('start gates in the edge-filter walk count (item 3381)', () => {
  for (const [head, headSteps] of [
    ['V()', () => [V()]],
    ['V().hasLabel(P)', () => [V(), hasLabel('P')]],
  ] as const) {
    for (const [gateName, gates] of GATES) {
      for (const [tailName, tail] of TAILS) {
        test(`${head}.${gateName}.${tailName}`, () => {
          const plan = t(
            ...(headSteps() as never[]),
            ...(gates() as never[]),
            ...(tail() as never[]),
          );
          const oracle = t(
            ...(headSteps() as never[]),
            identity(),
            ...(gates() as never[]),
            ...(tail() as never[]),
          );

          expect(route(plan)).toBeDefined();
          expect(route(oracle)).toBeUndefined();
          expect(route(plan)).toEqual(toArray(oracle, g));
        });
      }
    }
  }

  test('not vacuous: the gate changes the count, on the zero-hop and the walked paths', () => {
    for (const tail of [
      () => [outE('E'), has('w', 3), inV(), count()],
      () => [out('E'), outE('E'), has('w', 3), count()],
    ]) {
      expect(route(t(V(), has('k', lt(3)), ...(tail() as never[])))).not.toEqual(
        route(t(V(), hasLabel('P'), ...(tail() as never[]))),
      );
    }
  });

  test('the walkWeights fallback (a two-type edge, an untyped hop) takes the gates', () => {
    const mixed = build();

    mixed.addEdge({
      id: 'two-type',
      from: mixed.getVertexById('v1')!,
      to: mixed.getVertexById('v4')!,
      labels: ['E', 'F'],
      properties: { w: 3 },
    });

    const plan = t(V(), has('k', lt(3)), out(), outE('E'), has('w', 3), count());
    const oracle = t(V(), identity(), has('k', lt(3)), out(), outE('E'), has('w', 3), count());

    expect(denseWeights(mixed, undefined, [{ kind: 'out', labels: [] }])).toBeUndefined();
    expect(edgeFilterWalkCount(plan, mixed, denseWeights)).toEqual(toArray(oracle, mixed));
  });

  test('an INDEXED start gate declines (the generic path seeks it), and answers the same', () => {
    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });

    const plan = t(V(), has('k', eq(3)), out('E'), outE('E'), has('w', 3), count());

    expect(route(plan)).toBeDefined();
    expect(edgeFilterWalkCount(plan, indexed, denseWeights)).toBeUndefined();
    expect(toArray(plan, indexed)).toEqual(toArray(plan, g));
  });

  test('the dispatcher routes a start-gated edge filter here', () => {
    const plan = t(V(), has('k', lt(3)), out('E'), outE('E'), has('w', 3), count());

    expect(degreeWhereCount(plan, g)).toEqual(route(plan));
  });
});
