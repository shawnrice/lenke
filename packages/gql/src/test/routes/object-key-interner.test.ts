/**
 * Item 3338: `objectKeyInterner` keys an object that has an `id` by the FIRST object seen with that id (its
 * `valueKey` is `@${String(id)}`), instead of building a `valueKey` string and a `Symbol` per distinct element. These
 * pin the equivalence it must keep: two distinct objects with one id share a key, an id never meets the primitive of the
 * same text (item 2923's split), a numeric and a string id that `valueKey` merges stay merged, and lists / maps still
 * group by value. Then the grouping it serves, end to end, against an element-free spelling of the same groups.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { objectKeyInterner, valueKey } from '../../executor/rows.js';
import { query } from '../../index.js';

describe('objectKeyInterner keys an element by its id (item 3338)', () => {
  test('distinct objects with one id share a key; the key matches valueKey equivalence', () => {
    const key = objectKeyInterner();
    const a = { id: 'v1', x: 1 };
    const b = { id: 'v1', x: 2 };
    const c = { id: 'v2' };

    expect(key(a)).toBe(key(b));
    expect(key(a)).not.toBe(key(c));
    expect(valueKey(a)).toBe(valueKey(b));
  });

  test('an id never meets the primitive of the same text, and numeric / string ids merge as valueKey merges them', () => {
    const key = objectKeyInterner();

    expect(key({ id: 'v1' })).not.toBe(key('v1'));
    expect(key({ id: 'v1' })).not.toBe(key('@v1'));
    expect(key({ id: 1 })).toBe(key({ id: '1' }));
    expect(valueKey({ id: 1 })).toBe(valueKey({ id: '1' }));
  });

  test('lists and maps still key by value', () => {
    const key = objectKeyInterner();

    expect(key([1, 2])).toBe(key([1, 2]));
    expect(key([1, 2])).not.toBe(key([2, 1]));
    expect(key([1, 2])).not.toBe(key('[n1,n2,]'));
  });

  test('grouping by the far VERTEX equals grouping by its id', () => {
    const g = new Graph();

    for (let i = 0; i < 40; i += 1) {
      g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
    }

    for (let e = 0; e < 120; e += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${(e * 7) % 40}`)!,
        to: g.getVertexById(`v${(e * 13 + 5) % 40}`)!,
        labels: ['E'],
        properties: {},
      });
    }

    const byVertex = query(g, 'MATCH (a:Q)-[:E]->(b) RETURN b, count(*) AS d')
      .map((r) => `${String((r.b as { id: string }).id)}:${String(r.d)}`)
      .toSorted();
    const byId = query(g, 'MATCH (a:Q)-[:E]->(b) RETURN element_id(b) AS b, count(*) AS d')
      .map((r) => `${String(r.b)}:${String(r.d)}`)
      .toSorted();

    expect(byVertex.length).toBeGreaterThan(5);
    expect(byVertex).toEqual(byId);
  });
});
