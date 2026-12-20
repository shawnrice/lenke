/**
 * Item 3374: `walkCountReduce` takes vertex GATES on the START (between the head and the first hop), applied to the
 * initial walk weights, and declines when an index can seek a start gate (item 3340's rule). ORACLE: an `identity()`
 * between the head and the gates, which ends the gate parse so the rung declines and the generic path runs.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { walkCountReduce } from '../../executor/aggregate/walk-count-reduce.js';
import {
  V,
  count,
  eq,
  has,
  hasKey,
  hasLabel,
  hasNot,
  identity,
  lt,
  max,
  mean,
  min,
  not,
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

    g.addVertex({
      id: `v${i}`,
      labels: LABELS[i % 3],
      properties,
    });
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
        properties: { w: (i + j) % 6 },
      });
    }
  }

  return g;
};

const t = traversal;
const g = build();

type Gates = () => unknown[];

const GATES: [string, Gates][] = [
  ['has(k, lt(3))', () => [has('k', lt(3))]],
  ['hasNot(k)', () => [hasNot('k')]],
  ['hasLabel(R)', () => [hasLabel('R')]],
  ['hasKey(k).has(n, lt(40))', () => [hasKey('k'), has('n', lt(40))]],
  ['not(has(k, lt(3)))', () => [not(t(has('k', lt(3))))]],
];

const TAILS: [string, () => unknown[]][] = [
  ['out().values(n).sum()', () => [out('E'), values('n'), sum()]],
  ['out().out().values(n).max()', () => [out('E'), out('E'), values('n'), max()]],
  ['out().values(n).min()', () => [out('E'), values('n'), min()]],
  ['out().values(n).mean()', () => [out('E'), values('n'), mean()]],
  ['out().has(k).count() (the filtered count)', () => [out('E'), has('k'), count()]],
  ['outE().values(w).sum() (the edge tail)', () => [out('E'), outE('E'), values('w'), sum()]],
];

describe('start gates in the walk-count folds (item 3374)', () => {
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

          expect(walkCountReduce(oracle, g)).toBeUndefined();
          expect(JSON.stringify(toArray(plan, g))).toBe(JSON.stringify(toArray(oracle, g)));
        });
      }
    }
  }

  test('the route pin: the rung takes a start-gated chain, and the gate is not vacuous', () => {
    const gated = t(V(), hasLabel('P'), has('k', lt(3)), out('E'), values('n'), sum());
    const ungated = t(V(), hasLabel('P'), out('E'), values('n'), sum());

    expect(walkCountReduce(gated, g)).toBeDefined();
    expect(walkCountReduce(gated, g)).not.toEqual(walkCountReduce(ungated, g));
  });

  test('a zero-hop edge tail from a labelled start takes the gates too', () => {
    const plan = t(V(), hasLabel('Q'), has('k', lt(5)), outE('E'), values('w'), sum());
    const oracle = t(
      V(),
      hasLabel('Q'),
      identity(),
      has('k', lt(5)),
      outE('E'),
      values('w'),
      sum(),
    );

    expect(walkCountReduce(plan, g)).toBeDefined();
    expect(JSON.stringify(toArray(plan, g))).toBe(JSON.stringify(toArray(oracle, g)));
  });

  test('an INDEXED start gate declines (the generic path seeks it, item 3340)', () => {
    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });

    const plan = t(V(), has('k', eq(3)), out('E'), values('n'), sum());

    expect(walkCountReduce(plan, indexed)).toBeUndefined();
    expect(walkCountReduce(plan, g)).toBeDefined();
    expect(JSON.stringify(toArray(plan, indexed))).toBe(JSON.stringify(toArray(plan, g)));
  });
});
