/**
 * Item 2913 — `elementMap(keys…)` as a hop-chain projection (a vertex's element map is `valueMap(true,
 * keys…)`'s row), and `mapWalk`'s `count`, which counts the inner walk without building any row.
 *
 * Oracle: `identity()` before the projection declines the whole chain, so the generic steps answer. Rows
 * compare as a multiset of JSON; counts compare exactly, for `elementMap`, `valueMap` and `project`, at
 * two and three hops and across cursor chunks.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { CURSOR_CHUNK } from '../../executor/routes/walk-cursor.js';
import {
  V,
  count,
  elementMap,
  identity,
  out,
  project,
  toArray,
  traversal,
  valueMap,
} from '../../index.js';

const build = (m: number, fan: readonly number[]): Graph => {
  const g = new Graph();

  for (let i = 0; i < m; i += 1) {
    const props: Record<string, unknown> = { z: i };

    if (i % 5 !== 0) {
      props.k = `k${i}`;
    }

    if (i % 7 !== 0) {
      props.n = i % 11 === 0 ? null : i;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['B', 'A'] : ['A'], properties: props });
  }

  for (let i = 0; i < m; i += 1) {
    for (const d of fan) {
      g.addEdge({
        id: `e${i}-${d}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 13 + d * 31) % m}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const small = build(66, [1, 2]);
const large = build(300, [1, 2, 3, 4]);
const hops = (k: number) => Array.from({ length: k }, () => out('E'));
const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('elementMap() as a hop-chain projection, and mapWalk.count (item 2913)', () => {
  for (const depth of [2, 3]) {
    for (const [name, make] of [
      ['elementMap()', () => elementMap()],
      ['elementMap(n, nope)', () => elementMap('n', 'nope')],
    ] as const) {
      test(`${depth} hops, ${name}: the generic rows as a multiset, fresh objects`, () => {
        const fused = toArray(traversal(V(), ...hops(depth), make()), small);
        const generic = toArray(traversal(V(), ...hops(depth), identity(), make()), small);

        expect(fused.length).toBeGreaterThan(0);
        expect(bag(fused)).toStrictEqual(bag(generic));
        expect(new Set(fused).size).toBe(fused.length);
      });
    }

    test(`${depth} hops: count() over elementMap / valueMap / project equals the generic count`, () => {
      for (const make of [() => elementMap(), () => valueMap('k'), () => project('a').by('k')]) {
        for (const g of [small, large]) {
          const fused = toArray(traversal(V(), ...hops(depth), make(), count()), g);
          const generic = toArray(traversal(V(), ...hops(depth), identity(), make(), count()), g);

          expect(fused).toStrictEqual(generic);
        }
      }
    });
  }

  test('across cursor chunks: rows and count agree', () => {
    const fused = toArray(traversal(V(), ...hops(3), elementMap('k')), large);
    const generic = toArray(traversal(V(), ...hops(3), identity(), elementMap('k')), large);

    expect(fused.length).toBeGreaterThan(CURSOR_CHUNK * 4);
    expect(bag(fused)).toStrictEqual(bag(generic));
    expect(toArray(traversal(V(), ...hops(3), elementMap('k'), count()), large)).toStrictEqual([
      fused.length,
    ]);
  });
});
