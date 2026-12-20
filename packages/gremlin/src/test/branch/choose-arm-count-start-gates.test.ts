/**
 * Item 3384: `chooseArmCount` (item 3258) takes vertex GATES on the starts, on its zero-hop path (the starts themselves,
 * each once) and its walked paths (`denseWeights` / `walkWeights`), and declines when an index can seek one. ORACLE: an
 * `identity()` between the head and the gates, which ends the gate parse, so the rung declines and `chooseStep` runs per
 * traverser.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { chooseArmCount } from '../../executor/branch/choose-arm-count.js';
import { denseWeights } from '../../executor/routes/dense-weights.js';
import {
  V,
  choose,
  constant,
  count,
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
  chooseArmCount(plan, graph, denseWeights);

const GATES: [string, () => unknown[]][] = [
  ['has(k, lt(3))', () => [has('k', lt(3))]],
  ['hasNot(k)', () => [hasNot('k')]],
  ['hasLabel(R)', () => [hasLabel('R')]],
  ['hasKey(k).has(n, lt(30))', () => [hasKey('k'), has('n', lt(30))]],
  ['not(has(k, lt(3)))', () => [not(t(has('k', lt(3))))]],
];

const TAILS: [string, () => unknown[]][] = [
  [
    'choose(has(k), out(), in()).count()',
    () => [choose(t(has('k')), t(out('E')), t(in_('E'))), count()],
  ],
  [
    'out().choose(has(k), out(), in()).count()',
    () => [out('E'), choose(t(has('k')), t(out('E')), t(in_('E'))), count()],
  ],
  [
    'out().out().choose(hasNot(k), constant(1), values(k)).count()',
    () => [out('E'), out('E'), choose(t(hasNot('k')), t(constant(1)), t(values('k'))), count()],
  ],
  [
    'in().choose(has(k, lt(4)), out()).count()',
    () => [in_('E'), choose(t(has('k', lt(4))), t(out('E'))), count()],
  ],
];

describe('start gates in chooseArmCount (item 3384)', () => {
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

    const plan = t(
      V(),
      has('k', lt(3)),
      out(),
      choose(t(has('k')), t(out('E')), t(in_('E'))),
      count(),
    );
    const oracle = t(
      V(),
      identity(),
      has('k', lt(3)),
      out(),
      choose(t(has('k')), t(out('E')), t(in_('E'))),
      count(),
    );

    expect(denseWeights(mixed, undefined, [{ kind: 'out', labels: [] }])).toBeUndefined();
    expect(route(plan, mixed)).toEqual(toArray(oracle, mixed));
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
