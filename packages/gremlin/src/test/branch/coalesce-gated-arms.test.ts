/**
 * Item 3378: `coalesceHopReduce` takes vertex GATES after an arm's hop (`coalesce(out().has(k, 3), in())`) and a bare
 * `count()` tail. A gated arm has output only when one of its far vertices PASSES, so a start whose out-neighbours all
 * fail falls through to the next arm. ORACLE: an `identity()` before the `coalesce`, which the rung does not read, so
 * it declines and the generic path runs.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { coalesceHopReduce } from '../../executor/branch/coalesce-hop-reduce.js';
import {
  V,
  both,
  coalesce,
  count,
  has,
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
  const n = 48;

  for (let i = 0; i < n; i += 1) {
    const properties: Record<string, unknown> = { n: i * 3 - 20 };

    if (i % 5 !== 2) {
      properties.k = i % 6;
    }

    g.addVertex({ id: `v${i}`, labels: LABELS[i % 3], properties });
  }

  for (let i = 0; i < n; i += 1) {
    if (i % 7 === 6) {
      continue;
    }

    for (let j = 0; j <= i % 3; j += 1) {
      // A self-loop now and then, which `both()` emits twice.
      const to = j === 2 && i % 4 === 0 ? i : (i * 7 + j * 11 + 3) % n;

      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const t = traversal;
const g = build();

const ARMS: [string, () => unknown[]][] = [
  ['out().has(k, 3), in()', () => [t(out('E'), has('k', 3)), t(in_('E'))]],
  ['out(), in().has(k, lt(3))', () => [t(out('E')), t(in_('E'), has('k', lt(3)))]],
  [
    'out().hasNot(k), both().has(k, lt(2)).hasLabel(P)',
    () => [t(out('E'), hasNot('k')), t(both('E'), has('k', lt(2)), hasLabel('P'))],
  ],
  [
    'out().not(has(k, lt(4))), in().hasLabel(Q), both()',
    () => [t(out('E'), not(t(has('k', lt(4))))), t(in_('E'), hasLabel('Q')), t(both('E'))],
  ],
];

const TAILS: [string, () => unknown[]][] = [
  ['count()', () => [count()]],
  ['values(n).sum()', () => [values('n'), sum()]],
  ['values(n).max()', () => [values('n'), max()]],
];

describe('gated coalesce arms and a count tail (item 3378)', () => {
  for (const [head, headSteps] of [
    ['V()', () => [V()]],
    ['V().hasLabel(P)', () => [V(), hasLabel('P')]],
  ] as const) {
    for (const [armName, arms] of ARMS) {
      for (const [tailName, tail] of TAILS) {
        test(`${head}.coalesce(${armName}).${tailName}`, () => {
          const branch = coalesce(...(arms() as never[]));
          const plan = t(...(headSteps() as never[]), branch, ...(tail() as never[]));
          const oracle = t(
            ...(headSteps() as never[]),
            identity(),
            coalesce(...(arms() as never[])),
            ...(tail() as never[]),
          );

          // Warm the tables (item 3141's second-ask policy), then the rung must answer.
          coalesceHopReduce(plan, g);
          expect(coalesceHopReduce(plan, g)).toBeDefined();
          expect(coalesceHopReduce(oracle, g)).toBeUndefined();
          expect(toArray(plan, g)).toEqual(toArray(oracle, g));
        });
      }
    }
  }

  test('a start whose out-neighbours all FAIL the gate falls through to the next arm', () => {
    const gated = t(V(), coalesce(t(out('E'), has('k', 3)), t(in_('E'))), count());
    const plain = t(V(), coalesce(t(out('E')), t(in_('E'))), count());

    coalesceHopReduce(gated, g);
    coalesceHopReduce(plain, g);
    // Not vacuous: the gate changes the answer.
    expect(coalesceHopReduce(gated, g)).not.toEqual(coalesceHopReduce(plain, g));
    expect(coalesceHopReduce(gated, g)).toEqual(
      toArray(t(V(), identity(), coalesce(t(out('E'), has('k', 3)), t(in_('E'))), count()), g),
    );
  });

  test('declines: a non-gate step after the hop, a non-bare count, a keyed tail on count', () => {
    for (const plan of [
      t(V(), coalesce(t(out('E'), identity()), t(in_('E'))), count()),
      t(V(), coalesce(t(out('E'), out('E')), t(in_('E'))), count()),
      t(V(), coalesce(t(out('E')), t(in_('E'))), values('n'), count()),
      // `coalesce()` with no arms (the count tail reached `hops[0]` and threw before this was declined).
      t(V(), coalesce(), count()),
    ]) {
      coalesceHopReduce(plan, g);
      expect(coalesceHopReduce(plan, g)).toBeUndefined();
    }
  });
});
