// Item 3591: an unlabelled OUT-edge histogram (`V().outE(T).values(k).groupCount()`, or `groupCount().by(k)`) reads the
// type's cached flat edge array from the SECOND ask on a topology (item 2016's policy), in the bucket walk's exact order.
// ORACLE: the same traversal with an `identity()` after `outE`, which the rung does not admit, compared as the Map's
// ENTRIES IN ORDER (first-seen key order is observable). Each query runs FOUR times, so the first (bucket) ask, the build
// and the cached flat reads are all compared. The fixture has edges missing the key, a stored null, a second type, edges
// added out of source order, and an isolated vertex.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { flatHistogramsForTest } from '../../executor/aggregate/edge-key-group-count.js';
import { groupCount, identity, inE, outE, toArray, traversal, V, values } from '../../index.js';

const weightOf = (e: number): unknown => {
  if (e % 7 === 0) {
    return undefined;
  }

  return e % 11 === 4 ? null : (e * 5) % 6;
};

const g = new Graph();

for (let i = 0; i < 25; i += 1) {
  g.addVertex({ id: `v${i}`, labels: ['P'], properties: {} });
}

for (let e = 89; e >= 0; e -= 1) {
  const w = weightOf(e);

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${(e * 7) % 24}`)!,
    to: g.getVertexById(`v${(e * 3 + 1) % 24}`)!,
    labels: [e % 5 === 0 ? 'F' : 'E'],
    properties: w === undefined ? {} : { w },
  });
}

// `groupCount()`'s key order is UNSPECIFIED (owner ruling 2026-12-09, item 3701): Map entries compare SORTED, in the test.
const entries = (t: ReturnType<typeof traversal>): string =>
  JSON.stringify(toArray(t, g), (_k, v: unknown) =>
    v instanceof Map
      ? [...v]
          .map(([k, n]) => [JSON.stringify(k), n] as const)
          .toSorted(([x], [y]) => x.localeCompare(y))
      : v,
  );

describe('the out-edge histogram over the flat edge array (item 3591)', () => {
  for (const [name, mk] of [
    [
      'outE(E).values(w).groupCount()',
      (o: boolean) =>
        traversal(V(), outE('E'), ...(o ? [identity()] : []), values('w'), groupCount()),
    ],
    [
      'outE(E).groupCount().by(w)',
      (o: boolean) => traversal(V(), outE('E'), ...(o ? [identity()] : []), groupCount().by('w')),
    ],
    [
      'outE(F).values(w).groupCount()',
      (o: boolean) =>
        traversal(V(), outE('F'), ...(o ? [identity()] : []), values('w'), groupCount()),
    ],
    [
      'inE(E), now an edge-store scan (item 3701)',
      (o: boolean) =>
        traversal(V(), inE('E'), ...(o ? [identity()] : []), values('w'), groupCount()),
    ],
  ] as const) {
    test(name, () => {
      const expected = entries(mk(true));

      for (let rep = 0; rep < 4; rep += 1) {
        expect(entries(mk(false))).toBe(expected);
      }
    });
  }

  test('the route: outE reads the flat array from the second ask on a fresh topology; inE never does', () => {
    const h = new Graph();

    for (let i = 0; i < 6; i += 1) {
      h.addVertex({ id: `v${i}`, labels: ['P'], properties: {} });
    }

    for (let e = 0; e < 12; e += 1) {
      h.addEdge({
        id: `e${e}`,
        from: h.getVertexById(`v${e % 6}`)!,
        to: h.getVertexById(`v${(e + 1) % 6}`)!,
        labels: ['E'],
        properties: { w: e % 3 },
      });
    }

    const outward = traversal(V(), outE('E'), values('w'), groupCount());
    const inward = traversal(V(), inE('E'), values('w'), groupCount());
    const before = flatHistogramsForTest();

    toArray(outward, h);
    expect(flatHistogramsForTest()).toBe(before);
    toArray(outward, h);
    expect(flatHistogramsForTest()).toBe(before + 1);

    for (let rep = 0; rep < 3; rep += 1) {
      toArray(inward, h);
    }

    expect(flatHistogramsForTest()).toBe(before + 1);
  });
});
