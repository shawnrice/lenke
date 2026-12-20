/**
 * Item 3060 — `V().outE(L)` / `V().inE(L)` under an order-blind tail is rewritten to `E().hasLabel(L)`: the same edges
 * once each, in another order. `V().outE(E).values(w).groupCount()` read 316 ms against the edge scan's 77 at 200,000
 * vertices. The ORACLE puts an `identity()` after the hop, which the rewrite refuses. Outcomes are compared order-free
 * (a `groupCount` map as sorted entries), and a RAISE as a raise. The fixture has self-loops, parallel edges, two edge
 * types, and an edge property `w` that is an integer, missing, null, or a string.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  bothE,
  count,
  effectivePlan,
  fold,
  groupCount,
  gt,
  has,
  identity,
  inE,
  limit,
  max,
  mean,
  neq,
  outE,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (stringW: boolean): Graph => {
  const g = new Graph();
  const M = 20;

  for (let i = 0; i < M; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { k: i % 3 } });
  }

  let e = 0;
  const edge = (from: number, to: number, label: string): void => {
    const properties: Record<string, unknown> = {};

    if (e % 7 === 3) {
      properties.w = null;
    } else if (e % 7 !== 5) {
      properties.w = stringW && e === 8 ? 'x' : e % 4;
    }

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: [label],
      properties,
    });
    e += 1;
  };

  for (let i = 0; i < M; i += 1) {
    edge(i, (i * 3 + 1) % M, 'E');
    edge(i, (i * 7 + 2) % M, i % 3 === 0 ? 'F' : 'E');
  }

  edge(4, 4, 'E');
  edge(2, 5, 'E');
  edge(2, 5, 'E');

  return g;
};

const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x instanceof Map ? [...x].map(([a, b]) => [JSON.stringify(a), b]).sort() : x,
  );

const outcome = (t: ReturnType<typeof traversal>, g: Graph): string => {
  try {
    return canon(toArray(t, g));
  } catch (error) {
    return `RAISE ${String(error)}`;
  }
};

describe('V().outE(L) / inE(L) under an order-blind tail is the edge scan (item 3060)', () => {
  const tails = [
    ['values(w).sum()', () => [values('w'), sum()]],
    ['values(w).mean()', () => [values('w'), mean()]],
    // Declined tails, compared all the same (they must not move either).
    ['values(w).max()', () => [values('w'), max()]],
    ['values(w).groupCount()', () => [values('w'), groupCount()]],
    ['has(w,neq(2)).values(w).sum()', () => [has('w', neq(2)), values('w'), sum()]],
  ] as const;

  for (const stringW of [false, true]) {
    const g = build(stringW);

    for (const [hn, hop] of [
      ['outE(E)', () => outE('E')],
      ['inE(E)', () => inE('E')],
      ['outE()', () => outE()],
      ['inE(F)', () => inE('F')],
    ] as const) {
      for (const [tn, tail] of tails) {
        test(`[${stringW ? 'string w' : 'numbers'}] V().${hn}.${tn}`, () => {
          expect(outcome(traversal(V(), hop(), ...tail()), g)).toBe(
            outcome(traversal(V(), hop(), identity(), ...tail()), g),
          );
        });
      }
    }
  }

  test('the plan: rewritten only under an order-blind tail', () => {
    const g = build(false);
    const head = (t: ReturnType<typeof traversal>): string[] =>
      effectivePlan(t, g, false)
        .steps.slice(0, 2)
        .map((s) => s.kind);

    expect(head(traversal(V(), outE('E'), values('w'), sum()))).toEqual(['E', 'hasLabel']);
    expect(head(traversal(V(), inE(), values('w'), mean()))[0]).toBe('E');
    // Narrowed (see the rewrite): a groupCount's key order is pinned elsewhere, a filter before the reducer has its own
    // rung, and min / max are not admitted.
    expect(head(traversal(V(), outE('E'), values('w'), groupCount()))).toEqual(['V', 'outE']);
    expect(head(traversal(V(), outE('E'), has('w', gt(0)), values('w'), sum()))).toEqual([
      'V',
      'outE',
    ]);
    expect(head(traversal(V(), outE('E'), values('w'), max()))).toEqual(['V', 'outE']);
    // An ORDER-SENSITIVE tail keeps the vertex walk: a fold is a list, a limit picks the first k.
    expect(head(traversal(V(), outE('E'), values('w'), fold()))).toEqual(['V', 'outE']);
    expect(head(traversal(V(), outE('E'), limit(3), count()))).toEqual(['V', 'outE']);
    // bothE visits each edge twice; V(ids) is a subset.
    expect(head(traversal(V(), bothE('E'), values('w'), sum()))).toEqual(['V', 'bothE']);
    expect(head(traversal(V('v1'), outE('E'), values('w'), sum()))).toEqual(['V', 'outE']);
  });
});
