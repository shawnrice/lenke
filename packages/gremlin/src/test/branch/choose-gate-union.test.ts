/**
 * Item 3371: `choose(<key gate>, A[, B])` before a global reducer is normalized to `union(<gate>.A, <complement>.B)`.
 * ORACLE: the test written as `has(k).identity()` (two steps, refused), so the generic `choose` runs.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeChooseGateAsUnion } from '../../executor/branch/choose-gate-union.js';
import {
  V,
  as_,
  both,
  choose,
  constant,
  count,
  has,
  hasLabel,
  hasNot,
  identity,
  in_,
  lt,
  max,
  mean,
  min,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const n = 36;

  for (let i = 0; i < n; i += 1) {
    const properties: Record<string, unknown> = { n: i * 3 - 20 };

    if (i % 4 !== 1) {
      properties.k = i % 5;
    }

    if (i % 9 === 4) {
      properties.n = null;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < n; i += 1) {
    if (i % 7 === 6) {
      continue;
    }

    for (let j = 0; j <= i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${j === 2 && i % 5 === 0 ? i : (i * 7 + j * 11 + 3) % n}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const t = traversal;
const g = build();
const settle = (plan: ReturnType<typeof t>): string => {
  try {
    return JSON.stringify(toArray(plan, g));
  } catch (error) {
    return String(error);
  }
};

type Arms = [string, () => unknown[], (() => unknown[]) | undefined];

const ARMS: Arms[] = [
  ['out / in', () => [out('E')], () => [in_('E')]],
  ['both / out', () => [both('E')], () => [out('E')]],
  ['out / (pass through)', () => [out('E')], undefined],
  ['in.out / constant-free out', () => [in_('E'), out('E')], () => [out('E')]],
];

const TAILS: [string, () => unknown[]][] = [
  ['values(n).sum()', () => [values('n'), sum()]],
  ['values(n).max()', () => [values('n'), max()]],
  ['values(n).min()', () => [values('n'), min()]],
  ['values(n).mean()', () => [values('n'), mean()]],
  ['count()', () => [count()]],
];

describe('choose(<key gate>, A, B) before a reducer is a union (item 3371)', () => {
  for (const [testName, gate, oracleGate] of [
    ['has(k)', () => [has('k')], () => [has('k'), identity()]],
    ['hasNot(k)', () => [hasNot('k')], () => [hasNot('k'), identity()]],
  ] as const) {
    for (const [armName, a, b] of ARMS) {
      for (const [tailName, tail] of TAILS) {
        test(`hasLabel(Q).choose(${testName}, ${armName}).${tailName}`, () => {
          const mk = (test: () => unknown[]) =>
            t(
              V(),
              hasLabel('Q'),
              b === undefined
                ? choose(t(...(test() as never[])), t(...(a() as never[])))
                : choose(t(...(test() as never[])), t(...(a() as never[])), t(...(b() as never[]))),
              ...(tail() as never[]),
            );
          const plan = mk(gate);
          const oracle = mk(oracleGate);

          expect(normalizeChooseGateAsUnion(plan).steps.some((s) => s.kind === 'union')).toBe(true);
          expect(normalizeChooseGateAsUnion(oracle)).toBe(oracle);
          expect(settle(plan)).toBe(settle(oracle));
        });
      }
    }
  }

  test('declined: a has(k, pred) test (no gate complement), value arms (chooseArmSum), a row tail, a tag', () => {
    for (const [i, plan] of [
      t(V(), choose(t(has('k', lt(3))), t(out('E')), t(in_('E'))), values('n'), sum()),
      t(V(), choose(t(has('k')), t(values('n')), t(constant(0))), sum()),
      t(V(), choose(t(has('k')), t(out('E')), t(in_('E'))), values('n')),
      // A BARE non-reducer last step: a row tail, where the union's emission order would be visible.
      t(V(), choose(t(has('k')), t(out('E')), t(in_('E'))), identity()),
      t(V(), as_('a'), choose(t(has('k')), t(out('E')), t(in_('E'))), values('n'), sum()),
    ].entries()) {
      expect(`${i} ${normalizeChooseGateAsUnion(plan) === plan}`).toBe(`${i} true`);
    }
  });

  test('item 3495: under a bare count, an arm that is NOT a hop keeps the choose for chooseArmCount', () => {
    // Taking it starved item 3258's `chooseArmCount`: census U15 went from 34 ms to 3.2 s.
    for (const [i, plan] of [
      t(V(), out('E'), choose(t(has('k')), t(out('E')), t(constant(0))), count()),
      t(V(), out('E'), choose(t(has('k')), t(constant(0)), t(out('E'))), count()),
    ].entries()) {
      expect(`${i} ${normalizeChooseGateAsUnion(plan) === plan}`).toBe(`${i} true`);
    }

    // Every arm a hop, a hop with no else (the complement passes through), or a non-hop arm under any OTHER tail:
    // still a union.
    for (const [i, plan] of [
      t(V(), out('E'), choose(t(has('k')), t(out('E')), t(in_('E'))), count()),
      t(V(), out('E'), choose(t(has('k')), t(out('E'))), count()),
      t(V(), out('E'), choose(t(hasNot('k')), t(out('E')), t(constant(1))), values('n'), sum()),
    ].entries()) {
      expect(`${i} ${normalizeChooseGateAsUnion(plan).steps.some((s) => s.kind === 'union')}`).toBe(
        `${i} true`,
      );
    }
  });
});
