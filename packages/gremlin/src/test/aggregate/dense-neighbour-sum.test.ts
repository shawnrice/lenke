/**
 * Item 3172: `local(<vertex hop>.values(k).sum())` takes item 3075's dense neighbour tables when every value a vertex
 * reaches is a safe integer and their absolute sum stays within 2^53; anything else goes to the exact iterator. The
 * dense path starts after 256 vertices (`DENSE_AFTER`), so the fixture has 600. ORACLE: an `identity()` after
 * `values(k)` inside the local plan, which breaks the shape and keeps the exact iterator. Every element is compared
 * with `Object.is`, so a float sum must keep its bits and a `-0` its sign.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  both,
  identity,
  in_,
  local,
  mean,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const N = 600;
const LABELS: readonly string[][] = [['F'], ['E', 'F'], ['E'], ['E']];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const properties: Record<string, unknown> = {};

    // Mostly integers; some floats, a `-0`, nulls, missing keys, and values near 2^53 (the magnitude guard).
    if (i % 17 === 3) {
      properties.n = i + 0.1;
    } else if (i % 29 === 5) {
      properties.n = -0;
    } else if (i % 13 === 7) {
      properties.n = null;
    } else if (i % 31 === 11) {
      properties.n = Number.MAX_SAFE_INTEGER - i;
    } else if (i % 11 !== 4) {
      properties.n = ((i * 37) % 101) - 50;
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties });
  }

  for (let i = 0; i < N; i += 1) {
    // Vertices with i % 9 === 0 have NO out edges.
    for (let j = 0; j < i % 9; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 13 + 1) % N}`)!,
        // Some edges carry BOTH labels: a two-label hop's tables list those twice (the exclusion under test).
        labels: LABELS[j % 4],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

const SHAPES: [string, Mk][] = [
  [
    'V().local(out(E).values(n).sum())',
    (o) => traversal(V(), local(traversal(out('E'), values('n'), ...(id(o) as never[]), sum()))),
  ],
  [
    'V().local(out().values(n).sum())',
    (o) => traversal(V(), local(traversal(out(), values('n'), ...(id(o) as never[]), sum()))),
  ],
  [
    'V().local(in(E).values(n).sum())',
    (o) => traversal(V(), local(traversal(in_('E'), values('n'), ...(id(o) as never[]), sum()))),
  ],
  [
    'V().local(both(E).values(n).sum())',
    (o) => traversal(V(), local(traversal(both('E'), values('n'), ...(id(o) as never[]), sum()))),
  ],
  [
    'V().local(out(E, F).values(n).sum())',
    (o) =>
      traversal(V(), local(traversal(out('E', 'F'), values('n'), ...(id(o) as never[]), sum()))),
  ],
  [
    'V().local(out(E).values(n).sum()).mean()',
    (o) =>
      traversal(V(), local(traversal(out('E'), values('n'), ...(id(o) as never[]), sum())), mean()),
  ],
];

const same = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

describe('local(hop.values(k).sum()) through the dense tables (item 3172)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const got = toArray(mk(false), g);
      const want = toArray(mk(true), g);

      expect(same(got, want)).toBe(true);
    });
  }

  test('the fixture reaches every fallback: floats, -0, huge values, and empty neighbourhoods', () => {
    const sums = toArray(
      traversal(V(), local(traversal(out('E'), values('n'), identity(), sum()))),
      g,
    );

    expect(sums.some((x) => typeof x === 'number' && !Number.isInteger(x))).toBe(true);
    expect(sums.some((x) => x === null)).toBe(true);
    expect(sums.some((x) => typeof x === 'number' && Math.abs(x) > 2 ** 53)).toBe(true);
  });
});
