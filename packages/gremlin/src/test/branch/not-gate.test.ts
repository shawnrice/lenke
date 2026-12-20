/**
 * Item 3372: `not(<vertex gate chain>)` is a gate (`vertexGateOf`), and `dispatch.ts` evaluates it on a vertex without
 * running a sub-plan per traverser. ORACLE: an `identity()` inside the `not`, which is not a gate, so the generic `not`
 * runs its sub-plan per traverser.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { vertexGateOf } from '../../executor/aggregate/walk-count-reduce.js';
import {
  E,
  V,
  count,
  dedupe,
  has,
  hasKey,
  hasLabel,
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
  where,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const n = 40;

  for (let i = 0; i < n; i += 1) {
    const properties: Record<string, unknown> = { n: i * 3 - 30 };

    if (i % 4 !== 1) {
      properties.k = i % 6;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < n; i += 1) {
    if (i % 8 === 7) {
      continue;
    }

    for (let j = 0; j <= i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${j === 2 && i % 5 === 0 ? i : (i * 7 + j * 11 + 3) % n}`)!,
        labels: ['E'],
        properties: i % 2 === 0 ? { k: i % 4 } : {},
      });
    }
  }

  return g;
};

const g = build();
const t = traversal;

/** `not` of the gate chain, or (oracle) of the chain with an `identity()` appended. */
const NOT = (oracle: boolean, ...gates: unknown[]) =>
  not(t(...(gates as never[]), ...(oracle ? [identity()] : [])));

const SHAPES: [string, (o: boolean) => ReturnType<typeof t>][] = [
  ['V().not(has(k, lt(3))).count()', (o) => t(V(), NOT(o, has('k', lt(3))), count())],
  ['V().not(hasLabel(Q)).values(n)', (o) => t(V(), NOT(o, hasLabel('Q')), values('n'))],
  [
    'out().not(hasLabel(Q)).values(n).sum()',
    (o) => t(V(), hasLabel('Q'), out('E'), NOT(o, hasLabel('Q')), values('n'), sum()),
  ],
  [
    'out().not(hasKey(k)).values(n).max()',
    (o) => t(V(), out('E'), NOT(o, hasKey('k')), values('n'), max()),
  ],
  [
    'out().not(has(k, lt(3))).in().dedup().count()',
    (o) => t(V(), out('E'), NOT(o, has('k', lt(3))), in_('E'), dedupe(), count()),
  ],
  [
    'where(out().out().not(has(k))).count()',
    (o) => t(V(), where(t(out('E'), out('E'), NOT(o, has('k')))), count()),
  ],
  [
    'not(hasLabel(Q).has(k, lt(3))) (a two-gate chain)',
    (o) => t(V(), NOT(o, hasLabel('Q'), has('k', lt(3))), values('n'), sum()),
  ],
  ['not(not(has(k))) (nested)', (o) => t(V(), not(t(NOT(o, has('k')))), count())],
  // A SCALAR stream: `has` on a number yields nothing, so `not` keeps every value; a gate there would read `properties`
  // of a number. `dispatch` must fall back to the sub-plan.
  ['values(n).not(has(k)).count()', (o) => t(V(), values('n'), NOT(o, has('k')), count())],
  // An EDGE stream: `dispatch` falls back to the sub-plan for a non-vertex.
  ['E().not(has(k, lt(2))).count()', (o) => t(E(), NOT(o, has('k', lt(2))), count())],
];

describe('not(<vertex gates>) as a gate (item 3372)', () => {
  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(JSON.stringify(toArray(mk(false), g))).toBe(JSON.stringify(toArray(mk(true), g)));
    });
  }

  test('the gate pin: not(<gates>) is a gate and negates; not(<non-gate>) is not', () => {
    const v0 = g.getVertexById('v0')!; // Q, k = 0
    const v1 = g.getVertexById('v1')!; // P, no k
    const notQ = vertexGateOf(not(t(hasLabel('Q')))({ steps: [] } as never).steps[0]);

    expect(notQ).toBeDefined();
    expect(`${notQ!(v0)} ${notQ!(v1)}`).toBe('false true');
    expect(
      vertexGateOf(not(t(hasLabel('Q'), identity()))({ steps: [] } as never).steps[0]),
    ).toBeUndefined();
    // Item 3481: `not(<hop>.<gates>)` IS a gate now (a vertex with no such neighbour); a hop followed by a non-gate is
    // still not one.
    expect(
      vertexGateOf(not(t(out('E'), identity()))({ steps: [] } as never).steps[0]),
    ).toBeUndefined();

    const noOut = vertexGateOf(not(t(out('E')))({ steps: [] } as never).steps[0]);

    expect(noOut).toBeDefined();

    for (const v of [v0, v1]) {
      expect(noOut!(v)).toBe((v.adjFrom?.get('E')?.size ?? 0) === 0);
    }
  });

  test('not vacuous: the filter filters (some vertices pass, some do not)', () => {
    const [all] = toArray(t(V(), count()), g) as number[];
    const [kept] = toArray(t(V(), not(t(has('k', lt(3)))), count()), g) as number[];

    expect(kept > 0 && kept < all).toBe(true);
  });
});
