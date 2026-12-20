/**
 * Item 2909 — `valueMap(…)` as a hop-chain projection: the walk carries the far vertex and `mapWalk`
 * builds a FRESH map per row (`valueMapRow`, `projectValueMap`'s rules).
 *
 * Oracle: `identity()` before `valueMap(...)` declines the whole chain, so the generic step answers.
 * Rows compare as a MULTISET of JSON (walk order is not contracted). The row-identity contract is
 * checked directly: two rows that reach the same vertex must be different objects, so mutating one
 * cannot show through another. Precomputing the map per vertex would have shared it.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { CURSOR_CHUNK } from '../../executor/routes/walk-cursor.js';
import { V, count, identity, out, toArray, traversal, valueMap } from '../../index.js';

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

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['A', 'B'] : ['A'], properties: props });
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
const hops = (k: number) => Array.from({ length: k }, () => out('E'));
const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('valueMap() as a hop-chain projection (item 2909)', () => {
  const FORMS: [string, () => ReturnType<typeof valueMap>][] = [
    ['valueMap()', () => valueMap()],
    ['valueMap(k)', () => valueMap('k')],
    ['valueMap(k, n, nope)', () => valueMap('k', 'n', 'nope')],
    ['valueMap(true)', () => valueMap(true)],
    ['valueMap(true, n)', () => valueMap(true, 'n')],
  ];

  for (const depth of [2, 3]) {
    for (const [name, make] of FORMS) {
      test(`${depth} hops, ${name}: the generic rows as a multiset`, () => {
        const fused = toArray(traversal(V(), ...hops(depth), make()), small);
        const generic = toArray(traversal(V(), ...hops(depth), identity(), make()), small);

        expect(fused.length).toBeGreaterThan(0);
        expect(bag(fused)).toStrictEqual(bag(generic));
      });
    }
  }

  test('rows are FRESH objects: mutating one row does not change another reaching the same vertex', () => {
    const rows = toArray(traversal(V(), ...hops(3), valueMap('z')), small) as Record<
      string,
      unknown
    >[];
    const byZ = new Map<unknown, Record<string, unknown>[]>();

    for (const r of rows) {
      byZ.set(r.z, [...(byZ.get(r.z) ?? []), r]);
    }

    const shared = [...byZ.values()].find((rs) => rs.length > 1);

    expect(shared).toBeDefined();

    const [first, second] = shared!;

    expect(first).not.toBe(second);
    first.z = 'mutated';
    expect(second.z).not.toBe('mutated');
    expect(new Set(rows).size).toBe(rows.length);
  });

  test('count over it and a run across cursor chunks match the generic path', () => {
    const large = build(300, [1, 2, 3, 4]);
    const fused = toArray(traversal(V(), ...hops(3), valueMap('k', 'n')), large);
    const generic = toArray(traversal(V(), ...hops(3), identity(), valueMap('k', 'n')), large);

    expect(fused.length).toBeGreaterThan(CURSOR_CHUNK * 4);
    expect(bag(fused)).toStrictEqual(bag(generic));
    expect(toArray(traversal(V(), ...hops(3), valueMap('k'), count()), large)).toStrictEqual([
      fused.length,
    ]);
  });
});
