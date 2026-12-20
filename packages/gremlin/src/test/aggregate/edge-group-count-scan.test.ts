// Item 3569: `groupCountShortcut` answers `E().groupCount().by(k)` (and `E().values(k).groupCount()`, which item 1834
// normalizes to it) by tallying the edge set, and both sources iterate with `Map.forEach`. ORACLE: the same traversal
// with an `identity()` after the source, which the two-step shortcut does not admit, compared as the Map's ENTRIES IN
// ORDER (first-seen group order is part of the answer). The fixture has edges missing the key, a stored null, mixed
// value types, and edges added out of id order.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { edgeGroupCountsForTest } from '../../executor/projection.js';
import { E, groupCount, identity, toArray, traversal, V, values } from '../../index.js';

/** A key missing (7), a stored null (11), a string (4) or a number, so groups of every kind and absence are tallied. */
const weightOf = (e: number): unknown => {
  if (e % 7 === 0) {
    return undefined;
  }

  if (e % 11 === 0) {
    return null;
  }

  return e % 4 === 0 ? `s${e % 3}` : e % 5;
};

const g = new Graph();

for (let i = 0; i < 20; i += 1) {
  g.addVertex({ id: `v${i}`, labels: ['P'], properties: i % 5 === 0 ? {} : { n: i % 3 } });
}

for (let e = 59; e >= 0; e -= 1) {
  const w = weightOf(e);

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${e % 20}`)!,
    to: g.getVertexById(`v${(e * 3) % 20}`)!,
    labels: ['E'],
    properties: w === undefined ? {} : { w },
  });
}

const entries = (t: ReturnType<typeof traversal>): string =>
  JSON.stringify(toArray(t, g), (_k, v: unknown) => (v instanceof Map ? [...v.entries()] : v));

describe('the edge-set groupCount (item 3569)', () => {
  test('E().groupCount().by(w) and E().values(w).groupCount() match the pipeline, in first-seen order', () => {
    const expected = entries(traversal(E(), identity(), groupCount().by('w')));
    const before = edgeGroupCountsForTest();

    expect(entries(traversal(E(), groupCount().by('w')))).toBe(expected);
    expect(entries(traversal(E(), values('w'), groupCount()))).toBe(expected);
    expect(edgeGroupCountsForTest()).toBe(before + 2);
  });

  test('the vertex spelling is unchanged by the forEach walk', () => {
    expect(entries(traversal(V(), groupCount().by('n')))).toBe(
      entries(traversal(V(), identity(), groupCount().by('n'))),
    );
  });
});
