/**
 * Item 3386: two per-vertex walk rungs take vertex GATES on the starts — `localLimitCountWalk` (item 3290,
 * `<hops>.local(<hop>.limit(n)).count()`) and `propertyCountWalk` (item 3284, `<hops>.properties|values([k…]).count()`) —
 * and decline when an index can seek one. ORACLE: an `identity()` between the head and the gates, which ends the gate
 * parse, so both rungs decline and the generic per-traverser path runs.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { localLimitCountWalk } from '../../executor/order/local-limit-count-walk.js';
import { denseWeights } from '../../executor/routes/dense-weights.js';
import { propertyCountWalk } from '../../executor/traverse/property-count-walk.js';
import {
  V,
  count,
  eq,
  has,
  hasKey,
  hasLabel,
  hasNot,
  identity,
  in_,
  limit,
  local,
  lt,
  not,
  out,
  properties,
  toArray,
  traversal,
  values,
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

    if (i % 4 === 1) {
      properties.s = null;
    }

    g.addVertex({ id: `v${i}`, labels: LABELS[i % 3], properties });
  }

  for (let i = 0; i < n; i += 1) {
    if (i % 9 === 8) {
      continue;
    }

    for (let j = 0; j <= i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${j === 2 && i % 4 === 0 ? i : (i * 7 + j * 11 + 3) % n}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const t = traversal;
const g = build();
const route = (plan: ReturnType<typeof traversal>, graph = g): unknown[] | undefined =>
  localLimitCountWalk(plan, graph, denseWeights) ?? propertyCountWalk(plan, graph, denseWeights);

const GATES: [string, () => unknown[]][] = [
  ['has(k, lt(3))', () => [has('k', lt(3))]],
  ['hasNot(k)', () => [hasNot('k')]],
  ['hasLabel(R)', () => [hasLabel('R')]],
  ['hasKey(k).has(n, lt(30))', () => [hasKey('k'), has('n', lt(30))]],
  ['not(has(k, lt(3)))', () => [not(t(has('k', lt(3))))]],
];

const TAILS: [string, () => unknown[]][] = [
  ['out().local(out().limit(2)).count()', () => [out('E'), local(t(out('E'), limit(2))), count()]],
  [
    'in().out().local(in().limit(1)).count()',
    () => [in_('E'), out('E'), local(t(in_('E'), limit(1))), count()],
  ],
  ['out().properties().count()', () => [out('E'), properties(), count()]],
  ['out().out().values(k, s).count()', () => [out('E'), out('E'), values('k', 's'), count()]],
];

describe('start gates in the per-vertex walk rungs (item 3386)', () => {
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

  test('not vacuous: the gate changes each count', () => {
    for (const [name, tail] of TAILS) {
      expect([name, route(t(V(), has('k', lt(3)), ...(tail() as never[])))]).not.toEqual([
        name,
        route(t(V(), ...(tail() as never[]))),
      ]);
    }
  });

  test('the walkWeights fallback (a two-type edge, an untyped hop) takes the gates', () => {
    const mixed = build();

    mixed.addEdge({
      id: 'two-type',
      from: mixed.getVertexById('v1')!,
      to: mixed.getVertexById('v4')!,
      labels: ['E', 'F'],
      properties: {},
    });

    for (const tail of [
      () => [out(), local(t(out('E'), limit(2))), count()],
      () => [out(), properties(), count()],
    ]) {
      const plan = t(V(), has('k', lt(3)), ...(tail() as never[]));
      const oracle = t(V(), identity(), has('k', lt(3)), ...(tail() as never[]));

      expect(route(plan, mixed)).toBeDefined();
      expect(route(plan, mixed)).toEqual(toArray(oracle, mixed));
    }
  });

  test('an INDEXED start gate declines (the generic path seeks it), and answers the same', () => {
    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });

    for (const [, tail] of TAILS) {
      const plan = t(V(), has('k', eq(3)), ...(tail() as never[]));

      expect(route(plan)).toBeDefined();
      expect(route(plan, indexed)).toBeUndefined();
      expect(toArray(plan, indexed)).toEqual(toArray(plan, g));
    }
  });

  test('a start gate with NO hop after it still declines (both rungs need a hop)', () => {
    expect(route(t(V(), has('k', lt(3)), properties(), count()))).toBeUndefined();
    expect(route(t(V(), has('k', lt(3)), local(t(out('E'), limit(2))), count()))).toBeUndefined();
  });
});
