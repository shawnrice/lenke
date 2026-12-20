/**
 * Item 3385: item 3292's `gatedWalkCount` takes vertex GATES on the starts, as the initial weights' test, and declines
 * when an index can seek one. ORACLE: an `identity()` between the head and the gates, which ends the gate parse, so
 * the rung declines and the generic per-traverser path runs. Item 3371 rewrites `choose(<key gate>, <hop>, <hop>)`
 * before a count into a `union` whose branches are these chains, so that spelling is covered end to end too.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { denseWeights } from '../../executor/routes/dense-weights.js';
import { gatedWalkCount } from '../../executor/routes/gated-walk-count.js';
import {
  V,
  choose,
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
  gatedWalkCount(plan, graph, denseWeights);

const GATES: [string, () => unknown[]][] = [
  ['has(k, lt(3))', () => [has('k', lt(3))]],
  ['hasNot(k)', () => [hasNot('k')]],
  ['hasLabel(R)', () => [hasLabel('R')]],
  ['hasKey(k).has(n, lt(30))', () => [hasKey('k'), has('n', lt(30))]],
  ['not(has(k, lt(3)))', () => [not(t(has('k', lt(3))))]],
];

const TAILS: [string, () => unknown[]][] = [
  ['out().has(k).out().count()', () => [out('E'), has('k'), out('E'), count()]],
  ['out().hasNot(k).in().count()', () => [out('E'), hasNot('k'), in_('E'), count()]],
  [
    'in().has(k, lt(4)).out().hasLabel(P).count()',
    () => [in_('E'), has('k', lt(4)), out('E'), hasLabel('P'), count()],
  ],
];

describe('start gates in the gated walk count (item 3385)', () => {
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

  test('end to end: a start-gated choose over hop arms (item 3371 makes it a union of these chains)', () => {
    for (const gates of GATES.map(([, x]) => x)) {
      const plan = t(
        V(),
        hasLabel('P'),
        ...(gates() as never[]),
        out('E'),
        choose(t(has('k')), t(out('E')), t(in_('E'))),
        count(),
      );
      const oracle = t(
        V(),
        hasLabel('P'),
        identity(),
        ...(gates() as never[]),
        out('E'),
        choose(t(has('k')), t(out('E')), t(in_('E'))),
        count(),
      );

      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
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
});
