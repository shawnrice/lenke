/**
 * Item 3184: (1) `where(outE|inE|bothE(T).has(…))` counts from an edge-filter existence test; (2)
 * `V()[filters].outE(T).has(…).outV().dedup().count()` (and `inE … inV`) folds to that `where`. ORACLES: an
 * `identity()` inside the `where` body (the generic sub-plan) and after the endpoint step (no fold). The fixture has a
 * MISSING and a NULL `w`, edges carrying TWO labels, self loops, and labelled starts.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  bothE,
  count,
  dedupe,
  gt,
  has,
  hasLabel,
  identity,
  inE,
  inV,
  normalizePlanForRun,
  not,
  otherV,
  outE,
  outV,
  toArray,
  traversal,
  where,
} from '../../index.js';

const LABELS: readonly string[][] = [['E', 'F'], ['E'], ['F'], ['E']];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      const properties: Record<string, unknown> = {};

      if (j === 1) {
        properties.w = null;
      } else if (j !== 2) {
        properties.w = (i + j) % 3;
      }

      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 7 === 0 ? `v${i}` : `v${(i * 7 + j * 11 + 3) % 40}`)!,
        // Two-label edges, and F-ONLY edges (so a two-label hop must read both buckets).
        labels: LABELS[(i + j) % 4],
        properties,
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

const WHERE_SHAPES: [string, Mk][] = [
  [
    'where(outE(E).has(w, 0)).count()',
    (o) => traversal(V(), where(traversal(outE('E'), has('w', 0), ...(id(o) as never[]))), count()),
  ],
  [
    'where(inE(E).has(w, gt(0))).count()',
    (o) =>
      traversal(V(), where(traversal(inE('E'), has('w', gt(0)), ...(id(o) as never[]))), count()),
  ],
  [
    'where(bothE().has(w, 1)).count()',
    (o) => traversal(V(), where(traversal(bothE(), has('w', 1), ...(id(o) as never[]))), count()),
  ],
  [
    'hasLabel(Q).not(outE(E, F).has(w, 2)).count()',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        not(traversal(outE('E', 'F'), has('w', 2), ...(id(o) as never[]))),
        count(),
      ),
  ],
];

const FOLD_SHAPES: [string, Mk][] = [
  [
    'outE(E).has(w, 0).outV().dedup().count()',
    (o) => traversal(V(), outE('E'), has('w', 0), outV(), ...(id(o) as never[]), dedupe(), count()),
  ],
  [
    'hasLabel(Q).inE(E).has(w, gt(0)).inV().dedup().count()',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        inE('E'),
        has('w', gt(0)),
        inV(),
        ...(id(o) as never[]),
        dedupe(),
        count(),
      ),
  ],
  [
    'outE().has(w, 1).has(w, gt(0)).outV().dedup().count()',
    (o) =>
      traversal(
        V(),
        outE(),
        has('w', 1),
        has('w', gt(0)),
        outV(),
        ...(id(o) as never[]),
        dedupe(),
        count(),
      ),
  ],
];

describe('edge-filter existence and the edge-source dedup fold (item 3184)', () => {
  const g = build();

  for (const [name, mk] of WHERE_SHAPES) {
    test(name, () => {
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }

  for (const [name, mk] of FOLD_SHAPES) {
    test(name, () => {
      expect(normalizePlanForRun(mk(false)).steps.some((s) => s.kind === 'dedupe')).toBe(false);
      expect(normalizePlanForRun(mk(true)).steps.some((s) => s.kind === 'dedupe')).toBe(true);
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }

  test('NOT folded: bothE … otherV, a mismatched endpoint, a dedup by', () => {
    for (const plan of [
      traversal(V(), bothE('E'), has('w', 0), otherV(), dedupe(), count()),
      traversal(V(), outE('E'), has('w', 0), inV(), dedupe(), count()),
      traversal(V(), outE('E'), has('w', 0), outV(), dedupe().by('n'), count()),
    ]) {
      expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'dedupe')).toBe(true);
    }
  });

  test('a two-label hop reads BOTH buckets: a start whose only passing edge is F-only', () => {
    const h = new Graph();

    for (const vid of ['a', 'b', 'c']) {
      h.addVertex({ id: vid, labels: ['P'], properties: {} });
    }

    h.addEdge({
      id: 'x',
      from: h.getVertexById('a')!,
      to: h.getVertexById('b')!,
      labels: ['E'],
      properties: { w: 1 },
    });
    h.addEdge({
      id: 'y',
      from: h.getVertexById('a')!,
      to: h.getVertexById('c')!,
      labels: ['F'],
      properties: { w: 2 },
    });

    expect(
      toArray(traversal(V(), where(traversal(outE('E', 'F'), has('w', 2))), count()), h),
    ).toEqual([1]);
  });
});
