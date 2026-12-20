/**
 * Item 3383: `forwardCounts` (items 2963 / 2969 / 3133 / 3344, under `edgeFilteredChainCount` and
 * `optionalChainReduce`) takes vertex GATES on the starts, applied to the initial counts, and declines when an index can
 * seek one. ORACLE: an `identity()` between the head and the gates, which ends the gate parse, so both rungs decline and
 * the generic per-traverser path runs.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  edgeFilteredChainCount,
  optionalChainReduce,
} from '../../executor/traverse/edge-filtered-chain-count.js';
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
  inV,
  lt,
  max,
  not,
  optional,
  out,
  outE,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const LABELS: readonly string[][] = [['P', 'Q'], ['P', 'R'], ['P']];

const build = (): Graph => {
  const g = new Graph();
  const n = 45;

  for (let i = 0; i < n; i += 1) {
    const properties: Record<string, unknown> = { n: i * 3 - 40 };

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
const route = (plan: ReturnType<typeof traversal>, graph = g): unknown[] | undefined =>
  edgeFilteredChainCount(plan, graph) ?? optionalChainReduce(plan, graph);

const GATES: [string, () => unknown[]][] = [
  ['has(k, lt(3))', () => [has('k', lt(3))]],
  ['hasNot(k)', () => [hasNot('k')]],
  ['hasLabel(R)', () => [hasLabel('R')]],
  ['hasKey(k).has(n, lt(40))', () => [hasKey('k'), has('n', lt(40))]],
  ['not(has(k, lt(3)))', () => [not(t(has('k', lt(3))))]],
];

const TAILS: [string, () => unknown[]][] = [
  ['out().optional(out()).count()', () => [out('E'), optional(t(out('E'))), count()]],
  ['optional(out().has(k, 2)).count()', () => [optional(t(out('E'), has('k', 2))), count()]],
  ['optional(out()).values(n).sum()', () => [optional(t(out('E'))), values('n'), sum()]],
  [
    'out().optional(in()).values(n).max()',
    () => [out('E'), optional(t(in_('E'))), values('n'), max()],
  ],
  [
    'outE().has(w, 3).inV().outE().has(w, 1).inV().count()',
    () => [outE('E'), has('w', 3), inV(), outE('E'), has('w', 1), inV(), count()],
  ],
  [
    'outE().has(w, lt(2)).inV().out().count()',
    () => [outE('E'), has('w', lt(2)), inV(), out('E'), count()],
  ],
];

describe('start gates in the forward-count chains (item 3383)', () => {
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
          expect(JSON.stringify(route(plan))).toBe(JSON.stringify(toArray(oracle, g)));
        });
      }
    }
  }

  test('not vacuous: the gate changes each count and sum', () => {
    for (const [name, tail] of TAILS.filter(([n]) => !n.endsWith('max()'))) {
      expect([name, route(t(V(), has('k', lt(3)), ...(tail() as never[])))]).not.toEqual([
        name,
        route(t(V(), ...(tail() as never[]))),
      ]);
    }
  });

  test('an INDEXED start gate declines (the generic path seeks it), and answers the same', () => {
    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });

    for (const [, tail] of TAILS) {
      const plan = t(V(), has('k', eq(3)), ...(tail() as never[]));

      expect(route(plan)).toBeDefined();
      expect(route(plan, indexed)).toBeUndefined();
      expect(JSON.stringify(toArray(plan, indexed))).toBe(JSON.stringify(toArray(plan, g)));
    }
  });
});
