/*
 * Item 3701: `V().outE|inE(L).values(k).groupCount()` and `….groupCount().by(k)` scan the EDGE STORE
 * (`E()[.hasLabel(L)]`), now that the owner ruled `groupCount()`'s key order unspecified (2026-12-09). Each edge has
 * exactly one tail and one head, so the walks count the same multiset of values; only the first-seen key order
 * differed, and that is no longer part of the answer. Census BEz2 `inE().values(w).groupCount()` 455 -> 48 ms.
 *
 * A ONE-label `outE` is NOT taken: the start-adjacency rung answers it faster than the edge scan (measured).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { toArray, vertexEdgeScanAsEdgeScan } from '../../executor/index.js';
import { V, groupCount, identity, inE, outE, sum, traversal, values } from '../../index.js';

const wOf = (e: number): unknown => {
  if (e % 5 === 0) {
    return null;
  }

  return e % 4 === 0 ? `s${e % 3}` : e % 6;
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 12; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: {} });
  }

  for (let e = 0; e < 40; e += 1) {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${e % 12}`)!,
      to: g.getVertexById(`v${(e * 5 + 3) % 12}`)!,
      labels: [e % 3 === 0 ? 'F' : 'E'],
      // a missing key on some edges, a null on others, mixed types
      properties: e % 7 === 0 ? {} : { w: wOf(e) },
    });
  }

  return g;
};

// Key order is unspecified: compare the Map's entries SORTED, in the test.
const bag = (rows: unknown[]): string =>
  JSON.stringify(
    rows.map((m) =>
      [...(m as Map<unknown, number>)]
        .map(([k, n]) => [JSON.stringify(k), n] as const)
        .toSorted(([x], [y]) => x.localeCompare(y)),
    ),
  );

describe('an edge-hop groupCount scans the edge store (item 3701)', () => {
  const g = build();
  const ADMITTED = [
    ['inE().values(w)', () => [inE(), values('w'), groupCount()]],
    ['inE(E).values(w)', () => [inE('E'), values('w'), groupCount()]],
    ['outE().values(w)', () => [outE(), values('w'), groupCount()]],
    ['inE().groupCount().by(w)', () => [inE(), groupCount().by('w')]],
    ['inE(F).groupCount().by(w)', () => [inE('F'), groupCount().by('w')]],
  ] as const;

  for (const [name, tail] of ADMITTED) {
    test(`${name}: rewritten to an edge scan, and the same counts`, () => {
      const plan = traversal(V(), ...(tail() as never[]));

      expect(vertexEdgeScanAsEdgeScan(plan).steps[0].kind).toBe('E');
      expect(bag(toArray(plan, g))).toBe(
        bag(toArray(traversal(V(), identity(), ...(tail() as never[])), g)),
      );
    });
  }

  const REFUSED = [
    ['a one-label outE (its own rung is faster)', () => [outE('E'), values('w'), groupCount()]],
    ['a by over a traversal', () => [inE(), groupCount().by(traversal(values('w'), identity()))]],
    ['a step after', () => [inE(), values('w'), groupCount(), identity()]],
    ['a step after the by form', () => [inE(), groupCount().by('w'), identity()]],
    ['two value keys', () => [inE(), values('w', 'z'), groupCount()]],
  ] as const;

  for (const [name, tail] of REFUSED) {
    test(`refused: ${name}`, () => {
      const plan = traversal(V(), ...(tail() as never[]));

      expect(vertexEdgeScanAsEdgeScan(plan)).toBe(plan);
    });
  }

  test('the sum tail item 3060 admitted is unchanged: a one-label outE still takes the edge scan for it', () => {
    const sumPlan = traversal(V(), outE('E'), values('w'), sum());

    expect(vertexEdgeScanAsEdgeScan(sumPlan).steps[0].kind).toBe('E');
  });
});
