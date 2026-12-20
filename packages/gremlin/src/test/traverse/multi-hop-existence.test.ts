/**
 * Item 3359: a `where` / `not` sub-plan of two hops or more with vertex gates is a per-vertex EXISTENCE test from a
 * backward pass over the CSR (`multiHopExistenceSlots`). ORACLE: the same sub-plan with an `identity()` after its first
 * hop, which is not a gate, so the shape declines and the generic per-traverser `where` runs.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { multiHopExistenceSlots } from '../../executor/traverse/multi-hop-existence.js';
import {
  V,
  both,
  count,
  gt,
  has,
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
  where,
} from '../../index.js';

const build = (twoType: boolean): Graph => {
  const g = new Graph();
  const n = 40;

  for (let i = 0; i < n; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i } : { k: i % 5, n: i },
    });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
    e += 1;
  };

  // Every fifth vertex is a dead end; the rest have one or two out-edges, some self-loops, a second type F.
  for (let i = 0; i < n; i += 1) {
    if (i % 5 !== 4) {
      edge(i, (i * 7 + 3) % n, ['E']);

      if (i % 2 === 0) {
        edge(i, i % 6 === 0 ? i : (i * 3 + 11) % n, [i % 4 === 0 ? 'F' : 'E']);
      }
    }
  }

  if (twoType) {
    edge(1, 2, ['E', 'F']);
  }

  return g;
};

// Each chain is [name, fused sub-plan steps, oracle sub-plan steps (identity after the first hop)].
const CHAINS = [
  [
    'out.out.has(k, 3)',
    () => [out('E'), out('E'), has('k', 3)],
    () => [out('E'), identity(), out('E'), has('k', 3)],
  ],
  [
    'out.in.hasLabel(Q)',
    () => [out('E'), in_('E'), hasLabel('Q')],
    () => [out('E'), identity(), in_('E'), hasLabel('Q')],
  ],
  [
    'both.has(n, gt(10)).out',
    () => [both('E'), has('n', gt(10)), out()],
    () => [both('E'), identity(), has('n', gt(10)), out()],
  ],
  [
    'out.out.out (no gate)',
    () => [out('E'), out('E'), out('E')],
    () => [out('E'), identity(), out('E'), out('E')],
  ],
  [
    'out(E,F).hasNot(k).out(F)',
    () => [out('E', 'F'), hasNot('k'), out('F')],
    () => [out('E', 'F'), identity(), hasNot('k'), out('F')],
  ],
  [
    'in.has(k, lt(2)).in.has(k, lt(2))',
    () => [in_('E'), has('k', lt(2)), in_('E'), has('k', lt(2))],
    () => [in_('E'), identity(), has('k', lt(2)), in_('E'), has('k', lt(2))],
  ],
] as const;

describe('multi-hop existence sub-plans (item 3359)', () => {
  for (const twoType of [false, true]) {
    const g = build(twoType);

    for (const [name, fused, oracle] of CHAINS) {
      test(`${twoType ? '(two-type edge) ' : ''}${name}: where / not, with and without a start label and a hop before`, () => {
        // The route pin: the fused sub-plan takes the backward pass, the oracle declines it.
        expect(multiHopExistenceSlots(traversal(...fused()), g)).toBeDefined();
        expect(multiHopExistenceSlots(traversal(...oracle()), g)).toBeUndefined();

        for (const head of [() => [V()], () => [V(), hasLabel('Q')], () => [V(), out('E')]]) {
          for (const wrap of [where, not]) {
            const got = toArray(traversal(...head(), wrap(traversal(...fused())), count()), g);
            const want = toArray(traversal(...head(), wrap(traversal(...oracle())), count()), g);

            expect(got).toEqual(want);
          }

          const rows = toArray(traversal(...head(), where(traversal(...fused())), values('n')), g);
          const oracleRows = toArray(
            traversal(...head(), where(traversal(...oracle())), values('n')),
            g,
          );

          expect([...rows].sort()).toEqual([...oracleRows].sort());
        }
      });
    }
  }

  test('not vacuous: each chain passes some vertices and fails others', () => {
    const g = build(false);

    for (const [name, fused] of CHAINS) {
      const [passing] = toArray(
        traversal(V(), where(traversal(...fused())), count()),
        g,
      ) as number[];

      expect(`${name} ${passing > 0 && passing < 40}`).toBe(`${name} true`);
    }
  });

  test('declined: one hop (the existing rungs), a non-gate step, a leading gate', () => {
    const g = build(false);

    for (const [i, plan] of [
      traversal(out('E'), has('k', 3)),
      traversal(out('E'), values('n'), out('E')),
      traversal(has('k', 3), out('E'), out('E')),
    ].entries()) {
      expect(`${i} ${multiHopExistenceSlots(plan, g) === undefined}`).toBe(`${i} true`);
    }
  });
});
