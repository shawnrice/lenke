/**
 * Item 3389: item 3122 / 3378's zero-hop `coalesceHopReduce` takes vertex GATES on the starts and declines when an index
 * can seek one. ORACLE: an `identity()` between the head and the gates, which ends the gate parse, so the rung declines.
 * (Item 3068's `optionalFilteredCount` was changed the same way and REVERTED: its gated shape already read ~20 ms by
 * another route, so the change bought nothing.)
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { coalesceHopReduce } from '../../executor/branch/coalesce-hop-reduce.js';
import {
  V,
  coalesce,
  count,
  eq,
  has,
  hasKey,
  hasLabel,
  hasNot,
  identity,
  in_,
  lt,
  max,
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
// `coalesceHopReduce` builds its tables on the SECOND ask (item 3141), so ask once first.
const route = (plan: ReturnType<typeof traversal>, graph = g): unknown[] | undefined => {
  coalesceHopReduce(plan, graph);

  return coalesceHopReduce(plan, graph);
};

const GATES: [string, () => unknown[]][] = [
  ['has(k, lt(3))', () => [has('k', lt(3))]],
  ['hasNot(k)', () => [hasNot('k')]],
  ['hasLabel(R)', () => [hasLabel('R')]],
  ['hasKey(k).has(n, lt(30))', () => [hasKey('k'), has('n', lt(30))]],
  ['not(has(k, lt(3)))', () => [not(t(has('k', lt(3))))]],
];

const TAILS: [string, () => unknown[]][] = [
  [
    'coalesce(out(), in()).values(n).max()',
    () => [coalesce(t(out('E')), t(in_('E'))), values('n'), max()],
  ],
  [
    'coalesce(out().has(k, 3), in()).values(n).sum()',
    () => [coalesce(t(out('E'), has('k', 3)), t(in_('E'))), values('n'), sum()],
  ],
  [
    'coalesce(out().has(k, 3), in()).count()',
    () => [coalesce(t(out('E'), has('k', 3)), t(in_('E'))), count()],
  ],
];

describe('start gates in the zero-hop coalesce rung (item 3389)', () => {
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
      expect(toArray(plan, indexed)).toEqual(toArray(plan, g));
    }
  });
});
