/**
 * Item 3387: item 3225's `chooseArmSum` takes vertex GATES on the starts, on its dense, ordered-walk and zero-hop paths,
 * and declines when an index can seek one. ORACLE: an `identity()` between the head and the gates, which ends the gate
 * parse, so the rung declines and `chooseStep` runs per traverser.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { orderedWalkWeights, walkWeights } from '../../executor/aggregate/element-group-count.js';
import { chooseArmSum } from '../../executor/branch/choose-arm-sum.js';
import {
  V,
  choose,
  constant,
  eq,
  has,
  hasKey,
  hasLabel,
  hasNot,
  identity,
  in_,
  lt,
  not,
  out,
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
  chooseArmSum(plan, graph);

const GATES: [string, () => unknown[]][] = [
  ['has(k, lt(3))', () => [has('k', lt(3))]],
  ['hasNot(k)', () => [hasNot('k')]],
  ['hasLabel(R)', () => [hasLabel('R')]],
  ['hasKey(k).has(n, lt(30))', () => [hasKey('k'), has('n', lt(30))]],
  ['not(has(k, lt(3)))', () => [not(t(has('k', lt(3))))]],
];

const TAILS: [string, () => unknown[]][] = [
  [
    'choose(has(k), constant(1), constant(2)).sum() (zero hops)',
    () => [choose(t(has('k')), t(constant(1)), t(constant(2))), sum()],
  ],
  [
    'out().choose(has(k), constant(1), constant(2)).sum()',
    () => [out('E'), choose(t(has('k')), t(constant(1)), t(constant(2))), sum()],
  ],
  [
    'out().choose(has(k), values(n), constant(0)).sum()',
    () => [out('E'), choose(t(has('k')), t(values('n')), t(constant(0))), sum()],
  ],
  [
    'in().out().choose(hasNot(k), constant(5), values(k)).sum()',
    () => [in_('E'), out('E'), choose(t(hasNot('k')), t(constant(5)), t(values('k'))), sum()],
  ],
];

describe('start gates in chooseArmSum (item 3387)', () => {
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

  test('not vacuous: the gate changes each sum', () => {
    for (const [name, tail] of TAILS) {
      expect([name, route(t(V(), has('k', lt(3)), ...(tail() as never[])))]).not.toEqual([
        name,
        route(t(V(), ...(tail() as never[]))),
      ]);
    }
  });

  test('the ordered-walk fallback (a two-type edge, an untyped hop) takes the gates', () => {
    const mixed = build();

    mixed.addEdge({
      id: 'two-type',
      from: mixed.getVertexById('v1')!,
      to: mixed.getVertexById('v4')!,
      labels: ['E', 'F'],
      properties: {},
    });

    const tail = () => [out(), choose(t(has('k')), t(values('n')), t(constant(0))), sum()];
    const plan = t(V(), has('k', lt(3)), ...(tail() as never[]));
    const oracle = t(V(), identity(), has('k', lt(3)), ...(tail() as never[]));

    expect(route(plan, mixed)).toBeDefined();
    expect(route(plan, mixed)).toEqual(toArray(oracle, mixed));
  });

  test('every start gated out sums to NO ROW, as the generic sum of nothing (owner ruling Q1, item 3727)', () => {
    const plan = t(
      V(),
      has('k', lt(-1)),
      out('E'),
      choose(t(has('k')), t(constant(1)), t(constant(2))),
      sum(),
    );

    expect(route(plan)).toEqual([]);
    expect(toArray(plan, g)).toEqual([]);
  });

  // `chooseArmSum` reaches `orderedWalkWeights` only after `denseWeights` declined, when its dense-ordered arm declines
  // too; the helper is exported, so its own dense arm is pinned here directly.
  test('orderedWalkWeights applies the start test on its dense-ordered arm too', () => {
    const startTest = (v: { properties: Record<string, unknown> }): boolean => v.properties.k === 1;
    const hops = [{ kind: 'out', labels: ['E'] }] as const;
    const dense = [...orderedWalkWeights(g, 'P', hops, startTest as never)].map(([v, w]) => [
      v.id,
      w,
    ]);
    const walked = [...walkWeights(g, 'P', hops, startTest as never)].map(([v, w]) => [v.id, w]);

    expect(dense.length).toBeGreaterThan(0);
    expect(dense).toEqual(walked);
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
});
